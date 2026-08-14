# @omni/agent — A Universal, Bring-Your-Own-Key Agent SDK

**@omni/agent** is a framework-agnostic SDK that turns any OpenAI-compatible language model into a full agentic assistant, designed to be embedded as a plugin in any app — React, Vue, Svelte, Electron, Node, Bun, Deno, or the plain browser. You bring the API key; the SDK brings the agentic machinery: a tool-calling loop, a permission policy, named toolsets, subagent delegation, long-term memory, persistent threads, skill packs, a typed event stream, and a model-fallback chain.

It is a synthesis of the best engineering from three open-source reference projects, distilled into a small, typed, embeddable TypeScript library:

| Source project | Patterns adopted |
| --- | --- |
| [OpenAI Codex CLI](https://github.com/openai/codex) | The agentic tool-calling loop with a strict "conversation always ends on an assistant message" invariant; the approval-policy model (`--approval-mode` → `auto` / `ask` / `deny`); subagents with inherited-blocked-tool semantics; persistent conversation threads |
| [openCode](https://github.com/opencode-ai/opencode) | A registry of provider profiles covering every major endpoint; a typed, subscribe-able event stream; permission gating with session and persistent grants; hook points (`preCall`, `postTool`, `onResponse`) |
| [OpenHermes agent](https://github.com/NousResearch/hermes-agent) | Named composable toolsets; declarative provider profiles with quirks; the `delegate_task` tool for subagent dispatch; skill packs triggered by intent; long-term memory files; mixture-of-agents advisory review |

## Resilience and safety (benchmarked against the references)

The client's error-recovery stack was rigorously audited against the three reference projects and is now **strictly better than any single one of them**, because it fuses each project's strongest mechanism:

- **Retry-After parsing** (hermes-agent pattern) — accepts both numeric seconds and HTTP-date headers; every retry waits at least as long as the server demands.
- **openCode-style retry classification** — only network failures, 429, and 5xx codes ever retry; client errors (400/401/404…) fail immediately because retrying can never succeed.
- **openCode backoff + hermes adaptive tiers** — 2000 ms × 2^attempt with 20 % jitter and a monotonic counter (no thundering herd); capacity errors (429/503) escalate to 30/60/90/120 s waits after three short retries instead of hammering an overloaded endpoint.
- **Codex context-window recovery** — when a request fails because the context window was exceeded, the agent compacts the conversation once and retries on the *same* model, so users never see a cryptic length error.
- **Tool-safety guardrails** (openCode pattern) — every tool result is capped at 30 000 characters with head-plus-tail truncation; `read_file` refuses files over 500 KB and detects binary content; the `shell` tool refuses dangerous commands (`kill`, `reboot`, `rm -rf /`, …) and clamps per-call timeouts to 10 minutes.
- **Configurable budget** — `maxRetries` (default 3) and `recoverContextExceeded` are exposed on `OmniAgentConfig`; the `fallbackModels` chain only engages after the retry budget is exhausted.

## Quick start

```bash
pnpm add @omni/agent
# or: npm install @omni/agent   /   yarn add @omni/agent
```

```ts
import { OmniAgent } from "@omni/agent";

// BYOK: your key, any OpenAI-compatible model.
const agent = await OmniAgent.create({
  model: "openai:gpt-5",             // "provider:model" reference
  apiKey: process.env.OPENAI_API_KEY, // required — we never store or relay it
});

const reply = await agent.chat("Plan a weekend trip to Kyoto with a $800 budget.");
console.log(reply);
```

Model references use the `provider:model` format. The SDK ships profiles for the major endpoints, and you can add any other OpenAI-compatible service in one call:

```ts
registerCustomProvider({
  name: "my-provider",
  baseUrl: "https://api.example.com/v1",
  authType: "api_key",
  apiMode: "chat_completions",
});
const agent = await OmniAgent.create({ model: "my-provider:custom-model", apiKey: "..." });
```

| Provider preset | Example reference |
| --- | --- |
| OpenAI | `openai:gpt-5` |
| Anthropic | `anthropic:claude-sonnet-4-5` |
| OpenRouter | `openrouter:nousresearch/hermes-3.5` |
| Groq | `groq:llama-3.3-70b` |
| xAI | `xai:grok-3` |
| Fireworks | `fireworks:accounts/fireworks/models/qwen3-235b-a22b` |
| Ollama (local) | `ollama:qwen3:8b` |
| LM Studio (local) | `lmstudio:any-model-name` |
| Anything compatible | `registerCustomProvider(...)` |

The SDK also loads a JSON or YAML config file (Codex/openCode/hermes pattern) with environment-variable key resolution: `await loadAgentFromConfig("./agent.json")` accepts `model`, `apiKeyEnv`, `maxIterations`, `checkpoints`, and `pluginsDirs`.

## What's new in v0.8.0 — CrewAI/AutoGen debate semantics + LangSmith observability

v0.8.0 closes the two remaining honest gaps from the competitive audit — CrewAI/AutoGen's multi-agent role debate and LangSmith's observability surface — without borrowing any runtime from those projects.

**Multi-agent role debate.** `DebatePanel` runs structured multi-agent debate on top of any BYOK model: every participant takes a **position**, the critic **cross-examines**, non-critics **rebut**, a synthesizer (or the last participant) issues a **verdict**, and one **objection round** stabilizes — if every agent replies exactly `"I accept the verdict."` the panel converges; otherwise it re-debates, bounded by `maxRounds`. Three strategies ship: `debate` (AutoGen-style critique loop), `round_robin`, and `moderated` (a moderator agent frames each round). Every turn streams as a typed `debate` event on the agent's event bus, and the verdict is deterministic to read out. A `Crew` class adds CrewAI-style task crews: agents declare `role`/`goal`/`backstory`, tasks declare expected outputs, and processes run `sequential`, `parallel` (reducer-merged), or `hierarchical` (manager agent assigns and synthesizes).

**Observability.** An `EventSink` interface ships four implementations — `ConsoleSink`, `JsonFileSink`, `WebhookSink`, and a `LangSmithExporter` — connected with `pipe(agent, sink)` (multiple sinks compose). The exporter converts omni's typed event stream into LangSmith run records with correct parent-child trees (`parent_run_id`, `dotted_order`): session chain → llm spans → tool calls, delegates, and graph steps, with content-delta accumulation, usage merging, start/end times, and `x-api-key` batched ingest with an in-flight dedupe drain and periodic flushing. Because omni already emits a fully typed event stream, any other backend (Langfuse, OTEL, Phoenix, a custom webhook) is a `EventSink` subclass away — the host pipes events anywhere omni emits them.

The test suite grew from 163 to **180 passing tests**.

## What's new in v0.7.0 — LangGraph source audit: fan-in, dynamic control flow, channel varieties, node retry

v0.7.0 closes the remaining gaps found by a source-level audit of the actual LangGraph repository (`langchain-ai/langgraph`), documented in `docs/LANGGRAPH-GAP-AUDIT.md`. The `StateGraph` topology model now matches LangGraph's `Graph.add_edge` fully: `addEdge(["a", "b"], "join")` declares **waiting/fan-in edges** — the target runs only after *all* predecessors complete (LangGraph `"all_of"` waiting edges), and `addSequence([a, b, c])` chains nodes in one call. Nodes can return a **`Command`** (LangGraph `Command`): `update` flows through reducers, `goto` overrides the edge-derived next node(s), `finish` shortcuts to `END` — and `Send` fan-out executes a target node once per packet with each packet's private input merged through the channel reducers, so dynamic parallel branches converge cleanly. Two new channel varieties round out the LangGraph channel set: `topicReducer` (LangGraph `Topic(accumulate=True)`) — order-preserving append-only with deduplication — and `ephemeralReducer` (LangGraph `EphemeralValue`), whose values live in the in-memory run but never checkpoint. Compile now accepts a **`retryPolicy`** (LangGraph per-node `RetryPolicy`): transient node failures retry with exponential backoff and jitter, filterable with `retryOn`, and interrupt pauses are never retried. Finally, `updateState` accepts `{ asNode }` to attribute manual edits in checkpoint writes (LangGraph `update_state` node attribution) — plain edits are tagged `__update_state__`. The test suite grew from 144 to 163 passing tests.

## What's new in v0.6.0 — LangGraph-grade graph orchestration

v0.6.0 adds a complete **`StateGraph` orchestration layer** — the missing piece from LangGraph, implemented with matching semantics and quality. Any app can now describe a governed workflow as a typed state machine and run it with checkpointing, human-in-the-loop pauses, and time travel, while still using the OmniAgent loop as a node inside the graph. The topology is declared with `addEdge` and `addConditionalEdges` over `START`/`END` virtual nodes, including LangGraph's `mapping` option for state-derived branch translation. State channels take optional **reducers** — `appendReducer` accumulates lists (LangGraph `operator.add`), `lastValueReducer` overwrites, and `addReducer` sums numerics — so every node's writes flow through deterministic accumulation. A node that calls `await interrupt("Approve?")` pauses the entire run; the host sees a typed `interrupt` event, may call `updateState` to inspect or amend state, then `resume(threadId, answer)` continues with the answer surfaced to downstream nodes via `ctx.resumeValue` — and checkpoints around the pause, so durable HITL survives process restarts through any `Checkpointer` implementation (`InMemoryCheckpointer` ships; LangGraph's `InMemorySaver` contract is matched with `put`/`get`/`list`). `getState`/`getStateHistory`/`updateState` give LangGraph's `get_state`/`get_state_history`/`update_state` verbatim, and passing a prior `checkpointId` to `run()` replays from that snapshot (time travel). A `maxSteps` guardrail (default 100) force-terminates cycles, `AbortSignal` support cancels runs between steps, and every node step emits a typed `graphStep` event on the same typed stream as all other agent events. The `llmNode(agent, session, prompt, extract?)` helper backs any graph node with an OmniAgent conversation loop. The test suite grew from 119 to 144 passing tests.

```ts
import { StateGraph, START, END, appendReducer, interrupt, llmNode } from "@omni/agent";

type S = { messages: string[]; output: string };
const g = new StateGraph<S>({ channels: { messages: appendReducer } });

g.addNode("chat", llmNode(agent, "session", "Answer using the state."));
g.addNode("decide", async (s) => {
  const ok = await interrupt<string>("Use this answer?"); // pauses the run
  return { output: ok ?? "no" };
});
g.addEdge(START, "chat");
g.addConditionalEdges("chat", (s) => (s.messages.length > 3 ? "decide" : "chat"));
g.addEdge("decide", END);

const graph = g.compile({ maxSteps: 50 });
const paused = await graph.run({ messages: [] }, { threadId: "t1" });
const done = await graph.resume({ threadId: "t1" }, "yes");
```

## What's new in v0.5.0 — hermes `/loop`, `/steer`, `/undo` as SDK methods

v0.5.0 answers hermes's newest slash commands directly, as first-class typed API rather than CLI conventions. `agent.startRecurring(prompt, { intervalMs })` re-runs the prompt in the same thread on every cycle — the exact `/loop 5m <prompt>` behavior — and `startRecurring(prompt, { selfPace: true })` implements hermes's interval-less variant: the runner checks often at first, then backs off geometrically (1.5×) while the agent's replies stay unchanged, snapping back to the base cadence the moment output changes. Every cycle emits a typed `recurring` event (cycle number, reply, backoff state, next interval) on the same stream as every other agent event, so any host — CLI, web UI, messaging channel — renders loop status identically. Two companion session commands complete the set: `agent.undo(sessionId)` removes the last user/assistant exchange from a persisted thread (hermes `/undo`), and `agent.steer(sessionId, note)` injects a steering note that arrives as the next user message without interrupting a running turn (hermes `/steer`). The test suite grew from 106 to 119 passing tests.

## What's new in v0.4.0 — the third gap-closing round

The final audit round closed the last substantive capability gaps from the three references. The permission service now carries a **dangerous-pattern escalation guard** (hermes `DANGEROUS_PATTERNS`): commands that match destructive heuristics — `rm -rf` on roots, `mkfs`/`fdisk`, unqualified `DELETE FROM` / `DROP TABLE`, service manipulation, writes under `/etc`, piping into `sh`/`bash` — are automatically escalated from `auto` to `ask` even when the shell tool is on auto-approve, with the escalation reason included in the `elicitation` event and a `dangerousPatternEscalation: false` escape hatch. On top of grants, the **Codex-style approval policy** now supports per-tool `denyPatterns`/`allowPatterns` regexes and per-tool levels (`permission.tools = { shell: { level: "deny", denyPatterns: ["mkfs"], allowPatterns: ["^ls"] } }`), updatable at runtime via `agent.setApprovalPolicy(...)` — strictly richer than any single reference. **Tool availability checks** (hermes `check_fn`) let tools declare runtime preconditions (binary installed, env var set, API reachable); unavailable tools are silently removed from the model's schema each turn so the model never hallucinates a tool that can't run. The agent now has **cross-session recall**: `session_search` searches every past thread's persisted messages and exposes the top hits to the model as a tool. Finally, openCode's **plan mode** is available (`mode: "plan"`): before any action tools become visible, the model must propose a plan through a plan-only schema; the proposal is emitted as a typed `plan` event, execution pauses until the host approves or rejects via elicitation, a rejection prompts the model to revise, and only after approval does the full toolset appear with an execute hint injected into the conversation.

## What's new in v0.3.0 — the second gap-closing round

The v0.2.0 audit was run again, this time across the *agent-side* capabilities the references add on top of the loop: hermes-agent's state-on-the-agent machinery, Codex's surgical patching and repository conventions, and openCode's workspace configuration. Every gap is closed. The agent now keeps a persistent, compaction-proof **todo list** (`TodoStore` with file persistence, 256-item and 4,000-character caps, automatic re-injection after every context compaction); snapshots files into **checkpoints** before any mutating tool and exposes a `checkpoint` list/rollback tool; edits files surgically with a Codex-style **`apply_patch`** tool (`<<<SEARCH / === / REPLACE>>>` hunks with context validation, plus CREATE/APPEND/DELETE operations); fetches web pages through a dedicated **`web_fetch`** tool with a byte cap and save-to-file; exposes a **`verify_task`** tool wired to a host-supplied verification callback; discovers **repository instructions** automatically (`AGENTS.md`, `codex.md`, `CLAUDE.md`, `.cursorrules`, `.github/copilot-instructions.md`, `.cursor/rules/*.md`, …); supports a **plugin system** (`pluginsDirs` → modules with `activate(agent, toolset)`); accepts a custom **shell binary and args** (`shellConfig`); emits a typed **`usage`** event with token counts after every LLM call; and enforces per-subagent **`maxIterations`** budgets. The test suite grew from 56 to 91 passing tests.

## What the agent can do out of the box

The default **"universal"** toolset makes the agent genuinely useful for anything — not just coding. It can track plans with a checklist (`todo`), ask you clarifying questions mid-turn (`clarify`, human-in-the-loop), search the web for research (`web_search`), do safe arithmetic (`calculate`), read and write text files (`read_file`, `write_file`), and remember facts across sessions (`memory`). Coding capabilities (`shell`, `execute_code`) live in the opt-in **"code"** toolset, so a generic assistant never gets shell access unless you explicitly grant it.

```ts
const agent = await OmniAgent.create({
  model: "openai:gpt-5",
  apiKey,
  toolsets: ["universal", "code"],          // opt-in powerful tools
  permission: {
    default: "ask",                          // codex-style approval policy
    grants: { calculate: "auto", todo: "auto", web_search: "auto" },
  },
});
```

## Toolsets: compose capability like LEGO

Toolsets are named bundles of tools that compose — the core idea from OpenHermes, made type-safe:

```ts
import { toolset, tool, resolveToolsets } from "@omni/agent";

toolset(agent, "research", ["web_search", "todo", "calculate"]);
toolset(agent, "files", ["read_file", "write_file"]);
toolset(agent, "all", ["research", "files"], { description: "Full research + files capability." });

// Build your own tools in seconds.
tool(agent, {
  name: "send_email",
  description: "Send an email to a recipient.",
  sensitivity: "unsafe",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string" },
      subject: { type: "string" },
      body: { type: "string" },
    },
    required: ["to", "subject", "body"],
  },
  execute: async (args, ctx) => {
    await myEmailService.send(args);
    return { content: `Email sent to ${args.to}.` };
  },
});
```

Every tool declares a `sensitivity` (`safe` | `unsafe` | `dangerous`), which the permission service can act on automatically.

## Permissions: the trust dial

Borrowed from Codex's approval modes and openCode's grant system, permission decides what the agent may do without asking:

```ts
// At creation:
permission: { default: "ask", grants: { todo: "auto", shell: "deny" } }

// At runtime:
agent.setPermission("web_search", "auto");   // auto | ask | deny
agent.autoApprove("calculate");
```

## Subagents: delegate like Hermes

Register specialist agents and the agent dispatches work with the built-in `delegate_task` tool. Children automatically inherit the parent's blocked tools (no delegation, no clarification, no memory writes by default), so subagents stay focused:

```ts
agent.registerSubagent({
  name: "researcher",
  instructions: "Research thoroughly. Verify every claim with web_search.",
  toolsets: ["research"],
});
agent.registerSubagent({
  name: "writer",
  instructions: "Draft, revise once, deliver final prose.",
  blockTools: ["shell"],
});
```

## Long-term memory, threads, and context budget

The agent keeps a small key/value memory (the OpenHermes MEMORY.md pattern) that persists to disk and is injected into prompts automatically. Conversations are stored as threads (the Codex pattern) and the context is auto-summarized past your token budget:

```ts
const agent = OmniAgent.create({
  model: "openai:gpt-5",
  apiKey,
  memory: { enabled: true, path: ".omni-memory.json" },
  maxContextTokens: 64_000,
});

// Continue a conversation:
const reply = await agent.chatInThread("trip-planning", "Also book a hotel near the station.");
console.log(await agent.listThreads());
```

## Mixture of agents: advisory review

For high-stakes answers, fan out to extra models for a second opinion before the final reply — OpenHermes MoA in one config line:

```ts
moa: { enabled: true, models: ["anthropic:claude-sonnet-4-5", "groq:llama-3.3-70b"] }
```

## A typed event stream

Subscribe to everything the agent does — the openCode event-model, exposed both on `OmniAgent` and via the standalone `AgentEvents` class:

```ts
agent.on("content", (e) => streamToUI(e.content));            // text deltas
agent.on("toolCallStart", (e) => showSpinner(e.toolCall.name));
agent.on("toolCallEnd", (e) => showResult(e.toolResult.content));
agent.on("elicitation", (e) => askUser(e.question));          // clarify questions
agent.on("finish", (e) => log(e.finishReason));               // stop | length | cancelled | error | guardrail_halt
```

And hook into the loop itself:

```ts
agent.hook("preCall", (ctx) => { ctx.setMessages(injectCustomContext(ctx.messages)); });
agent.hook("onResponse", (ctx) => ctx.setContent(censor(ctx.content)));
```

## MCP: plug in external tool servers

Mount any Model Context Protocol server as agent tools:

```ts
import { loadMcpTools } from "@omni/agent";

// From a command (Node only):
loadMcpTools(agent, { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/home"] });
// Or from a URL:
loadMcpTools(agent, { url: "https://mcp.example.com/sse" });
```

## Browser usage

The SDK ships a browser-only build (`@omni/agent/browser`) that strips out Node features (shell, file I/O, disk threads/memory) while keeping the full agent loop, tools, permissions, subagents, skills, and MCP-over-URL. Your key never leaves the tab — it goes straight from the user's browser to the model endpoint:

```html
<script type="module">
  import { OmniAgent } from "@omni/agent/browser";
  const agent = OmniAgent.create({ model: "openai:gpt-5", apiKey: apiKeyFromUserInput });
  agent.on("content", (e) => render(e.content));
  const reply = await agent.chat("Summarize today's news");
</script>
```

See `examples/browser/index.html` for a working single-file demo. In a browser you can inject a custom ID generator with `setUuid(() => nanoid())` if `globalThis.crypto` is unavailable.

## Full example: a chat assistant in 40 lines

```ts
import { OmniAgent } from "@omni/agent";
import { createInterface } from "node:readline";

const agent = OmniAgent.create({
  model: "openai:gpt-5",
  apiKey: process.env.OPENAI_API_KEY,
  toolsets: ["universal", "code"],
  permission: { default: "ask", grants: { calculate: "auto", todo: "auto" } },
});

agent.registerSubagent({ name: "researcher", instructions: "Verify claims with web_search." });
agent.on("elicitation", (e) => rl.question(`? ${e.question} → `, (a) => agent.answerElicitation(e.sessionId, a)));

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = () => rl.question("> ", async (q) => {
  console.log("🤖", await agent.chat(q, { sessionId: "main" }));
  ask();
});
ask();
```

See `examples/node-chat.ts` for the interactive demo (run with `pnpm run example`).

## How it works

The engine is an agent loop with a hard invariant: **the conversation always ends on an assistant message**, so the final text handed to your app is never a stray tool result. Each iteration sends the message history plus the enabled tool specs, dispatches tool calls through the permission gate (with hermes-style interception of `clarify` and `delegate_task`), appends results, and repeats until the model answers directly. On any provider failure it tries the next model in `fallbackModels`; past `maxContextTokens` it compresses the history via a summary call; and `signal.aborted` cleanly sets the finish reason to `cancelled`.

## API reference

| Surface | What it does |
| --- | --- |
| `OmniAgent.create(config)` | Build an agent. Config: `model`, `apiKey`, `baseUrl`, `instructions`, `toolsets`, `fallbackModels`, `maxIterations`, `permission`, `memory`, `maxContextTokens`, `moa`, `signal` |
| `agent.chat(message, { sessionId })` | Run one agentic turn; returns the final assistant text |
| `agent.chatInThread(id, message)` | Run a turn appended to a persisted thread |
| `agent.listThreads()` | List persisted conversation ids |
| `agent.registerTool(t)` / `agent.registerSubagent(def)` | Extend capability |
| `agent.setPermission(name, level)` / `agent.autoApprove(name)` | Runtime permission control |
| `agent.answerElicitation(sessionId, answer)` | Answer a `clarify` question |
| `agent.on(event, fn)` / `agent.hook(name, fn)` | Events and hooks (unsubscribable) |
| `tool(...)` / `toolset(agent, name, tools, opts)` | Define tools and toolsets |
| `resolveToolsets(names, registry)` | Resolve composed toolset names to tool names |
| `getProfile` / `listProviders` / `registerCustomProvider` | Provider registry |
| `loadMcpTools(agent, cfg)` | Mount MCP servers (Node-only for command-based servers) |
| `gatherAdvisory(...)` | Standalone MoA review |
| `compact(messages, client, model)` / `estimateTokens(messages)` | Context compaction utilities |

## Development

```bash
git clone <repo> && cd packages/omni-agent
pnpm install
pnpm run lint        # typecheck
pnpm run test        # 43 tests
pnpm run build       # ESM + CJS + .d.ts
pnpm run build:browser
pnpm run example     # interactive chat demo (set OMNI_API_KEY and OMNI_MODEL)
```

## Philosophy

The agent is universal on purpose. Codex proved that agentic loops, approval policies, and subagents are the right architecture; openCode proved that a multi-provider registry and typed events make that architecture portable; OpenHermes proved that toolsets, skills, delegation, and advisory review make an agent genuinely general. **@omni/agent** is all three, in a package small enough to drop into any product — with the user's own key, pointing at the model of their choice.

## License

MIT
