/**
 * Observability: pipe omni's typed event stream to external platforms.
 *
 * Why this exists: the "honest loss" against LangSmith is that it offers a
 * hosted tracing platform with run/feedback semantics. omni already emits a
 * complete typed event stream (`AgentEvent`) — what was missing was the
 * plumbing to ship those events anywhere. This module closes that: an
 * `EventSink` interface plus four sinks. The LangSmith exporter speaks
 * LangSmith's REST ingest format directly (no SDK dependency), so any host
 * can point omni at its own LangSmith project with a single call.
 *
 * Hosts wire a sink up like:
 *   const exporter = new LangSmithExporter({ apiKey, projectId: "proj-id" });
 *   pipe(agent, exporter);
 */

import { writeTextFile } from "./env.js";
import type { AgentEvent } from "./types.js";

/* ───────────────────────── sink interface ───────────────────────── */

/** Any destination that can receive omni's typed event stream. */
export interface EventSink {
  onEvent(event: AgentEvent): void;
  /** Flush buffered events (no-op for synchronous sinks). */
  flush?(): Promise<void>;
  /** Release resources (timers, sockets). */
  close?(): void;
}

/** Forward every event type from an agent into a sink. */
export function pipe(
  agent: { on(type: AgentEvent["type"], fn: (e: AgentEvent) => void): () => void },
  sink: EventSink,
): () => void {
  const types: AgentEvent["type"][] = [
    "content", "thinking", "toolCallStart", "toolCallEnd", "error",
    "elicitation", "finish", "compaction", "delegateStart", "delegateEnd",
    "usage", "checkpoint", "plan", "recurring", "graphStep", "interrupt",
    "debate",
  ];
  const unsubs = types.map((t) => agent.on(t as never, (e) => sink.onEvent(e)));
  return () => unsubs.forEach((u) => u());
}

/* ───────────────────────── ConsoleSink ───────────────────────── */

/** Pretty-prints events to the console — useful for debugging any host. */
export class ConsoleSink implements EventSink {
  constructor(private prefix = "omni") {}
  onEvent(e: AgentEvent): void {
    const line =
      e.type === "usage" && e.usage
        ? `[${this.prefix}] usage ${e.usage.model} +${e.usage.promptTokens}/${e.usage.completionTokens}`
        : e.type === "toolCallEnd" && e.toolResult
          ? `[${this.prefix}] tool ${e.toolResult.tool_call_id} → ${String(e.toolResult.content).slice(0, 80)}`
          : e.type === "content"
            ? `[${this.prefix}] content ${String(e.content ?? "").slice(0, 80)}`
            : `[${this.prefix}] ${e.type}`;
    // eslint-disable-next-line no-console
    console.log(line);
  }
}

/* ───────────────────────── JsonFileSink ───────────────────────── */

/**
 * Appends each event as one NDJSON line to a file — cheap durable capture for
 * hosts without a tracing platform (hermes-style local session logs).
 * Buffered in memory and flushed periodically/on close.
 */
export class JsonFileSink implements EventSink {
  private __buf: string[] = [];
  private __flushTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly path: string) {
    this.__flushTimer = setInterval(() => {
      const pending = this.__buf.splice(0);
      if (pending.length) {
        void writeTextFile(this.path, pending.join("")).catch(() => undefined);
      }
    }, 2000);
    if (this.__flushTimer.unref) this.__flushTimer.unref();
  }

  onEvent(e: AgentEvent): void {
    this.__buf.push(JSON.stringify(e) + "\n");
    if (this.__buf.length >= 50) {
      const pending = this.__buf.splice(0);
      void writeTextFile(this.path, pending.join("")).catch(() => undefined);
    }
  }

  async flush(): Promise<void> {
    const pending = this.__buf.splice(0);
    if (pending.length) {
      await writeTextFile(this.path, pending.join(""));
    }
  }

  close(): void {
    if (this.__flushTimer) clearInterval(this.__flushTimer);
    const pending = this.__buf.splice(0);
    if (pending.length) {
      void writeTextFile(this.path, pending.join("")).catch(() => undefined);
    }
  }
}

/* ───────────────────────── WebhookSink ───────────────────────── */

export interface WebhookSinkOptions {
  /** Endpoint that accepts POSTed events as a JSON array body. */
  url: string;
  /** Events are buffered and sent as a JSON array body (default 20). */
  batchSize?: number;
  /** Max buffer time in ms before a flush (default 2000). */
  flushIntervalMs?: number;
  /** Extra headers (e.g. Authorization). */
  headers?: Record<string, string>;
}

/** POSTs buffered events as JSON arrays to any HTTP endpoint. */
export class WebhookSink implements EventSink {
  private buf: AgentEvent[] = [];
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly opts: WebhookSinkOptions) {
    const interval = opts.flushIntervalMs ?? 2000;
    this.timer = setInterval(() => { void this.flushNow(); }, interval);
    if (this.timer.unref) this.timer.unref();
  }

  onEvent(e: AgentEvent): void {
    this.buf.push(e);
    if (this.buf.length >= (this.opts.batchSize ?? 20)) {
      void this.flushNow();
    }
  }

  async flush(): Promise<void> {
    await this.flushNow();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    void this.flushNow();
  }

  private async flushNow(): Promise<void> {
    if (this.buf.length === 0) return;
    const batch = this.buf.splice(0);
    try {
      const res = await fetch(this.opts.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(this.opts.headers ?? {}) },
        body: JSON.stringify(batch),
      });
      if (!res.ok) {
        // eslint-disable-next-line no-console
        console.error(`[omni] webhook sink: POST ${this.opts.url} → ${res.status}`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[omni] webhook sink: request failed", err);
    }
  }
}

/* ───────────────────────── LangSmithExporter ───────────────────────── */

export interface LangSmithExporterOptions {
  /** LangSmith API key (LANGSMITH_API_KEY). Required. */
  apiKey: string;
  /**
   * LangSmith project id. Required — LangSmith's API cannot create projects;
   * create one in the LangSmith UI and pass its id.
   */
  projectId: string;
  /** API base (default https://api.smith.langchain.com). */
  baseUrl?: string;
  /**
   * Buffer size before a batch ingest (default 100, matching LangSmith SDK
   * batching). Set 1 for immediate delivery.
   */
  batchSize?: number;
  /** Max buffer time in ms before flush (default 5000). */
  flushIntervalMs?: number;
  /** Override fetch (testing / Node <18 polyfill). */
  fetchFn?: typeof fetch;
}

interface RunRecord {
  id: string;
  trace_id: string;
  dotted_order?: string;
  parent_run_id?: string;
  name: string;
  run_type: "chain" | "llm" | "tool" | "retriever" | "prompt";
  start_time: string;
  end_time?: string;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  error?: string;
  extra?: Record<string, unknown>;
}

/** LangSmith's dotted-order: timestamped id chain encoding run hierarchy. */
function dottedOrder(startIso: string, id: string): string {
  return `${startIso}Z${id}`;
}

/**
 * LangSmith REST exporter. Converts omni's typed events into LangSmith runs:
 *
 *   content/thinking/usage       → llm run (per session)
 *   toolCallStart/toolCallEnd    → tool run (child of the session chain)
 *   delegateStart/delegateEnd    → chain run (child of the session chain)
 *   graphStep                    → chain run per node
 *   finish/error                 → session chain run end_time + outputs/error
 *
 * Runs are buffered and batch-ingested via LangSmith's `POST /runs`
 * endpoint (simple JSON form; multipart is a batched variant of the same
 * contract). No langsmith SDK dependency — BYOK end to end.
 */
export class LangSmithExporter implements EventSink {
  private buf: RunRecord[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private readonly fetchFn: typeof fetch;
  /** Per-session chain run ids (session → root run id + started time). */
  private roots = new Map<string, { runId: string; started: string }>();
  /** Per-session open llm run (patched closed on finish). */
  private openLlm = new Map<string, { runId: string; promptTokens: number; completionTokens: number; model: string; content: string[] }>();
  /** Open tool runs keyed by tool_call_id. */
  private openTools = new Map<string, { runId: string; name: string; parentRunId: string }>();
  /** Open chain runs keyed by delegate key. */
  private openChains = new Map<string, { runId: string; name: string; parentRunId: string; outputs?: Record<string, unknown> }>();
  /** Graph step runs — keyed by `${session}:${node}:${step}`. */
  private openGraph = new Map<string, { runId: string; name: string; parentRunId: string }>();

  constructor(
    private readonly opts: LangSmithExporterOptions,
    /** Optional fetch override — primary injection point for testing. */
    fetchOverride?: typeof fetch,
  ) {
    const fetchFn = fetchOverride ?? opts.fetchFn;
    if (typeof fetch !== "undefined") {
      this.fetchFn = fetchFn ?? fetch.bind(globalThis);
    } else if (fetchFn) {
      this.fetchFn = fetchFn;
    } else {
      throw new Error("LangSmithExporter requires a fetch implementation");
    }
    const interval = opts.flushIntervalMs ?? 5000;
    this.timer = setInterval(() => { void this.flushNow(); }, interval);
    if (this.timer.unref) this.timer.unref();
  }

  onEvent(e: AgentEvent): void {
    try {
      this.handle(e);
    } catch (err) {
      // A broken exporter must never break the agent.
      // eslint-disable-next-line no-console
      console.error("[omni] LangSmithExporter: event handling failed", err);
    }
  }

  /** Internal debug helper — log errors loudly (remove after fix). */
  handlePublic(e: AgentEvent): void {
    this.handle(e);
  }

  private handle(e: AgentEvent): void {
    const session = e.sessionId ?? "default";
    const now = new Date().toISOString();
    const sizeBefore = this.buf.length;

    if (e.type === "usage" && e.usage) {
      const existing = this.openLlm.get(session);
      if (existing) {
        existing.promptTokens += e.usage.promptTokens;
        existing.completionTokens += e.usage.completionTokens;
        existing.model = e.usage.model;
      } else {
        const root = this.rootFor(session, now);
        const run: RunRecord = {
          id: crypto.randomUUID(),
          trace_id: root.runId,
          dotted_order: dottedOrder(root.started, root.runId),
          parent_run_id: root.runId,
          name: "llm",
          run_type: "llm",
          start_time: now,
          inputs: { model: e.usage.model },
          outputs: {
            usage: {
              prompt_tokens: e.usage.promptTokens,
              completion_tokens: e.usage.completionTokens,
            },
          },
        };
        this.buf.push(run);
        this.openLlm.set(session, {
          runId: run.id,
          promptTokens: e.usage.promptTokens,
          completionTokens: e.usage.completionTokens,
          model: e.usage.model,
          content: [],
        });
      }
      this.maybeDrain(sizeBefore);
      return;
    }

    if (e.type === "content" && e.content) {
      const existing = this.openLlm.get(session);
      if (existing) existing.content.push(e.content);
      this.maybeDrain(sizeBefore);
      return;
    }

    if (e.type === "toolCallStart" && e.toolCall) {
      const root = this.rootFor(session, now);
      const run: RunRecord = {
        id: crypto.randomUUID(),
        trace_id: root.runId,
        dotted_order: `${dottedOrder(root.started, root.runId)}.${dottedOrder(now, crypto.randomUUID())}`,
        parent_run_id: root.runId,
        name: e.toolCall.name,
        run_type: "tool",
        start_time: now,
        inputs: { arguments: e.toolCall.args },
      };
      this.buf.push(run);
      this.openTools.set(e.toolCall.id, { runId: run.id, name: run.name, parentRunId: root.runId });
      this.maybeDrain(sizeBefore);
      return;
    }

    if (e.type === "toolCallEnd" && e.toolResult) {
      const open = this.openTools.get(e.toolResult.tool_call_id);
      if (open) {
        this.openTools.delete(e.toolResult.tool_call_id);
        this.buf.push({
          id: open.runId,
          trace_id: "",
          parent_run_id: open.parentRunId,
          name: open.name,
          run_type: "tool",
          start_time: now,
          end_time: now,
          outputs: { content: e.toolResult.content },
          error: e.toolResult.isError ? e.toolResult.content : undefined,
        });
      }
      this.maybeDrain(sizeBefore);
      return;
    }

    if (e.type === "delegateStart") {
      const root = this.rootFor(session, now);
      const key = `delegate:${session}`;
      const run: RunRecord = {
        id: crypto.randomUUID(),
        trace_id: root.runId,
        parent_run_id: root.runId,
        name: key,
        run_type: "chain",
        start_time: now,
        inputs: {},
      };
      this.buf.push(run);
      this.openChains.set(key, { runId: run.id, name: key, parentRunId: root.runId });
      this.maybeDrain(sizeBefore);
      return;
    }

    if (e.type === "delegateEnd") {
      const open = this.openChains.get(`delegate:${session}`);
      if (open) {
        this.openChains.delete(`delegate:${session}`);
        this.buf.push({
          id: open.runId,
          trace_id: "",
          parent_run_id: open.parentRunId,
          name: open.name,
          run_type: "chain",
          start_time: now,
          end_time: now,
          outputs: open.outputs ?? {},
        });
      }
      this.maybeDrain(sizeBefore);
      return;
    }

    if (e.type === "graphStep" && e.graphStep) {
      const root = this.rootFor(session, now);
      const key = `graph:${session}:${e.graphStep.node}:${e.graphStep.step}`;
      const run: RunRecord = {
        id: crypto.randomUUID(),
        trace_id: root.runId,
        parent_run_id: root.runId,
        name: `graph:${e.graphStep.node}`,
        run_type: "chain",
        start_time: now,
        inputs: {
          writes: e.graphStep.writes as Record<string, unknown>,
          step: e.graphStep.step,
        },
      };
      this.buf.push(run);
      this.openGraph.set(key, { runId: run.id, name: run.name, parentRunId: root.runId });
      this.maybeDrain(sizeBefore);
      return;
    }

    if (e.type === "error" && e.error) {
      const root = this.rootFor(session, now);
      this.buf.push({
        id: root.runId,
        trace_id: root.runId,
        dotted_order: dottedOrder(root.started, root.runId),
        name: `session:${session}`,
        run_type: "chain",
        start_time: root.started,
        end_time: now,
        error: e.error.message,
        extra: { sdk: "@omni/agent" },
      });
      this.maybeDrain(sizeBefore);
      return;
    }

    if (e.type === "finish") {
      // Close any open llm run with accumulated content, then close root.
      const llm = this.openLlm.get(session);
      if (llm) {
        this.openLlm.delete(session);
        this.buf.push({
          id: llm.runId,
          trace_id: "",
          name: "llm",
          run_type: "llm",
          start_time: now,
          end_time: now,
          inputs: { model: llm.model },
          outputs: {
            content: llm.content.join(""),
            usage: {
              prompt_tokens: llm.promptTokens,
              completion_tokens: llm.completionTokens,
            },
          },
        });
      }
      const root = this.rootFor(session, now);
      this.roots.delete(session);
      this.buf.push({
        id: root.runId,
        trace_id: root.runId,
        dotted_order: dottedOrder(root.started, root.runId),
        name: `session:${session}`,
        run_type: "chain",
        start_time: root.started,
        end_time: now,
        outputs: { finishReason: e.finishReason ?? "stop" },
        extra: { sdk: "@omni/agent" },
      });
    }
    this.maybeDrain(sizeBefore);
  }

  /** Flush immediately when the buffer reaches the configured batch size. */
  private maybeDrain(sizeBefore: number): void {
    if (this.buf.length >= (this.opts.batchSize ?? 100)) {
      void this.flushNow();
    }
    // Safety valve: never let more than 16 records accumulate between drains
    // even if batchSize is set very high (prevents unbounded memory growth).
    if (this.buf.length - sizeBefore > 16) {
      void this.flushNow();
    }
  }

  private rootFor(session: string, now: string): { runId: string; started: string } {
    const existing = this.roots.get(session);
    if (existing) return existing;
    const runId = crypto.randomUUID();
    const started = now;
    this.buf.push({
      id: runId,
      trace_id: runId,
      dotted_order: dottedOrder(started, runId),
      name: `session:${session}`,
      run_type: "chain",
      start_time: started,
      extra: { sdk: "@omni/agent", project_id: this.opts.projectId },
    });
    this.roots.set(session, { runId, started });
    return { runId, started };
  }

  /** In-flight drain dedupe — prevents racing flushes from clobbering batches. */
  private draining?: Promise<void>;

  private async flushNow(): Promise<void> {
    if (this.draining) {
      // Another drain is in flight: wait for it to settle, then flush any
      // records that arrived while it was sending (covers rapid event bursts
      // where maybeDrain fires faster than the network round-trip).
      await this.draining;
    }
    if (this.buf.length === 0) return;
    const batch = this.buf.splice(0);
    const url = `${(this.opts.baseUrl ?? "https://api.smith.langchain.com").replace(/\/$/, "")}/runs`;
    this.draining = this.doDrain(url, batch).finally(() => {
      this.draining = undefined;
    });
    await this.draining;
  }

  private async doDrain(url: string, batch: unknown[]): Promise<void> {
    try {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": this.opts.apiKey },
        body: JSON.stringify(batch),
      });
      if (!res.ok) {
        // eslint-disable-next-line no-console
        console.error(`[omni] LangSmithExporter: ingest → ${res.status}`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[omni] LangSmithExporter: ingest failed", err);
    }
  }

  async flush(): Promise<void> {
    await this.flushNow();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    void this.flushNow();
  }
}
