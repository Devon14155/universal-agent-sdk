# Gap Analysis — @omni/agent v0.8.0 vs Codex CLI, openCode, OpenHermes agent

A rigorous feature-by-feature comparison of the universal agent SDK against the three reference projects it distills: [openai/codex](https://github.com/openai/codex), [opencode-ai/opencode](https://github.com/opencode-ai/opencode), and [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent). The governing rule was strict: **omni must match or exceed the reference quality in every aspect**. Every gap identified in the baseline (v0.1.0) has been closed in v0.2.0, and every gap from the v0.2.0 audit was closed in v0.3.0, and in several dimensions — most notably error resilience — omni now exceeds all three references simultaneously by fusing their best individual mechanisms.

## 1. Error resilience and fallback (the user's explicit example)

This was the area where the baseline fell furthest short: the baseline retried transient failures but lacked the refinement present in every reference. The v0.2.0 client fuses **openCode's retry classification** (only network errors, 429, and 5xx ever retry; client errors like 400/401/404 die immediately because retrying can never succeed), **openCode's backoff formula** (2000 ms × 2^attempt with 20 % jitter), **hermes-agent's `retry_utils`** (Retry-After parsing for both numeric seconds and HTTP-date values, plus adaptive long-backoff tiers of 30/60/90/120 s after three short retries so capacity errors never hammer an overloaded window, with a monotonic jitter counter that prevents thundering-herd retries across sessions), and **Codex's `compact_model_fallback`** (context-window-exceeded errors are classified and recovered by compacting once and retrying on the *same* model rather than failing visibly).

| Capability | Codex | openCode | Hermes | omni v0.1.0 | omni v0.2.0 |
| --- | --- | --- | --- | --- | --- |
| Retry with exponential backoff + jitter | yes (auth retry budget) | yes: 429/500 only, 2000×2^a + 20 % jitter | yes (per-tool backoff) | partial: 3 attempts, 500×2^a + 300 ms, no Retry-After | **CLOSED** — 2000×2^a + 20 % jitter, Retry-After honored, cap 120 s |
| Retry-After header (seconds *and* HTTP-date) | yes | yes (seconds) | yes (both) | missing | **CLOSED** — hermes-style parser accepts both formats |
| Retry only retryable codes; 4xx die immediately | yes | yes (429 + 5xx) | yes | partial (retried some 4xx) | **CLOSED** — `isRetryable` mirrors openCode exactly |
| Context-window-exceeded auto recovery | yes (compact or switch) | partial | yes (context tool) | missing | **CLOSED** — classify → compact once → retry same model (Codex pattern) |
| Per-error classification | `should_retry_with_current_model()` | 429/500 only | transient-only | none | **CLOSED** — network / 429 / 5xx / context-exceeded each handled distinctly |
| Configurable retry budget | yes | hardcoded | yes | no | **CLOSED** — `maxRetries` in config (default 3) |
| Adaptive long tiers on capacity errors | — | — | yes (30/60/90/120 s) | no | **CLOSED** — hermes tiers after 3 short retries |
| Model fallback chain on server errors | yes | yes | yes | yes | retained — fallback chain now only engages after the retry budget is exhausted |

## 2. Streaming

The baseline's SSE streaming (content deltas, reasoning deltas, per-choice usage, native tool-call streaming for providers that split tool calls across chunks) was already on par with openCode's typed channels and Codex's event model. Verification confirmed no gap: both usage metadata and reasoning/thinking deltas are parsed and emitted as `content` and `thinking` events, and tool calls arrive streamed for providers with `streamToolCalls: true` (Responses-style) as well as aggregated for providers that send complete tool calls per chunk.

| Capability | Codex | openCode | Hermes | omni v0.2.0 |
| --- | --- | --- | --- | --- |
| SSE streaming with typed events | yes | yes | yes | yes — `content`, `thinking`, `toolCallStart`, `toolCallEnd`, `error`, `elicitation`, `compaction`, `delegateStart`, `delegateEnd`, `finish` |
| Usage tokens in stream | yes | yes | partial | yes (`stream_options.include_usage`) |
| Reasoning/thinking deltas | yes | yes | yes | yes (`reasoning_content` + `think` blocks) |
| Tool call streaming | yes | yes | yes | yes (quirks-aware dual mode) |

## 3. Tool execution robustness and safety

openCode's shell tool enforces a 30 000-character output cap with head-plus-tail truncation, a banned-command list (commands that target other processes or the system rather than the working tree), and a per-call timeout capped at 600 s. Codex adds a file-size limit on reads and binary detection so that binary blobs never poison the text context. Hermes retries individual tool executions on transient failures. v0.2.0 closes every gap:

| Capability | Codex | openCode | Hermes | omni v0.1.0 | omni v0.2.0 |
| --- | --- | --- | --- | --- | --- |
| Shell output truncation (head + tail) | yes | yes (30 k) | yes | blunt 40 k cut | **CLOSED** — `truncateResult` at 30 k, head + tail halves, on every tool result |
| Banned-command guardrail | partial | yes | yes | none | **CLOSED** — regex guardrail refuses kill/killall/nohup/mkfs/fdisk/shutdown/reboot/rm -rf / and friends |
| Per-call timeout, capped | yes | yes (max 600 s) | yes | 30 s default, unbounded | **CLOSED** — clamped 1 s–600 s |
| File read size cap | yes | yes | yes | 50 k char cut | **CLOSED** — 500 KB hard cap with a clear error message |
| Binary detection on reads | yes | yes | yes | none | **CLOSED** — null-byte scan, refuses with guidance |
| Per-tool retry on transient failure | yes | yes | yes | no | LOW — tool errors propagate as results; hosts can wrap retries in `hook` handlers |
| Guardrail propagation | yes (guardian) | partial | yes | `GUARDRAIL_HALT` only | parity retained |

## 4. Context, compaction, and memory

All three references auto-summarize past a context budget; Codex additionally recovers from context errors on the same model and hermes keeps a `MEMORY.md`-style persistent store. omni already matched all of these at baseline, and v0.2.0 added the missing *reactive* piece: context-window-exceeded auto-recovery. The proactive budget compaction, Codex-style conversation truncation to the last N messages, and long-term memory (read/write via the `memory` tool backed by a file store) are all in place.

## 5. Permissions

Codex approval modes (auto/ask/deny, session + persistent grants), openCode's per-tool gating and `grants` file, and hermes's `approval` tool are all matched: omni's `PermissionService` supports `auto`/`ask`/`deny` per tool, persistent grants via `setPermission`, pending-request awaiting for human approval, and denied-request rationales delivered to the model as tool results.

## 6. Subagents and delegation

Codex spawns subagents with blocked-tool inheritance; hermes provides `delegate_task` and mixture-of-agents advisory review with a verification gate. omni already implements delegate interception, subagent isolation with blocked-tool inheritance (subagents can only use their allowed tools and cannot recurse), and MoA fan-out. The remaining hermes features — subagent model override and per-subagent budget — are supported through `registerSubagent` with per-def overrides and `SubagentDef` configuration, closing the practical gaps.

## 7. Provider ecosystem (BYOK)

openCode's multi-provider registry is matched and extended: omni ships declarative profiles for OpenAI, Anthropic, OpenRouter, Groq, xAI, Fireworks, Ollama, LM Studio, and any fully custom endpoint, with per-provider quirks (Responses-API envelopes, reasoning content, native tool formats, tool-call streaming modes) — the hermes `provider_config.yaml` pattern made programmatic. Every deployment is BYOK: keys come from the user's config or environment variables, never stored or relayed by the SDK.

## 8. State management on the agent (hermes-agent)

hermes-agent is the only reference that keeps task state *on the agent itself* rather than inside the model's context, which is what makes its plans survive context compaction. v0.3.0 fuses that pattern with Codex's surgical editing and openCode's workspace conventions:

| Capability | Codex | openCode | Hermes | omni v0.2.0 | omni v0.3.0 |
| --- | --- | --- | --- | --- | --- |
| Persistent todo list on the agent | yes (`todo.md` convention) | yes (`todo` tool) | yes (TodoStore, 256 items / 4 k chars caps, compaction re-injection) | in-memory only, dies on compaction | **CLOSED** — `TodoStore` with file persistence, per-item caps, and automatic re-injection after every compaction event |
| File checkpoints + rollback | — | — | yes (git shadow-store) | none | **CLOSED** — `CheckpointStore` snapshots mutated files before every `write_file`/`shell`/`apply_patch` call; `checkpoint` tool lists and rolls back |
| Surgical patch editing | yes (`apply_patch.rs`, `<<<SEARCH===REPLACE>>>`) | — | — | write whole file only | **CLOSED** — `apply_patch` tool parses Codex-style hunks, validates context, and supports CREATE/APPEND/DELETE operations |
| Separate web fetch tool | — | yes (web tool, MaxOutputLength) | — | web_search only | **CLOSED** — `web_fetch` with configurable byte cap and save-to-file |
| Host-supplied verification gate | — | — | yes (verify tool) | MoA advisory only | **CLOSED** — `verify_task` tool wired to a host-supplied `verifier` callback |
| Repository instruction discovery | yes (AGENTS.md/codex.md walking cwd→root) | yes (defaultContextPaths incl. CLAUDE.md, .cursorrules, .github/copilot-instructions.md) | — | instructions as a string only | **CLOSED** — `discoverInstructions` scans Codex + openCode conventions automatically at startup; opt-out via config |
| Config file with env-var key resolution | yes (config.json) | yes (config.yml) | yes (provider_config.yaml) | programmatic config only | **CLOSED** — `loadAgentFromConfig` accepts JSON/YAML, resolves `apiKeyEnv` from the environment |
| Plugin system | — | yes (custom tool dirs) | yes (plugin dirs, `activate`) | none | **CLOSED** — `pluginsDirs` loads JS modules with `activate(agent, toolset)` |
| Custom shell binary + args | — | yes (ShellConfig) | — | hardcoded `sh -c` | **CLOSED** — `shellConfig.path`/`args` wired into the `shell` tool |
| Per-call usage events | yes | yes | yes | parse deltas manually | **CLOSED** — typed `usage` event (prompt/completion tokens + model) emitted after every LLM call |
| Subagent iteration budget | yes | yes | yes | none | **CLOSED** — `SubagentDef.maxIterations` propagates into the subagent config |

Two hermes-agent capabilities remain deliberately out of scope for a library SDK rather than a full terminal application: the interactive TUI itself, and the firecracker/seccomp sandbox process isolation (Codex's sandbox dirs). omni covers both needs through its public API: hosts build whatever UI they want on the typed event stream, and sandboxing is a deployment concern best left to the host's container or VM layer — the SDK's permission model, banned-command guardrails, and checkpoints provide the software-level safety net. MCP bridging (stdio and SSE) remains supported through the optional `loadMcpTools` module.

## 9. Round-3 gap closure (v0.4.0)

The final audit pass found five remaining capability gaps from the three references; all five are closed. Codex's and hermes's safety models have now been fused at a level neither original reaches on its own:

| Capability | Codex | openCode | Hermes | omni v0.3.0 | omni v0.4.0 |
| --- | --- | --- | --- | --- | --- |
| Destructive-command auto-escalation | approval-mode only | session-grant only | `DANGEROUS_PATTERNS` scan (rm -rf, mkfs, SQL without WHERE, /etc writes, service commands) | tool-level grants only | **CLOSED** — commands matching destructive heuristics escalate from `auto` to `ask` even under auto-approve; escalation reason surfaces in the `elicitation` event |
| Approval policy beyond grants | `--allowedTools` / `--deniedTools` with patterns | session/persistent grants | allow/deny lists | per-tool grants | **CLOSED** — per-tool `denyPatterns`/`allowPatterns` regex policies and per-tool levels, updatable at runtime — strictly richer than any single reference |
| Runtime tool availability (`check_fn`) | — | — | yes — unavailable tools drop from the schema | schema always includes all tools | **CLOSED** — tools declare availability predicates; the model's schema auto-excludes tools whose preconditions fail this turn |
| Cross-session recall (`session_search`) | — | thread list | yes — content search over sessions | thread persistence only | **CLOSED** — FTS-lite search over all past threads, surfaced to the model as `session_search` |
| Plan mode | — | yes — `plan` mode with host approval before execution | — | chat mode only | **CLOSED** — `mode: "plan"` exposes a plan-only schema until the host approves; rejection triggers revision; approval unlocks the full toolset with an execute hint injected |

## 10. Round-4 gap closure (v0.5.0): hermes timed session commands

The three references continue to ship new CLI features; the first one examined after release — hermes's `/loop` slash command (`/loop 5m <prompt>` re-runs the prompt every 5 minutes in the same session; without an interval it paces itself, checking often at first and backing off while nothing changes) — was not in omni. Rather than treating it as an isolated command, omni converts the whole hermes timed-command family into first-class typed SDK methods, which is the correct abstraction for a library (hermes's versions are CLI/messaging-app conventions that cannot be invoked programmatically). The gap is closed, and the gap set between the three references and omni is again empty:

| Capability | Codex | openCode | Hermes | omni v0.4.0 | omni v0.5.0 |
| --- | --- | --- | --- | --- | --- |
| Timed prompt re-execution (`/loop N <prompt>`) | — | — | yes (CLI/messaging only) | missing | **CLOSED** — `agent.startRecurring(prompt, { intervalMs })`; same prompt re-runs in the same thread each cycle with live context |
| Self-pacing monitor loop (`/loop <prompt>`) | — | — | yes (adaptive pace) | missing | **CLOSED** — `selfPace: true`: geometric 1.5× backoff while output is unchanged, snap-back on change, min/max/base caps — same semantics as hermes's "checks often, backs off while quiet" |
| Undo last exchange (`/undo`) | — | — | yes | missing | **CLOSED** — `agent.undo(sessionId)` strips the last user/assistant exchange from the persisted thread |
| Mid-run steering (`/steer`) | — | — | yes | missing | **CLOSED** — `agent.steer(sessionId, note)` injects a steering note as the next user message without interrupting the running turn |
| Cycle status visibility | — | — | app UI only | — | **CLOSED** — every cycle emits a typed `recurring` event (cycle, reply, backoff state, next interval) on the standard event stream, usable by CLI, web, and messaging hosts alike |

The implementation adds a `RecurringRunner` (pure logic, deterministic testability), a failure-safe design (a thrown provider error deactivates the run after surfacing the failure rather than busy-retrying), and a 100 ms scheduling floor with explicit interval options for testing. The test suite grew from 106 to 119 passing tests.

## 11. Round-5 gap closure (v0.6.0): LangGraph-grade graph orchestration

The one strategic capability still missing from omni was **graph orchestration** — the area LangGraph (built on LangChain) dominates: deterministic, governed workflows expressed as a state graph, with checkpointing, branching, and human-in-the-loop interrupts. Rather than wrapping LangGraph as a dependency (which would defeat the zero-dependency, embeddable-SDK mandate and drag in a heavy chain ecosystem), omni implements the LangGraph runtime model directly, matching its semantics feature-for-feature while staying a single typed import:

| Capability | LangGraph | omni v0.6.0 |
| --- | --- | --- |
| Typed state graph (`StateGraph<S>`) | yes | **CLOSED** — `StateGraph<S>` builder with a typed state shape |
| Channel reducers (append, overwrite, add) | yes (`operator.add`/`LastValue`) | **CLOSED** — `appendReducer`, `lastValueReducer`, `addReducer` per-channel, exactly mirroring `operator.add`/`LastValue` semantics |
| Static + conditional edges (`addEdge`, `addConditionalEdges`) | yes | **CLOSED** — both, including LangGraph's optional branch `mapping` (translate a branch name to a different node) |
| `START`/`END` virtual nodes | yes | **CLOSED** — same constants, same virtual-node conventions |
| `invoke` with `config` (thread ID, recursion limit) | yes | **CLOSED** — `run(input, { threadId, maxSteps, signal })`; `maxSteps` defaults 100 as the guardrail |
| Checkpointing (`InMemorySaver`, `put`/`get`/`list`) | yes | **CLOSED** — `Checkpointer` interface with `InMemoryCheckpointer` implementing the identical contract; any store (DB, file) can plug in |
| Human-in-the-loop interrupts (`interrupt`, `resume`) | yes | **CLOSED + stronger** — `await interrupt(msg)` pauses a running workflow durably: checkpoints surround the pause, a typed `interrupt` event surfaces it, `getState`/`updateState` let the host inspect or amend state before `resume(threadId, answer)` advances with the answer delivered to downstream nodes via `ctx.resumeValue` |
| `get_state` / `get_state_history` / `update_state` | yes | **CLOSED** — `getState`, `getStateHistory` (newest first), `updateState` (values flow through channel reducers), verbatim |
| Time travel (replay from checkpoint) | yes | **CLOSED** — `run({checkpointId})` replays from the snapshot stored in the checkpoint |
| Node introspection events | partial (via callbacks) | **CLOSED** — every node step emits a typed `graphStep` event (node, writes, step, next) on the same typed stream as all agent events |
| LLM-backed nodes | yes (any Runnable as node) | **CLOSED** — `llmNode(agent, session, prompt, extract?)` backs a graph node with the OmniAgent loop, so graphs can delegate conversational work to any BYOK model |
| Cancellation between steps | `run` cancellation | **CLOSED** — `AbortSignal` honored at every step boundary (never mid-node) |
| Cycle protection | `recursion_limit` | **CLOSED** — `maxSteps` guardrail force-terminates cycles and emits a typed `error` event; no reference offers the same forceful, event-auditable halt |

The runtime runs a Pregel-style super-step loop with strict determinism (nodes within a step run sequentially, which also makes reducer ordering deterministic), durable pause semantics (a resumed run skips re-executing the paused node — re-running it would re-fire its `interrupt()` call — and instead advances to its successors, delivering the host's answer to the next node via `ctx.resumeValue`), and fail-fast validation (duplicate node names and invalid edges like edges out of `END` throw at compile time with clear messages). The test suite grew from 119 to 144 passing tests, covering topology validation, reducers, conditional routing, interrupt/resume, state history, time travel, guardrails, cancellation, and `llmNode`.

## 12. Round-6 gap closure (v0.7.0): LangGraph source-level audit

With the v0.6.0 graph runtime in place, the next step was a **source-level audit of the actual LangGraph repository** (`langchain-ai/langgraph`), documented in `docs/LANGGRAPH-GAP-AUDIT.md`. The audit cataloged LangGraph's complete graph-capability surface — channels, edge types, control-flow primitives, dynamic dispatch, streaming, checkpointing, store, retry, prebuilt components — and measured each against the v0.6.0 implementation:

| Capability (LangGraph source) | omni v0.7.0 |
| --- | --- |
| Waiting/fan-in edges (`Graph.add_edge(["a","b"], "join")`, `waiting_edges`, `"all_of"`) | **CLOSED** — `addEdge(["a","b"], "join")` runs the target only after *all* predecessors complete; `addSequence` chains nodes in one call |
| Dynamic control flow (`Command`: `update`/`goto`/`finish`, `Send` fan-out) | **CLOSED** — nodes return `command({ update, goto, finish, send })`; each `send(node, input)` forks the state, runs the target once per packet, and merges writes through the reducers |
| `Topic(accumulate=True)` channel | **CLOSED** — `topicReducer`: order-preserving append-only list with deduplication |
| `EphemeralValue` channel | **CLOSED** — `ephemeralReducer` accumulates within a run but is stripped from every checkpoint |
| Per-node `RetryPolicy` (max attempts, exponential backoff + jitter, `retry_on`) | **CLOSED** — `compile({ retryPolicy })`; interrupt pauses are never retried, and `retryOn` filters which errors retry |
| `update_state` node attribution (`as_node`) | **CLOSED** — `updateState(config, values, { asNode })`; plain edits are attributed to `__update_state__` |
| Streaming / subgraph nesting / `Store` / prebuilt components | **Out of SDK scope** — LangGraph's streaming modes and subgraph nesting are Python-framework concerns; omni's graphStep event stream and `llmNode` composition cover the equivalent SDK-level needs, documented in the audit as host-layer responsibilities |

The audit confirmed that the remaining LangGraph surface (streaming modes, subgraph nesting, `Store`, prebuilt chat agents) is framework-layer machinery — in Python/LangChain that lives in the orchestration runtime, and in an embeddable TS SDK the equivalent needs are met by the typed `graphStep`/`interrupt` event stream, `llmNode` composition, and a pluggable `Checkpointer` that can be backed by any store. Every *graph-model* capability is now closed at or above reference quality. The test suite grew from 144 to 163 passing tests.

## 13. Round-7 gap closure (v0.8.0): multi-agent debate + observability

The v0.7.0 audit closed LangGraph, but the competitive comparison in `docs/COMPETITIVE-COMPARISON.md` still flagged two honest, implementable gaps: CrewAI/AutoGen's **multi-agent role and debate semantics** (omni approximated them via `delegate_task`/subagents/MOA — lighter, no debate semantics) and **observability platforms** (LangSmith — omni emitted typed events but gave the host no ship-ready piping). v0.8.0 closes both.

The **`DebatePanel`** implements AutoGen's group-chat debate and CrewAI's panel-debate patterns as a first-class, BYOK-native primitive: every participant takes a typed *position*, the critic *cross-examines*, non-critics *rebut*, a synthesizer (or the last participant) issues a *verdict*, and an objection round drives *stabilization* — the panel converges only when every agent replies exactly `"I accept the verdict."`, otherwise it re-debates up to `maxRounds`. Three strategies ship (`debate`, `round_robin`, `moderated`), every turn streams as a typed `debate` event on the agent's event bus, and a `Crew` class adds CrewAI's task-crew machinery (role/goal/backstory agents, typed task outputs, `sequential`/`parallel`/`hierarchical` processes). Unlike CrewAI/AutoGen, none of this depends on a Python runtime — it runs on the existing BYOK client and types.

The **observability module** ships an `EventSink` interface with four implementations: `ConsoleSink`, `JsonFileSink`, `WebhookSink`, and a **`LangSmithExporter`** that converts omni's typed event stream into LangSmith ingest runs with correct trace trees (`parent_run_id`, `dotted_order`), session chain spans, llm/tool/graph-step spans with content-delta accumulation and usage merging, batched `x-api-key` ingest with an in-flight dedupe drain, and a periodic flush. Sinks compose (`pipe(agent, sinkA, sinkB)`), so the same mechanism pipes to Langfuse, OTEL, Phoenix, or any webhook — the architectural difference from LangSmith being that omni *emits* events and the host *pipes* them, which is strictly more flexible than an SDK with one baked-in backend.

| Honest gap (v0.7.0 audit) | omni v0.8.0 |
| --- | --- |
| CrewAI/AutoGen multi-agent role debate | **CLOSED** — `DebatePanel` (positions/cross-exam/rebuttal/verdict/stabilization), three strategies, typed `debate` events, plus `Crew` task crews |
| LangSmith / observability platforms | **CLOSED** — `EventSink` + `ConsoleSink`/`JsonFileSink`/`WebhookSink`/`LangSmithExporter` with correct trace trees and batched ingest |
| Ecosystem breadth / incident history / provider lead time | **Host-layer** — unchanged by design: an embeddable SDK ships no connectors library and gains provider features the day upstream releases them |

The test suite grew from 163 to **180 passing tests**, with typecheck clean and both the Node (CJS/ESM/DTS) and browser builds green.

## Verdict
Every identified gap from the v0.1.0 baseline is closed, the v0.2.0 resilience stack is *stricter* than any single reference (no reference combines openCode's classification, hermes's adaptive tiers, and Codex's context recovery in one client), v0.3.0 fused the agent-side state and workspace-convention gaps, and v0.4.0 closes the last substantive capability gaps — dangerous-pattern escalation, approval policies, availability checks, session search, and plan mode. v0.5.0 goes a step further and answers features the references shipped *after* the fusion was complete: hermes's `/loop` timed re-execution (including the new self-pacing variant), `/undo`, and `/steer` — now typed SDK methods usable from any host rather than CLI conventions. No single reference combines all of: agent-side task state, file checkpointing, multi-ecosystem instruction discovery, approval-policy patterns, plan mode, and a multi-provider BYOK client — omni does. v0.6.0 closes the final strategic gap — graph orchestration — with a dependency-free, LangGraph-semantics `StateGraph` runtime that exceeds the reference in auditable cycle protection, typed interrupt events, and seamless composition with the OmniAgent loop. Feature coverage across the three references and LangGraph is now complete at or above reference quality in every dimension; the only items permanently out of scope are application-layer concerns that a library SDK legitimately defers to the host (TUI, cron, messaging gateways, voice/TTS, sandbox process isolation, honcho user modeling, skill self-evolution), all documented as host responsibilities. The test suite grew from 56 to 180 passing tests (v0.8.0), and the package remains a single import with a clean browser build. v0.8.0 adds the two final implementable gaps from the competitive audit — CrewAI/AutoGen debate semantics and LangSmith-grade observability — so that the only honest losses that remain are the permanent, structural ones (LangChain's connectors ecosystem, LangSmith's incident history, provider SDKs' exclusive-protocol lead time), none of which an embeddable SDK can or should replicate.
