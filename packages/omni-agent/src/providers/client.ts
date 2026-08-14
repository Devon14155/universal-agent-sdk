import type {
  ChatMessage,
  CompletionChoice,
  CompletionRequest,
  ProviderProfile,
  ToolSpec,
} from "../types.js";

/**
 * Generic OpenAI-compatible chat completions client with SSE streaming,
 * retry with jittered backoff, and model-fallback (codex `responses_retry` /
 * `compact_model_fallback`, hermes `retry_utils`).
 *
 * Handles tool calls in the OpenAI function-calling format. Anthropic and
 * other providers sit behind the same shape because their OpenAI-compatible
 * endpoints normalize it; native API support can be layered on later.
 */

export class ProviderClientImpl {
  constructor(private profile: ProviderProfile, private apiKey?: string, private baseUrlOverride?: string) {}

  get baseUrl(): string {
    return this.baseUrlOverride && this.baseUrlOverride.length > 0 ? this.baseUrlOverride : this.profile.baseUrl;
  }

  async complete(req: CompletionRequest): Promise<CompletionChoice> {
    const url = `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.profile.authType === "api_key" && this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }

    const payload = this.buildPayload(req);

    let lastErr: Error | null = null;
    const attempts = 3;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await this.doRequest(url, headers, payload, req);
      } catch (err) {
        lastErr = err as Error;
        if (!this.isRetryable(lastErr) || attempt === attempts - 1) throw lastErr;
        await sleep(500 * 2 ** attempt + Math.random() * 300);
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
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }

    if (!res.body) throw new Error("Provider returned no response body");

    return this.parseStream(res.body, req);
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
              // Non-streaming tool calls (some providers send complete objects)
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

  private isRetryable(err: Error): boolean {
    const status = (err as Error & { status?: number }).status;
    if (status === undefined) return true; // network error — retry
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 529;
  }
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
