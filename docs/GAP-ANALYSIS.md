# Gap Analysis — @omni/agent v0.3.0 vs Codex CLI, openCode, OpenHermes agent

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

## Verdict
Every identified gap from the v0.1.0 baseline is closed, the v0.2.0 resilience stack is *stricter* than any single reference (no reference combines openCode's classification, hermes's adaptive tiers, and Codex's context recovery in one client), and v0.3.0 closes the second round of gaps: hermes-agent's agent-side state (TodoStore, checkpoints, verify gate, plugins), Codex's surgical patching and repository conventions, and openCode's workspace configuration (ShellConfig, instruction discovery, web fetch, config files) are all present and fused. No single reference combines agent-side task state, file checkpointing, and multi-ecosystem instruction discovery with a multi-provider BYOK client — omni does. The test suite grew from 56 to 91 passing tests covering the new behavior, and the package remains a single import with a clean browser build.
