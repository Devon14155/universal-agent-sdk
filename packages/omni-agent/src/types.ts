/**
 * Core types for the Omni Agent SDK.
 *
 * Design lineage:
 *  - ToolSpec / function schemas → OpenAI Codex CLI (`tools/src/tool_spec.ts`,
 *    OpenAI Responses API "function" tools)
 *  - Typed event streams → openCode (`ProviderEvent` / `AgentEvent` channels)
 *  - Toolsets, skills, delegation, verification → NousResearch hermes-agent
 */

/* ───────────────────────── Messages & tool calls ───────────────────────── */

export interface JsonSchemaObject {
  type: "object";
  properties?: Record<string, JsonSchema>;
  required?: string[];
  description?: string;
  additionalProperties?: boolean;
}

export type JsonSchema =
  | { type: "string"; enum?: string[]; description?: string; default?: string }
  | { type: "number"; description?: string; default?: number }
  | { type: "integer"; description?: string; default?: number }
  | { type: "boolean"; description?: string; default?: boolean }
  | { type: "array"; items?: JsonSchema; description?: string }
  | { type: "null" }
  | { anyOf: JsonSchema[]; description?: string }
  | JsonSchemaObject;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  reasoning?: string; // e.g. <think> blocks / reasoning_content
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  tool_call_id: string;
  content: string;
  isError?: boolean;
}

/* ───────────────────────── Tooling ───────────────────────── */

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
  /** If true, the tool is deferred: only listed when requested. */
  defer?: boolean;
  /** If true, the tool is exposed to subagents (default true). */
  exposeToSubagents?: boolean;
  /** Safety level used by guardrails and permission policies. */
  sensitivity?: "safe" | "read" | "write" | "exec";
  /**
   * hermes check_fn: runtime availability predicate. Return true for
   * available; false or a string reason excludes the tool from the model's
   * schema for that call, so the model never hallucinates tools that cannot
   * run (missing API key, missing binary, unconfigured backend).
   */
  availability?: () => boolean | string;
}

export interface ToolExecution {
  content: string;
  isError?: boolean;
}

export interface Tool {
  spec: ToolSpec;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecution>;
}

export interface ToolContext {
  /** Session id of the current conversation. */
  sessionId: string;
  /** Emit interim progress visible to the host app. */
  notify(message: string): void;
  /** Abort signal for long-running tools. */
  signal?: AbortSignal;
}

export interface SkillPack {
  name: string;
  description: string;
  triggers: string[]; // substrings/keywords that activate the skill
  content: string; // markdown instructions injected into context
}

/* ───────────────────────── Permission ───────────────────────── */

export type ApprovalLevel = "auto" | "ask" | "deny";

export interface PermissionRequest {
  id: string;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  description: string;
}

export interface PermissionDecision {
  granted: boolean;
  /** When false, the agent receives this as the tool result. */
  rationale?: string;
}

/* ───────────────────────── Events (openCode-style typed stream) ───────── */

export type AgentEventType =
  | "content" // assistant text delta
  | "thinking" // reasoning/research delta
  | "toolCallStart"
  | "toolCallEnd"
  | "error"
  | "elicitation" // human-in-the-loop question from the agent
  | "finish"
  | "compaction" // context was summarized
  | "delegateStart" | "delegateEnd"
  | "usage" // per-call token usage
  | "checkpoint" // checkpoint taken
  | "plan" // openCode plan mode: plan proposal awaiting host approval
  | "recurring" // hermes /loop: a recurring run completed a cycle
  | "graphStep" // LangGraph-style graph: a node completed
  | "interrupt" // graph paused for host inspection (HITL)
  | "debate"; // CrewAI/AutoGen-style debate panel turn

/** Payload for a completed recurring-run cycle (hermes /loop). */
export interface RecurringEvent {
  type: "recurring";
  sessionId: string;
  /** Recurring run id. */
  runId: string;
  /** Cycle number (1-based). */
  cycle: number;
  /** Final agent reply for this cycle. */
  reply: string;
  /** Whether this cycle backed off (self-pacing: reply unchanged). */
  backedOff: boolean;
  /** Next scheduled interval in ms (self-pacing) or fixed interval. */
  nextIntervalMs: number;
}

/** Options for `OmniAgent.startRecurring()` (hermes `/loop` semantics). */
export interface RecurringOptions {
  /** Fixed interval in ms. Omit (or 0) together with `selfPace` for self-pacing. */
  intervalMs?: number;
  /**
   * Hermes-style adaptive pacing: start fast, back off when consecutive
   * replies converge, reset when output changes.
   */
  selfPace?: boolean;
  /** Floor for self-pacing intervals (default 5000 ms). */
  minIntervalMs?: number;
  /** Ceiling for self-pacing intervals (default 15 * 60_000 ms). */
  maxIntervalMs?: number;
  /** Initial interval used by self-pacing before the first backoff (default 10_000 ms). */
  baseIntervalMs?: number;
  /** Session id for the recurring runs (one is minted if omitted). */
  sessionId?: string;
}

/** Handle returned by `OmniAgent.startRecurring()`. */
export interface RecurringRun {
  /** Opaque id returned by `startRecurring`. */
  id: string;
  /** Current interval in ms. */
  currentIntervalMs: number;
  /** Number of cycles executed so far. */
  cycles: number;
  /** Whether the run is currently active. */
  active: boolean;
}

export interface AgentEvent {
  type: AgentEventType;
  sessionId: string;
  content?: string;
  toolCall?: ToolCall;
  toolResult?: ToolResult;
  error?: Error;
  question?: string; // elicitation prompt
  usage?: { promptTokens: number; completionTokens: number; model: string };
  checkpoint?: { id: string; label?: string; files: number };
  plan?: { proposal: string; sessionId: string };
  recurring?: { runId: string; cycle: number; reply: string; backedOff: boolean; nextIntervalMs: number };
  /** LangGraph-style graph step: node completed with its partial state writes. */
  graphStep?: { node: string; writes: Record<string, unknown>; step: number; next?: string[] };
  /** LangGraph-style interrupt: the graph paused and awaits host inspection/resume. */
  interrupt?: { message?: string; next: string[] };
  /** CrewAI/AutoGen-style debate panel: one participant's turn. */
  debate?: { topic: string; round: number; phase: string; speaker: string; message: string };
  done?: boolean;
  finishReason?: "stop" | "tool_use" | "length" | "cancelled" | "error" | "guardrail_halt";
}

/* ───────────────────────── Providers (BYOK) ───────────────────────── */

export type AuthType = "api_key" | "bearer" | "none";

export interface ProviderProfile {
  /** Provider identifier, e.g. "openai", "anthropic", "openrouter", "ollama". */
  name: string;
  /** Default base URL. Users can override via config.baseUrl. */
  baseUrl: string;
  authType: AuthType;
  /** Model catalog for this provider (used by fallback chains). */
  models?: string[];
  /** Chat completions with tool calls; "responses" enables OpenAI Responses API. */
  apiMode: "chat_completions" | "responses";
  /** Optional quirks: omit empty tool choice, reasoning support, etc. */
  quirks?: {
    /** Wrap tool call args in {"input": {...}} envelope (Responses API style). */
    inputEnvelope?: boolean;
    /** Include reasoning_content / expose thinking. */
    reasoning?: boolean;
    /** Use natively-typed function tools (true) vs OpenAI-style (false). */
    nativeTools?: boolean;
    /** Stream tool call deltas as separate chunks. */
    streamToolCalls?: boolean;
  };
}

export interface CompletionChoice {
  content: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "error";
  usage: { promptTokens: number; completionTokens: number };
}

/** The request failed because the context window was exceeded (Codex CodexErrorDetails.ContextWindowExceeded). */
export class ContextWindowExceededError extends Error {
  isContextExceeded = true;
}

/** Hard cap on a single tool result injected into the context (openCode MaxOutputLength). */
export const MAX_TOOL_RESULT_CHARS = 30_000;

/** Hard cap on file reads in bytes (codex file-size limit). */
export const MAX_READ_BYTES = 500 * 1024;

export interface CompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Emit raw text deltas to the host app. */
  onDelta?(delta: string): void;
  onThinkingDelta?(delta: string): void;
}

/**
 * Provider client — one per configured endpoint.
 */
export interface ProviderClient {
  complete(req: CompletionRequest): Promise<CompletionChoice>;
}

/* ───────────────────────── Config ───────────────────────── */

export interface OmniAgentConfig {
  /** "provider:model" e.g. "openai:gpt-5", "anthropic:claude-sonnet-4-5", "ollama:qwen3". */
  model: string;
  /** BYOK — required. */
  apiKey?: string;
  /** BYOK — override the provider's default base URL. */
  baseUrl?: string;
  /** System instructions for the agent. */
  instructions?: string;
  /** Toolset names to enable. Default: ["universal"]. */
  toolsets?: string[];
  /** Fallback models tried on capacity/5xx errors, in order. */
  fallbackModels?: string[];
  /** Max consecutive tool iterations per turn before forced answer. */
  maxIterations?: number;
  /** Default approval level for tools. */
  permission?: { default: ApprovalLevel; grants?: Record<string, ApprovalLevel> };
  /** Long-term memory toggle. */
  memory?: { enabled?: boolean; path?: string };
  /** Max conversation tokens before auto-summarization. */
  maxContextTokens?: number;
  /** Advisory fan-out: extra models asked to review before final answer. */
  moa?: { enabled?: boolean; models?: string[] };
  /** Abort the whole agent from outside. */
  signal?: AbortSignal;

  // ─── v0.3.0 additions (round-2 audit: Codex / openCode / Hermes) ───

  /** Directories/files to scan for instruction documents (AGENTS.md, CLAUDE.md, opencode.md, .cursorrules …). */
  instructionsPaths?: string[];
  /** When true, instructions documents are discovered automatically from cwd. Default true. */
  discoverInstructions?: boolean;
  /** Transparent filesystem snapshots before mutating tool calls (hermes checkpoints). */
  checkpoints?: { enabled?: boolean; dir?: string; maxAgeHours?: number };
  /** Node-only: JS plugin modules loaded from these directories (hermes plugins). */
  pluginsDirs?: string[];
  /** Optional host-supplied verifier for the verify_task tool (hermes verification gate). */
  verifier?: (output: string, task: string) => Promise<{ passed: boolean; feedback?: string }>;
  /** Shell configuration for the shell tool (openCode ShellConfig). */
  shellConfig?: { path?: string; args?: string[] };
  /** Agent-side persistent todo list (hermes TodoStore). Enabled by default; survives compaction via re-injection. */
  todo?: { enabled?: boolean; persistPath?: string };
  /** Max retry attempts for transient provider errors (openCode maxRetries). Default 3. */
  maxRetries?: number;
  /**
   * openCode plan mode: "plan" — the agent first proposes a plan and pauses
   * for host approval (via the `plan` event / answerElicitation) before
   * executing; "chat" — normal agentic loop. Default "chat".
   */
  mode?: "chat" | "plan";
  /** Auto-recover from context-window-exceeded errors by compacting once and retrying (Codex compact_model_fallback). Default true. */
  recoverContextExceeded?: boolean;
}

/* ───────────────────────── Todo store (hermes TodoStore) ───────────────── */

export interface TodoItem {
  id: string;
  text: string;
  done?: boolean;
}

export interface TodoEntry {
  id: string;
  text: string;
  done?: boolean;
  updatedAt?: number;
}

/** The header prefix the loop uses to re-inject the todo list after compaction (hermes TODO_INJECTION_HEADER). */
export const TODO_INJECTION_HEADER = "[Your active task list was preserved across context compression]";

/** Hard cap on a single todo item's text length (hermes MAX_TODO_CONTENT_CHARS). */
export const MAX_TODO_CONTENT_CHARS = 4_000;
/** Hard cap on the number of todo items (hermes MAX_TODO_ITEMS). */
export const MAX_TODO_ITEMS = 256;

/** Host-supplied verifier signature for the verify_task tool (hermes verification gate). */
export type VerifierFn = (output: string, task: string) => Promise<{ passed: boolean; feedback?: string }>;
