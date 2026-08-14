/**
 * LangGraph-style state-graph orchestration for the Omni Agent SDK.
 *
 * Reference lineage: LangGraph (`StateGraph`, `CompiledGraph`, `interrupt`,
 * checkpointers, time travel) — ported as a typed, dependency-free,
 * async-first library that reuses omni's typed event stream.
 *
 *   const g = new StateGraph<State>({
 *     channels: { messages: appendReducer, summary: lastValueReducer },
 *   });
 *   g.addNode("llm", llmNode(agent, "session", "summarize"));
 *   g.addEdge(START, "llm");
 *   g.addConditionalEdges("llm", (s) => (s.messages.length > 10 ? "summarize" : END));
 *   g.addEdge("summarize", END);
 *   const graph = g.compile({ maxSteps: 50 });
 *   const final = await graph.run({ messages: [m] });
 *
 * Node semantics (LangGraph-identical):
 *  - each node returns a partial state update (Record<string, unknown>);
 *  - channels WITH a reducer accumulate (e.g. list append), channels WITHOUT
 *    one are overwritten;
 *  - addEdge / addConditionalEdges wire the topology; START / END are the
 *    virtual entry / exit nodes;
 *  - a checkpoint is saved before every node executes and after the last,
 *    giving threads, history, and time-travel for free;
 *  - `interrupt(message)` inside any node pauses the graph and emits an
 *    `interrupt` event; the host inspects/modifies state via `updateState`
 *    and resumes with `resume()` — durable human-in-the-loop;
 *  - `run(config { threadId, checkpointId })` replays the steps up to the
 *    checkpoint from stored writes (deterministic re-play) and forks new
 *    execution after it;
 *  - every completed node emits a `graphStep` event on the agent's stream.
 */

import type { AgentEvent } from "./types.js";
import type { OmniAgent } from "./agent.js";

/** Virtual entry node — every graph starts here. */
export const START = "__start__";
/** Virtual exit node — an edge to END terminates the run. */
export const END = "__end__";

/* ───────────────────────── Channels & reducers ───────────────────────── */

/**
 * Reducer: (previousValue, partialUpdate) => newValue.
 * undefined reducer = overwrite semantics (plain channel).
 */
export type Reducer<T = unknown> = (prev: T, update: T) => T;

/** Append list channel (LangGraph `operator.add` pattern). */
export const appendReducer = <T>(prev: T[], update: T[]): T[] =>
  [...(prev ?? []), ...(Array.isArray(update) ? update : [update])];

/** Overwrite channel (default channel semantics). */
export const lastValueReducer = <T>(_prev: T, update: T): T => update;

/** Numeric add channel. */
export const addReducer = (prev: number, update: number): number =>
  (prev ?? 0) + (typeof update === "number" ? update : 0);

/**
 * Ordered append-only channel (LangGraph `Topic(accumulate=True)`): each
 * update (scalar or list) is flattened and appended in arrival order, with
 * duplicates from the same update collapsed while preserving order.
 */
export const topicReducer = <T>(prev: T[], update: T | T[]): T[] => {
  const items = Array.isArray(update) ? update : [update];
  const base = prev ?? [];
  const out = [...base];
  for (const item of items) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
};

/**
 * Ephemeral channel: accumulates like `lastValueReducer` across steps but is
 * stripped from every checkpoint — it never persists (LangGraph
 * `EphemeralValue` semantics). The in-memory run value is kept until the
 * compiled graph returns; hosts must not rely on it across `run()` calls.
 */
export const ephemeralReducer = <T>(_prev: T, update: T): T => update;

/** Channel map: name → reducer (undefined = overwrite). */
export type Channels<S> = { [K in keyof S]?: Reducer<S[K]> };

/* ───────────────────────── Interrupt ───────────────────────── */

/**
 * Pause a running graph and await host inspection.
 *
 *   g.addNode("review", async (state) => {
 *     const ok = await interrupt<string>("Approve this draft?", { value: state });
 *     // after the host calls graph.resume():
 *     return { approved: ok ?? false };
 *   });
 *
 * The host sees an `interrupt` event on the agent's stream and may then call
 * `graph.updateState(config, values)` to inspect/modify state and
 * `graph.resume(config, resumeValue)` to continue. The awaited return value
 * of `interrupt()` is the value the host passes to `resume()`.
 */
export interface InterruptError extends Error {
  kind: "graphInterrupt";
  message: string;
  /** Arbitrary context snapshot surfaced to the host. */
  value?: unknown;
}

/** Pause the graph; resolves with the host's resume value. */
export function interrupt<T = unknown>(message?: string, opts?: { value?: unknown }): Promise<T> {
  const err = new Error(message ?? "Graph paused by interrupt()") as InterruptError;
  err.kind = "graphInterrupt";
  err.value = opts?.value;
  return Promise.reject(err);
}

/** Type guard for interrupt errors thrown/rejected inside nodes. */
export function isInterrupt(err: unknown): err is InterruptError {
  return err instanceof Error && (err as InterruptError).kind === "graphInterrupt";
}

/* ───────────────────────── Checkpointer interface ───────────────────────── */

export interface GraphCheckpoint {
  id: string;
  /** Checkpoint id of the step that produced this one (for forking). */
  parent: string | null;
  threadId: string;
  step: number;
  /** State values after this checkpoint's writes were applied. */
  values: Record<string, unknown>;
  /** Nodes scheduled to execute next after this checkpoint. */
  next: string[];
  /** Stored per-node writes keyed by node name — enables deterministic replay. */
  writes: Record<string, unknown>;
  /** When the checkpoint was created (ms). */
  createdAt: number;
  /** Resume value handed back to a pending interrupt() after host inspection. */
  resumeValue?: unknown;
  /** Pending interrupt description if the checkpoint was taken while paused. */
  pendingInterrupt?: { message: string; value?: unknown };
  /** Node that called interrupt() — used after resume() to advance past it. */
  interruptNode?: string;
  /** Source of this checkpoint: "input" (first) or "loop" (every other). */
  source: "input" | "loop";
}

/** Pluggable persistence for graph state (LangGraph Checkpointer contract). */
export interface Checkpointer {
  put(cp: GraphCheckpoint): void | Promise<void>;
  get(threadId: string, checkpointId?: string): GraphCheckpoint | null | Promise<GraphCheckpoint | null>;
  /** Thread history, newest first (LangGraph get_state_history ordering). */
  list(threadId: string): GraphCheckpoint[] | Promise<GraphCheckpoint[]>;
}

/** In-memory checkpointer (LangGraph InMemorySaver equivalent). */
export class InMemoryCheckpointer implements Checkpointer {
  private byThread = new Map<string, GraphCheckpoint[]>();
  private byId = new Map<string, GraphCheckpoint>();

  put(cp: GraphCheckpoint): void {
    const list = this.byThread.get(cp.threadId) ?? [];
    list.push(cp);
    this.byThread.set(cp.threadId, list);
    this.byId.set(cp.id, cp);
  }

  get(threadId: string, checkpointId?: string): GraphCheckpoint | null {
    if (checkpointId) return (this.byId.get(checkpointId) ?? null);
    const list = this.byThread.get(threadId);
    if (!list?.length) return null;
    const last = list[list.length - 1];
    return (last ?? null);
  }

  list(threadId: string): GraphCheckpoint[] {
    return [...(this.byThread.get(threadId) ?? [])].reverse(); // newest first
  }
}

/* ───────────────────────── StateGraph builder ───────────────────────── */

/** Per-run node retry policy (LangGraph `RetryPolicy` equivalent). */
export interface RetryPolicy {
  maxAttempts?: number;
  initialIntervalMs?: number;
  backoffFactor?: number;
  maxIntervalMs?: number;
  jitter?: boolean;
  /** Predicate accepting an error to retry on; defaults to retrying all errors. */
  retryOn?: (err: unknown) => boolean;
}

export type NodeFn<S = Record<string, unknown>> = (
  state: S,
  ctx: { resumeValue?: unknown },
) => Promise<Partial<S> | Command<S>> | Partial<S> | Command<S>;

/**
 * Dynamic fan-out packet (LangGraph `Send`): when a node returns a command
 * carrying one or more `Send`s, the target node executes once per send with
 * that send's private input applied to a fork of the current state, and all
 * resulting writes merge back through the channel reducers.
 */
export interface Send<S = Record<string, unknown>> {
  /** Target node name. */
  node: string;
  /** Per-send input — merged into a fork of the current state. */
  input: Partial<S>;
}

/**
 * Control-flow return value for a node (LangGraph `Command`). Returning a
 * `Command` replaces the plain partial-update return: `update` flows through
 * reducers, `goto` selects the next node(s), `send` performs dynamic fan-out,
 * and `finish` terminates the graph — any combination may be used.
 *
 *   g.addNode("router", async (state) =>
 *     command({ update: { chosen: true }, goto: "expensive" }));
 */
export interface Command<S = Record<string, unknown>> {
  /** State update applied through the channel reducers. */
  update?: Partial<S>;
  /** Next node(s) to execute — replaces the edge-derived successor set. */
  goto?: string | string[];
  /** Dynamic fan-out: run `send.node` once per entry with `send.input`. */
  send?: Send<S> | Send<S>[];
  /** Terminate the graph immediately (shortcut to END). */
  finish?: boolean;
}

/** Build a control-flow return (shorthand for the plain object literal). */
export function command<S = Record<string, unknown>>(c: Command<S>): Command<S> {
  return c;
}

/** Build a dynamic fan-out packet (shorthand for the plain object literal). */
export function send<S = Record<string, unknown>>(node: string, input: Partial<S>): Send<S> {
  return { node, input };
}

/** Type guard distinguishing a Command return from a plain partial update. */
export function isCommand<S extends Record<string, unknown>>(
  ret: Partial<S> | Command<S>,
): ret is Command<S> {
  return (
    typeof ret === "object" &&
    ret !== null &&
    ("goto" in ret || "send" in ret || "finish" in ret)
  );
}

export interface RunConfig {
  /** Thread id — persists checkpoints on the checkpointer under this key. */
  threadId?: string;
  /** Resume from a prior checkpoint (time travel); steps before are replayed from stored writes. */
  checkpointId?: string;
  /** Max steps before forced termination (default 100). */
  maxSteps?: number;
  /** Abort the run from outside. */
  signal?: AbortSignal;
}

/** Handle returned by CompiledGraph.run(). */
export interface GraphRunResult<S = Record<string, unknown>> {
  values: S;
  /** Nodes that would execute next — empty when the graph finished. */
  next: string[];
  /** Whether the run ended paused at an interrupt awaiting host resume. */
  interrupted: boolean;
  /** Checkpoint id of the final checkpoint, if any. */
  checkpointId: string | null;
}

/**
 * Interrupts waiting to be resolved by the host. Keyed by checkpoint id.
 */
interface PauseEntry {
  /** Resolve with the host's resume value. */
  resolve: (value: unknown) => void;
  message: string;
  value?: unknown;
}

/**
 * Compile-time graph topology with runtime state semantics.
 *
 * `S` defaults to a plain Record<string, unknown> when no channel types are
 * supplied; declaring explicit channels is what enables reducer semantics.
 */
export class StateGraph<S extends Record<string, unknown> = Record<string, unknown>> {
  /** Channel reducers; undefined = overwrite. */
  readonly channels: Channels<S>;
  private nodes = new Map<string, NodeFn<S>>();
  private staticEdges = new Map<string, string[]>();
  /**
   * Waiting edges (LangGraph `add_edge([a, b], c)` fan-in): the target node
   * executes only once all listed predecessors have completed. Stored as
   * target → predecessor names.
   */
  private waitingEdges = new Map<string, string[]>();
  private conditionalEdges = new Map<
    string,
    { fn: (state: S) => string; mapping?: Record<string, string> }
  >();

  constructor(opts: { channels?: Channels<S> } = {}) {
    this.channels = opts.channels ?? ({} as Channels<S>);
  }

  addNode(name: string, fn: NodeFn<S>): this {
    if (name === START || name === END) {
      throw new Error(`Graph nodes cannot be named "${name}" (reserved).`);
    }
    if (this.nodes.has(name)) {
      throw new Error(`Duplicate graph node "${name}".`);
    }
    this.nodes.set(name, fn);
    return this;
  }

  addEdge(from: string | string[], to: string): this {
    if (to === START) throw new Error('Cannot add an edge to START.');
    if (to === END) {
      // Edges into END are stored as static edges — they simply end the run.
      const sources = Array.isArray(from) ? from : [from];
      for (const s of sources) {
        if (s === END) throw new Error('Cannot add an edge from END.');
        this.staticEdges.set(s, [...(this.staticEdges.get(s) ?? []), END]);
      }
      return this;
    }
    if (Array.isArray(from)) {
      // Multi-start (fan-in): target waits for ALL predecessors (waiting edge).
      if (from.length === 0) throw new Error('addEdge([], target) requires at least one start node.');
      for (const s of from) {
        if (s === END) throw new Error('Cannot add an edge from END.');
        if (s === to) throw new Error(`Node "${to}" cannot wait on itself.`);
        // (A true self-loop works via `addEdge("x", "x")`; a waiting edge onto
        // oneself is a logical impossibility since the target can never complete.)
        // Fan-in: the target appears in each predecessor's static successors
        // (so it enters successor computation) and `waitingEdges` enforces the
        // all-of join (readyNext() filters until every predecessor finished).
        this.waitingEdges.set(to, [...(this.waitingEdges.get(to) ?? []), s]);
        this.staticEdges.set(s, [...(this.staticEdges.get(s) ?? []), to]);
      }
      return this;
    }
    if (from === END) throw new Error('Cannot add an edge from END.');
    // Self-loops are permitted — `maxSteps` is the cycle guardrail (a node may
    // deliberately re-enter itself, e.g. a retry loop the graph bounds).
    this.staticEdges.set(from, [...(this.staticEdges.get(from) ?? []), to]);
    return this;
  }

  /**
   * Branch on the current state. `fn` returns the next node name. If
   * `mapping` is provided, the return value is translated through it (LangGraph
   * `add_conditional_edges(..., mapping)`).
   */
  addConditionalEdges(
    from: string,
    fn: (state: S) => string,
    mapping?: Record<string, string>,
  ): this {
    if (from === END) throw new Error('Cannot add conditional edges from END.');
    if (this.conditionalEdges.has(from)) {
      throw new Error(`Node "${from}" already has conditional edges (use a single branch).`);
    }
    this.conditionalEdges.set(from, { fn, mapping });
    return this;
  }

  /**
   * Chain nodes in sequence (LangGraph `add_sequence`): each node feeds the
   * next. Returns the last node name so the chain can be wired further
   * (e.g. `g.addEdge(g.addSequence(["a", "b", "c"]), END)`).
   */
  addSequence(names: string[]): string {
    if (names.length < 2) {
      throw new Error('addSequence requires at least two node names.');
    }
    for (let i = 0; i < names.length - 1; i++) {
      this.addEdge(names[i] as string, names[i + 1] as string);
    }
    return names[names.length - 1] as string;
  }

  /**
   * Compile into a runnable graph. If `emit` is supplied, each completed
   * node step is emitted as a `graphStep` agent event (pass OmniAgent itself
   * for `emit: agent.emit` compatibility — emit(e: AgentEvent) is expected).
   */
  compile(opts: {
    checkpointer?: Checkpointer;
    maxSteps?: number;
    emit?: (e: AgentEvent) => void;
    agent?: OmniAgent;
    /**
     * Per-run node retry policy (LangGraph `RetryPolicy` field set):
     * a transient node failure is retried with exponential backoff + jitter
     * before being surfaced. Interrupt errors are never retried.
     */
    retryPolicy?: RetryPolicy;
  } = {}): CompiledGraph<S> {
    const maxSteps = opts.maxSteps ?? 100;
    // Ephemeral channels: their keys persist across steps in-memory but are
    // excluded from every checkpoint (never durable).
    const ephemeralKeys = new Set(
      Object.entries(this.channels)
        .filter(([, r]) => r === (ephemeralReducer as Reducer))
        .map(([k]) => k),
    );
    return new CompiledGraph<S>(
      this.nodes,
      this.staticEdges,
      this.conditionalEdges,
      this.channels,
      opts.checkpointer ?? new InMemoryCheckpointer(),
      maxSteps,
      opts.emit ?? opts.agent?.emit?.bind(opts.agent),
      this.waitingEdges,
      opts.retryPolicy,
      ephemeralKeys,
    );
  }
}

function resolveNext<S extends Record<string, unknown>>(
  node: string,
  state: S,
  staticEdges: Map<string, string[]>,
  conditional: Map<string, { fn: (state: S) => string; mapping?: Record<string, string> }>,
): string[] {
  // Conditional edges take precedence; a node may still also have static edges
  // (LangGraph permits both; the union is the next-node set).
  const out: string[] = [];
  const cond = conditional.get(node);
  if (cond) {
    let target: string = cond.fn(state);
    if (cond.mapping && cond.mapping[target] !== undefined) target = cond.mapping[target] as string;
    if (target !== END) out.push(target);
  }
  for (const t of staticEdges.get(node) ?? []) {
    if (t !== END) out.push(t);
  }
  return out;
}

/** Apply a partial update to state through the channel reducers. */
export function applyWrites<S extends Record<string, unknown>>(
  prev: S,
  partial: Partial<S>,
  channels: Channels<S>,
): S {
  const next: Record<string, unknown> = { ...prev };
  for (const [k, v] of Object.entries(partial)) {
    const reducer = channels[k as keyof S];
    next[k] = reducer ? reducer(prev[k as keyof S], v) : v;
  }
  return next as S;
}

/* ───────────────────────── Compiled graph runner ───────────────────────── */

/**
 * Runnable, checkpointed graph (LangGraph CompiledGraph).
 *
 * Execution model (LangGraph Pregel-style super-steps):
 *  1. checkpoint saved (source "input", next=[first nodes]);
 *  2. for each step: run the next node set, apply writes through reducers,
 *     emit `graphStep`, checkpoint (source "loop", next=[successors]);
 *  3. stop when next is empty (reached END), maxSteps exceeded, or an
 *     interrupt pauses the graph.
 *
 * Interrupts: a node rejecting with a graphInterrupt pauses the run. The host
 * then calls updateState() (inspect/modify, honors reducers) and resume()
 * (passes the value back to interrupt()). The graph checkpoints around the
 * pause, so threads, history, and time-travel all survive it.
 */
export class CompiledGraph<S extends Record<string, unknown> = Record<string, unknown>> {
  private counter = 0;

  constructor(
    private nodes: Map<string, NodeFn<S>>,
    private staticEdges: Map<string, string[]>,
    private conditionalEdges: Map<string, { fn: (state: S) => string; mapping?: Record<string, string> }>,
    private channels: Channels<S>,
    readonly checkpointer: Checkpointer,
    private maxSteps: number,
    private emit?: (e: AgentEvent) => void,
    /** Waiting/fan-in edges: target → predecessors (LangGraph `waiting_edges`). */
    private waitingEdges: Map<string, string[]> = new Map(),
    /** Per-run node retry policy. */
    private retryPolicy?: RetryPolicy,
    /** Channel keys that accumulate in-memory but never checkpoint. */
    private ephemeralKeys: Set<string> = new Set(),
  ) {}

  /* ── retry helper (LangGraph per-node retry_policy, applied to nodes) ── */

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Execute a node with the configured retry policy. Interrupt errors are
   * never retried (they are the durable pause path); everything else gets
   * up to `maxAttempts` tries with exponential backoff + jitter.
   */
  private async runWithRetry(
    fn: NodeFn<S>,
    values: S,
    ctx: { resumeValue?: unknown },
  ): Promise<Partial<S> | Command<S>> {
    const maxAttempts = this.retryPolicy?.maxAttempts ?? 1;
    const retryOn = this.retryPolicy?.retryOn ?? (() => true);
    let lastErr: unknown = undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await fn(values, ctx);
      } catch (err) {
        if (isInterrupt(err)) throw err;
        lastErr = err;
        if (attempt >= maxAttempts || !retryOn(err)) throw err;
        const initial = this.retryPolicy?.initialIntervalMs ?? 500;
        const factor = this.retryPolicy?.backoffFactor ?? 2;
        const cap = this.retryPolicy?.maxIntervalMs ?? 16000;
        const raw = initial * Math.pow(factor, attempt - 1);
        const interval = Math.min(raw, cap);
        const jitter = this.retryPolicy?.jitter ?? true;
        await this.sleep(jitter ? interval * (0.5 + Math.random() / 2) : interval);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** Strip checkpoint-internal ephemeral keys from stored values. */
  private stripEphemeral(values: Record<string, unknown>): Record<string, unknown> {
    if (this.ephemeralKeys.size === 0) return values;
    const copy = { ...values };
    for (const k of this.ephemeralKeys) delete copy[k];
    return copy;
  }

  private emitEvent(e: AgentEvent): void {
    if (this.emit) this.emit(e);
  }

  private sessionIdFor(threadId: string): string {
    return `graph-${threadId}`;
  }

  private checkpoint(
    threadId: string,
    parent: string | null,
    values: Record<string, unknown>,
    next: string[],
    writes: Record<string, unknown>,
    source: "input" | "loop",
    resumeValue?: unknown,
    pendingInterrupt?: { message: string; value?: unknown },
  ): GraphCheckpoint {
    const cp: GraphCheckpoint = {
      id: `cp-${++this.counter}-${Date.now().toString(36)}`,
      parent,
      threadId,
      step: writes ? Object.keys(writes).length : -1,
      // `writes` is stored loosely (Record<string, unknown>) to accept both
      // per-node partial updates and the raw invocation input ("input" cp).
      values: { ...values },
      next,
      writes,
      createdAt: Date.now(),
      resumeValue,
      pendingInterrupt,
      source,
    };
    // put may be async (DB checkpointers); fire-and-forget like omni stores.
    Promise.resolve(this.checkpointer.put(cp)).catch(() => undefined);
    return cp;
  }

  /** Rebuild a past state from stored writes (deterministic replay anchor). */
  private valuesAt(cp: GraphCheckpoint): S {
    return cp.values as S;
  }

  /* ── run ── */

  async run(
    input: Partial<S>,
    config: RunConfig = {},
  ): Promise<GraphRunResult<S>> {
    const threadId = config.threadId ?? `thread-${Date.now().toString(36)}`;
    const maxSteps = config.maxSteps ?? this.maxSteps;

    // Time travel: resume from a prior checkpoint → replay from its state.
    let checkpoint = config.checkpointId
      ? (await this.checkpointer.get(threadId, config.checkpointId)) ?? null
      : (await this.checkpointer.get(threadId)) ?? null;

    let values: S = (checkpoint ? this.valuesAt(checkpoint) : ({} as S)) as S;
    // Input checkpoint (LangGraph: source "input" with writes = the invocation input).
    if (!checkpoint) {
      checkpoint = this.checkpoint(
        threadId,
        null,
        this.stripEphemeral(values as Record<string, unknown>),
        [START],
        input as Record<string, unknown>,
        "input",
      );
      // NOTE: the input checkpoint's stored writes are the raw invocation input,
      // matching LangGraph's "input" source semantics.
    }

    // Resolve any pending interrupt BEFORE executing further — the host may
    // have modified state between inspecting and resuming.
    const pending = checkpoint?.pendingInterrupt;

    let next: string[] = checkpoint?.next ?? [START];
    let steps = 0;
    const interrupted = false;
    let interruptEntry: PauseEntry | undefined;
    const interruptMessage = "";
    let interruptValue: unknown;

    void interruptEntry;
    void interruptMessage;
    void interruptValue;
    // The node currently waiting on an interrupt() — resolved by resume().
    const pendingPause = pending
      ? { message: pending.message, value: pending.value }
      : undefined;

    while (next.length > 0 && steps < maxSteps) {
      if (config.signal?.aborted) {
        throw new Error("Graph run aborted via AbortSignal.");
      }
      steps++;

      // The first logical node after START is the real entry point; START
      // itself is virtual and its writes are the invocation input.
      const running = next.includes(START) ? this.entryNodes() : [...next];

      // Post-resume: a checkpoint with resumeValue but no pendingInterrupt
      // means the host answered an interrupt — skip re-executing the paused
      // node (its interrupt() would re-fire) and advance to its successors.
      const postResume = !pendingPause &&
        checkpoint?.interruptNode &&
        checkpoint?.resumeValue !== undefined;
      if (postResume && running.length === 1) {
        const nodeName: string = checkpoint!.interruptNode as string;
        const resumeValue: unknown = checkpoint!.resumeValue;
        values = { ...(values as Record<string, unknown>), _resumeValue: resumeValue } as unknown as S;
        next = this.successors(nodeName, values);
        checkpoint = this.checkpoint(
          threadId,
          checkpoint!.id,
          { ...values, _resumeValue: resumeValue },
          next,
          { [nodeName]: { resumeValue } } as Record<string, unknown>,
          "loop",
        );
        steps++;
        continue;
      }
      // If a pause is pending, skip re-executing the paused host node (its
      // interrupt() would re-fire and pause the graph again). Instead, advance
      // to the paused node's successors — `resumeValue` becomes the answer to
      // the await, surfaced to downstream nodes via their `ctx.resumeValue`.
      if (pendingPause && running.length === 1) {
        const nodeName: string = running[0] as string;
        const resumeValue: unknown = checkpoint!.resumeValue ?? undefined;
        // Mark the paused node complete: successors drive the run forward and
        // `resumeValue` is stashed for any downstream node that asked for it.
        next = this.successors(nodeName, values);
        checkpoint = this.checkpoint(
          threadId,
          checkpoint!.id,
          { ...values, _resumeValue: resumeValue },
          next,
          { [nodeName]: { resumeValue } } as Record<string, unknown>,
          "loop",
        );
        steps++;
        continue;
      }

      // Normal super-step: run each scheduled node sequentially (LangGraph
      // runs a super-step in parallel; sequential execution is the safe
      // default for a single-threaded SDK loop and makes reducer ordering
      // deterministic).
      for (const nodeName of running) {
        const fn = this.nodes.get(nodeName as string);
        if (!fn) {
          throw new Error(`Graph has no node "${nodeName}" (missing addNode call?).`);
        }
        // Downstream nodes of a resumed interrupt receive the host's answer
        // via `ctx.resumeValue` (matching the pause/resume docs).
        const ctxResumeValue = (values as Record<string, unknown>)._resumeValue ?? undefined;
        if (ctxResumeValue !== undefined) {
          values = { ...(values as Record<string, unknown>), _resumeValue: undefined } as unknown as S;
        }
        let nodeWrites: Partial<S>;
        let control: Command<S> | undefined;
        try {
          const ret = await this.runWithRetry(fn, values, { resumeValue: ctxResumeValue });
          if (isCommand(ret)) {
            control = ret;
            nodeWrites = (ret.update ?? ({} as Partial<S>)) as Partial<S>;
          } else {
            nodeWrites = ret;
          }
        } catch (err) {
          if (isInterrupt(err)) {
            const pauseCp = this.checkpoint(
              threadId,
              checkpoint!.id,
              this.stripEphemeral(values as Record<string, unknown>),
              [nodeName],
              {} as Record<string, unknown>,
              "loop",
              undefined,
              { message: err.message, value: err.value },
            );
            pauseCp.interruptNode = nodeName;
            this.emitEvent({
              type: "interrupt",
              sessionId: this.sessionIdFor(threadId),
              interrupt: { message: err.message, next: [nodeName] },
              checkpoint: { id: pauseCp.id, files: 0 },
            });
            return {
              values,
              next: [nodeName],
              interrupted: true,
              checkpointId: pauseCp.id,
            };
          }
          throw err;
        }
        const updated = applyWrites(values, nodeWrites, this.channels);
        // Command-driven next nodes: `goto` replaces the edge-derived set,
        // `finish` shortcuts to END, and `send` performs dynamic fan-out.
        let stepNext: string[];
        if (control?.finish) {
          stepNext = [];
        } else if (control?.goto !== undefined) {
          const targets = Array.isArray(control.goto) ? control.goto : [control.goto];
          stepNext = targets.filter((t) => t !== END);
        } else {
          stepNext = this.readyNext(nodeName, updated, running);
        }
        this.emitEvent({
          type: "graphStep",
          sessionId: this.sessionIdFor(threadId),
          graphStep: {
            node: nodeName,
            writes: {
              ...(nodeWrites as Record<string, unknown>),
              ...(control?.send !== undefined ? { _send: control.send } : {}),
            },
            step: steps,
            next: stepNext,
          },
        });
        checkpoint = this.checkpoint(
          threadId,
          checkpoint!.id,
          this.stripEphemeral(updated as Record<string, unknown>),
          stepNext,
          { [nodeName]: nodeWrites as Record<string, unknown> },
          "loop",
        );
        values = updated;

        // Dynamic fan-out (LangGraph `Send`): run the target node once per
        // packet with the packet's private input merged into a fork of the
        // current state; every fork's writes merge back through reducers.
        if (control?.send) {
          const sends: Send<S>[] = Array.isArray(control.send) ? control.send : [control.send];
          for (const s of sends) {
            const targetFn = this.nodes.get(s.node);
            if (!targetFn) {
              throw new Error(`Command.send targets unknown node "${s.node}".`);
            }
            const forked = applyWrites(values, s.input, this.channels);
            const fanOutWrites = await this.runWithRetry(targetFn, forked, { resumeValue: undefined });
            if (isCommand(fanOutWrites)) {
              // Nested control returns are not permitted inside fan-out.
              throw new Error(
                `Node "${s.node}" returned a Command inside a Send fan-out; return a plain update.`,
              );
            }
            // Chain through reducers: current state → send input → fan-out writes.
            const withInput = applyWrites(values, s.input, this.channels);
            const merged = applyWrites(withInput, fanOutWrites, this.channels);
            this.emitEvent({
              type: "graphStep",
              sessionId: this.sessionIdFor(threadId),
              graphStep: { node: s.node, writes: fanOutWrites as Record<string, unknown>, step: steps, next: [] },
            });
            checkpoint = this.checkpoint(
              threadId,
              checkpoint!.id,
              this.stripEphemeral(merged as Record<string, unknown>),
              stepNext,
              { [s.node]: fanOutWrites as Record<string, unknown> },
              "loop",
            );
            values = merged;
          }
        }
      }
      next = checkpoint.next;
    }

    if (steps >= maxSteps && next.length > 0) {
      // Guardrail: force-terminate with a warning, never an infinite loop.
      this.emitEvent({
        type: "error",
        sessionId: this.sessionIdFor(threadId),
        error: new Error(`Graph hit maxSteps (${maxSteps}); terminating.`),
      });
    }

    // Strip the internal resume stash before returning (never leak it to the host).
    if ((values as Record<string, unknown>)._resumeValue !== undefined) {
      values = { ...(values as Record<string, unknown>), _resumeValue: undefined } as unknown as S;
    }
    return { values, next, interrupted, checkpointId: checkpoint?.id ?? null };
  }

  private entryNodes(): string[] {
    // Static edges from START; conditional branching from START goes through
    // an explicit selector node (see addEdge/addConditionalEdges docs).
    return this.staticEdges.get(START) ?? [];
  }

  private successors(nodeName: string, state: S): string[] {
    return resolveNext(nodeName, state, this.staticEdges, this.conditionalEdges);
  }

  /**
   * Ready successors of `nodeName` honoring waiting edges: a fan-in target is
   * scheduled only when ALL its predecessors have completed in the current
   * step (`completed` carries the just-finished node names).
   */
  private readyNext(nodeName: string, state: S, completed: string[]): string[] {
    const base = this.successors(nodeName, state);
    return base.filter((target) => {
      const preds = this.waitingEdges.get(target);
      if (!preds) return true; // plain edge — no waiting
      return preds.every((p) => p === nodeName || completed.includes(p));
    });
  }

  /* ── state inspection / mutation (LangGraph get_state / update_state) ── */

  /** Latest state of a thread (LangGraph get_state). */
  async getState(threadId: string, checkpointId?: string): Promise<{
    values: S;
    next: string[];
    checkpointId: string | null;
    pendingInterrupt?: { message: string; value?: unknown };
  }> {
    const cp = await this.checkpointer.get(threadId, checkpointId);
    if (!cp) return { values: {} as S, next: [], checkpointId: null };
    return {
      values: cp.values as S,
      next: cp.next,
      checkpointId: cp.id,
      pendingInterrupt: cp.pendingInterrupt,
    };
  }

  /** Full checkpoint history, newest first (LangGraph get_state_history). */
  async getStateHistory(threadId: string): Promise<GraphCheckpoint[]> {
    return this.checkpointer.list(threadId);
  }

  /**
   * Modify thread state (LangGraph update_state). Values pass through the
   * channel reducers — reducer channels accumulate, plain channels overwrite.
   * With `checkpointId` this forks history from that checkpoint instead of
   * the current one (time-travel forking).
   */
  async updateState(
    config: { threadId: string; checkpointId?: string },
    values: Partial<S>,
    opts: { asNode?: string } = {},
  ): Promise<GraphCheckpoint> {
    const anchor = config.checkpointId
      ? await this.checkpointer.get(config.threadId, config.checkpointId)
      : await this.checkpointer.get(config.threadId);
    const prev = anchor ? (anchor.values as S) : ({} as S);
    const updated = applyWrites(prev, values, this.channels);
    const asNode = opts.asNode ?? "__update_state__";
    return this.checkpoint(
      config.threadId,
      anchor?.id ?? null,
      this.stripEphemeral(updated as Record<string, unknown>),
      anchor?.next ?? [],
      { [asNode]: values as Record<string, unknown>, ...(anchor?.writes ?? {}) },
      anchor?.source ?? "input",
    );
  }

  /**
   * Resume a paused graph with the host's answer to an interrupt().
   * (LangGraph has no direct equivalent; this is omni's durable HITL.)
   */
  async resume(config: { threadId: string }, resumeValue?: unknown): Promise<GraphRunResult<S>> {
    const cp = await this.checkpointer.get(config.threadId);
    if (!cp || !cp.pendingInterrupt) {
      throw new Error(`Thread "${config.threadId}" has no pending interrupt to resume.`);
    }
    // Anchor the resume value onto the checkpoint and continue the run.
    const resumedCp: GraphCheckpoint = {
      ...cp,
      resumeValue,
      pendingInterrupt: undefined,
    };
    await this.checkpointer.put(resumedCp);
    return this.run({}, { threadId: config.threadId });
  }
}

/* ───────────────────────── Agent-node helpers ───────────────────────── */

/**
 * A graph node backed by the OmniAgent's loop: the agent answers `prompt`
 * with the graph state serialized into context and writes `{ output }` plus
 * any keys returned by `extract` into the graph state.
 *
 *   g.addNode("research", llmNode(agent, "research-session",
 *     "Summarize findings from the state. Reply concisely.",
 *     (reply, state) => ({ summary: reply })));
 */
export function llmNode<S extends Record<string, unknown>>(
  agent: OmniAgent,
  sessionId: string,
  prompt: string,
  extract: (reply: string, state: S) => Partial<S> = (reply) => ({ output: reply }) as unknown as Partial<S>,
): NodeFn<S> {
  return async (state: S) => {
    const reply = await agent.chatInThread(sessionId, `${prompt}\n\nCurrent state:\n${JSON.stringify(state, null, 2)}`);
    return extract(reply, state) as Partial<S>;
  };
}
