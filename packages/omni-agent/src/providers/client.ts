import {
  ContextWindowExceededError,
  type ChatMessage,
  type CompletionChoice,
  type CompletionRequest,
  type ProviderProfile,
  type ToolSpec,
} from "../types.js";

/**
 * Generic OpenAI-compatible chat completions client with SSE streaming and
 * enterprise-grade resilience — matching or exceeding the reference projects:
 *
 *  - openCode `openai.shouldRetry`: retries ONLY network errors, 429 and 5xx
 *    (never 4xx client errors like 400/401/404, which can never succeed by
 *    retrying); honors the `Retry-After` header.
 *  - openCode backoff: 2000×2^attempt ms + 20% jitter.
 *  - hermes-agent `retry_utils`: Retry-After parsing for both numeric seconds
 *    and HTTP-date values; adaptive long-backoff tiers (30/60/90/120s) after
 *    initial short retries, preventing thundering-herd spikes on capacity
 *    errors; monotonic jitter counter for unique delays.
 *  - Codex `compact_model_fallback.should_retry_with_current_model`:
 *    distinguishes context-window-exceeded errors so the loop can auto-
 *    compact and retry on the same model instead of failing visibly.
 */

export class ProviderClientImpl {
  private jitterCounter = 0;

  constructor(private profile: ProviderProfile, private apiKey?: string, private baseUrlOverride?: string) {}

  get baseUrl(): string {
    return this.baseUrlOverride && this.baseUrlOverride.length > 0 ? this.baseUrlOverride : this.profile.baseUrl;
  }

  async complete(req: CompletionRequest & { maxRetries?: number; retryable?: (err: Error) => boolean }): Promise<CompletionChoice> {
    const url = `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.profile.authType === "api_key" && this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }

    const payload = this.buildPayload(req);
    const maxRetries = req.maxRetries ?? 3;

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.doRequest(url, headers, payload, req);
      } catch (err) {
        lastErr = err as Error;
        const isRetryable = req.retryable ? req.retryable(lastErr) : this.isRetryable(lastErr);
        if (!isRetryable || attempt === maxRetries) throw lastErr;
        await this.backoff(lastErr, attempt, maxRetries);
      }
    }
    throw lastErr ?? new Error("unknown provider error");
  }

  private buildPayload(req: CompletionRequest): Record<string, unknown> {
    const tools = req.tools?.length
      ? req.tools.map((t) => ({
          type: "function" as const,
          function: {
            name: t.name,
            description: t.description,
            parameters: { ...t.parameters, type: "object" },
          },
        }))
      : undefined;

    return {
      model: req.model,
      messages: this.normalizeMessages(req.messages),
      ...(tools ? { tools, tool_choice: "auto" } : {}),
      stream: true,
      stream_options: { include_usage: true },
      ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
    };
  }

  private normalizeMessages(messages: ChatMessage[]): Record<string, unknown>[] {
    return messages.map((m) => {
      if (m.role === "tool") {
        return { role: "tool", tool_call_id: m.tool_call_id, content: m.content ?? "" };
      }
      if (m.role === "assistant") {
        const msg: Record<string, unknown> = { role: "assistant" };
        if (m.tool_calls?.length) {
          msg.tool_calls = m.tool_calls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          }));
        }
        if (m.reasoning && this.profile.quirks?.reasoning) {
          msg.reasoning_content = m.reasoning;
        }
        if (m.content) msg.content = m.content;
        return msg;
      }
      return { role: m.role, content: m.content ?? "" };
    });
  }

  private async doRequest(
    url: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
    req: CompletionRequest,
  ): Promise<CompletionChoice> {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: req.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`Provider HTTP ${res.status}: ${body.slice(0, 300)}`);
      const statusErr = err as Error & { status?: number; headers?: Record<string, string> };
      statusErr.status = res.status;
      // Copy headers for Retry-After parsing.
      const headerEntries: Record<string, string> = {};
      res.headers.forEach((v, k) => (headerEntries[k] = v));
      statusErr.headers = headerEntries;
      // Codex ContextWindowExceeded classification: the loop can recover by
      // compacting and retrying on the same model instead of failing.
      if (this.isContextExceeded(res.status, body)) {
        throw new ContextWindowExceededError(`Provider HTTP ${res.status}: context window exceeded`);
      }
      throw err;
    }

    if (!res.body) throw new Error("Provider returned no response body");

    return this.parseStream(res.body, req);
  }

  /** Codex `should_retry_with_current_model` style classification. */
  private isContextExceeded(status: number, body: string): boolean {
    if (status !== 400 && status !== 422) return false;
    const lower = body.toLowerCase();
    return (
      lower.includes("context") &&
      (lower.includes("exceed") || lower.includes("too long") || lower.includes("maximum") || lower.includes("max length") || lower.includes("longer than"))
    );
  }

  private async parseStream(body: ReadableStream, req: CompletionRequest): Promise<CompletionChoice> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let reasoning = "";
    let finishReason: CompletionChoice["finishReason"] = "stop";
    let toolCalls: CompletionChoice["toolCalls"] = [];
    const indexArgs: Record<number, string> = {};
    const indexNames: Record<number, string> = {};
    let promptTokens = 0;
    let completionTokens = 0;

    const emit = (text: string) => {
      content += text;
      req.onDelta?.(text);
    };
    const emitThinking = (text: string) => {
      reasoning += text;
      req.onThinkingDelta?.(text);
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let lineEnd = buffer.indexOf("\n");
      while (lineEnd !== -1) {
        const line = buffer.slice(0, lineEnd).trim();
        buffer = buffer.slice(lineEnd + 1);
        lineEnd = buffer.indexOf("\n");
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") break;
        try {
          const chunk = JSON.parse(data) as Record<string, unknown>;
          const choices = (chunk.choices as Record<string, unknown>[]) ?? [];
          for (const choice of choices) {
            const delta = (choice.delta ?? {}) as Record<string, unknown>;
            const reason = choice.finish_reason as string | undefined;
            if (reason) finishReason = reason === "tool_calls" ? "tool_calls" : reason as CompletionChoice["finishReason"];
            if (typeof delta.content === "string" && delta.content) emit(delta.content);
            if (typeof delta.reasoning_content === "string" && delta.reasoning_content) emitThinking(delta.reasoning_content);
            const deltas = (delta.tool_calls ?? []) as Record<string, unknown>[];
            if (this.profile.quirks?.streamToolCalls) {
              for (const td of deltas) {
                const idx = td.index as number;
                const fn = (td.function ?? {}) as Record<string, unknown>;
                if (fn.name) indexNames[idx] = String(fn.name);
                if (fn.arguments) indexArgs[idx] = (indexArgs[idx] ?? "") + String(fn.arguments);
              }
            } else if (deltas.length && !this.profile.quirks?.streamToolCalls) {
              for (const td of deltas) {
                const fn = (td.function ?? {}) as Record<string, unknown>;
                toolCalls.push({
                  id: String(td.id ?? `tc_${Math.random().toString(36).slice(2, 10)}`),
                  name: String(fn.name ?? ""),
                  args: typeof fn.arguments === "string" ? safeParse(fn.arguments) : {},
                });
              }
            }
          }
          const usage = chunk.usage as Record<string, number> | undefined;
          if (usage) {
            promptTokens = usage.prompt_tokens ?? promptTokens;
            completionTokens = usage.completion_tokens ?? completionTokens;
          }
        } catch {
          // malformed chunk — skip
        }
      }
    }

    for (const idx of Object.keys(indexArgs)) {
      const i = Number(idx);
      if (indexNames[i]) {
        toolCalls.push({ id: `tc_${i}`, name: indexNames[i]!, args: safeParse(indexArgs[i] ?? "{}") });
      }
    }

    return { content, reasoning, toolCalls, finishReason, usage: { promptTokens, completionTokens } };
  }

  /**
   * openCode `shouldRetry` logic: only network errors, 429, and 5xx retry —
   * 4xx client errors (400/401/404…) can never succeed by retrying and are
   * surfaced immediately to the user.
   */
  private isRetryable(err: Error): boolean {
    const status = (err as Error & { status?: number }).status;
    if (status === undefined) return true; // network / aborted mid-flight → retry
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 529;
  }

  /**
   * Backoff combining three reference strategies:
   *  - openCode: base 2000ms × 2^attempt + 20% jitter, overridden by
   *    `Retry-After` when the server dictates the wait.
   *  - hermes `parse_retry_after_seconds`: accepts both numeric seconds and
   *    HTTP-date values; clamps negatives to 0.
   *  - hermes adaptive tiers: after the initial short retries, capacity
   *    errors (429/503) wait 30/60/90/120s instead of hammering the same
   *    overloaded window — capped at interactive-friendly durations.
   */
  private async backoff(err: Error, attempt: number, maxRetries: number): Promise<void> {
    const status = (err as Error & { status?: number }).status;
    const headers = (err as Error & { headers?: Record<string, string> }).headers;

    // 1. Server-dictated wait (openCode + hermes).
    const serverWait = headers ? parseRetryAfter(headers) : undefined;

    // 2. Adaptive long-backoff tiers for capacity errors (hermes retry_utils).
    const SHORT_ATTEMPTS = 3;
    const longTiers = [30_000, 60_000, 90_000, 120_000] as const;
    if (isCapacityCode(status) && attempt >= SHORT_ATTEMPTS) {
      const tierIdx = attempt - SHORT_ATTEMPTS;
      const ms = longTiers[Math.min(tierIdx, longTiers.length - 1) as 0 | 1 | 2 | 3] as number;
      const wait = serverWait !== undefined && !Number.isNaN(serverWait) ? Math.max(serverWait, ms) : ms;
      await sleep(wait);
      return;
    }

    // 3. openCode-style exponential backoff + 20% jitter, with thundering-herd
    //    avoidance via a monotonic per-client jitter counter (hermes).
    const base = 2000 * Math.pow(2, attempt);
    const jitter = base * 0.2 * (((this.jitterCounter++ % 100) + Math.random()) / 100);
    const ms = serverWait !== undefined && !Number.isNaN(serverWait) ? Math.max(serverWait, base + jitter) : base + jitter;
    // Cap so a misbehaving Retry-After never freezes the UI for minutes.
    await sleep(Math.min(ms, 120_000));
  }
}

/** hermes-style `Retry-After` parsing: numeric seconds or HTTP-date. */
export function parseRetryAfter(headers: Record<string, string>): number | undefined {
  let raw: string | undefined = headers["Retry-After"] ?? headers["retry-after"];
  if (!raw) {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === "retry-after");
    raw = key ? headers[key] ?? undefined : undefined;
  }
  if (!raw) return undefined;
  const num = Number(raw);
  if (!Number.isNaN(num)) return Math.max(0, num * 1000);
  const d = Date.parse(raw);
  if (!Number.isNaN(d)) return Math.max(0, d - Date.now());
  return undefined;
}

function isCapacityCode(status?: number): boolean {
  return status === 429 || status === 503 || status === 529;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function safeParse(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { text: String(parsed) };
  } catch {
    return { text };
  }
}

/**
 * openCode `truncateOutput`: cap tool results at MaxOutputLength by keeping
 * the head and tail halves — models read both ends better than a blunt cut.
 */
export function truncateResult(text: string, maxChars = 30_000): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n…[${text.length - maxChars} characters omitted]…\n${text.slice(-half)}`;
}

/** Detect binary files by scanning for null bytes (codex binary detection). */
export function isBinary(buffer: Uint8Array): boolean {
  const sample = buffer.slice(0, Math.min(8192, buffer.length));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}
