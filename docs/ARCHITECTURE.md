# Universal Agent SDK — Architecture

> Codename: **omni-agent** (package name `@omni/agent`).
> A universal, embeddable agentic SDK that fuses the best patterns of **OpenAI Codex CLI** (agentic tool loop, approval policy, subagents), **openCode** (multi-provider registry, streaming events, permission gating), and **OpenHermes / hermes-agent** (toolsets, declarative provider profiles, subagent delegation, skills, verification gate).

## Guiding Principles

1. **Bring Your Own Key (BYOK)** — the SDK never ships credentials. Every provider profile takes an `apiKey` and `baseUrl`; users plug in OpenAI, Anthropic-compatible, OpenRouter, LM Studio, Ollama, vLLM, Groq, or any OpenAI-compatible endpoint.
2. **Universal, not coding-only** — the default agent is a general assistant (web research, planning, file/text work, delegation, memory). Coding tools are one optional toolset among many.
3. **Embeddable plugin** — the SDK exposes an event emitter and a hook system so any host app (web app, desktop, bot, CLI) can drive and observe the agent without forking it.
4. **Standard protocols** — function-calling tool schemas (OpenAI standard), OpenAI-compatible chat completions + streaming, MCP for external tool servers.

## Layered Architecture

```
┌──────────────────────────────────────────────────────────┐
│  Host Application (your app)                             │
│   OmniAgent.create(config) → agent.chat("…")             │
│   agent.on("content", …) .on("toolCall", …) .on("finish")│
├──────────────────────────────────────────────────────────┤
│  Agent Layer                                             │
│   AgentLoop: chat → tool calls → permission → exec → …   │
│   Threads: persistent conversations, summarization       │
│   Subagents: delegate() spawns child agents (Codex)      │
│   MoA: advisory fan-out before aggregation (Hermes)      │
├──────────────────────────────────────────────────────────┤
│  Policy Layer                                            │
│   PermissionService: ask / grant / deny / auto           │
│   Guardrails: per-tool safety rules, verification gate   │
│   Elicitation: human-in-the-loop pause/resume            │
├──────────────────────────────────────────────────────────┤
│  Tooling Layer                                           │
│   Toolsets: named composable bundles ("universal",       │
│     "research", "files", "browser", "code", "memory")    │
│   Tools: {name, description, parameters(JSON Schema),    │
│     execute()} — OpenAI function spec                    │
│   MCP bridge: stdio/SSE MCP servers as tools             │
│   Skills: markdown context packs loaded on triggers      │
├──────────────────────────────────────────────────────────┤
│  Provider Layer (BYOK)                                   │
│   ProviderRegistry: declarative profiles (openCode +     │
│     Hermes) — baseUrl, auth, model catalog, quirks      │
│   Fallback chain: model fallback on capacity errors      │
│   Streaming: SSE/NDJSON deltas → typed AgentEvents       │
└──────────────────────────────────────────────────────────┘
```

## Core Concepts

| Concept | Origin | What it is |
|---|---|---|
| `AgentLoop` | Codex + openCode | `while (hasToolCalls) { stream → execute → append }` loop with cancellation, retries, compaction |
| `Toolset` | Hermes | Named bundle of tools; toolsets compose from other toolsets and can be enabled per-session |
| `ToolSpec` | Codex | `{name, description, parameters: JSON Schema}` → OpenAI function definition |
| `Permission` | openCode | Per-tool approval policy (`"ask" | "auto" | "deny"`), persistent grants per session |
| `Elicitation` | Codex | Pause-resume gate: agent halts until the host app (user) answers |
| `Subagent` | Codex + Hermes | Child agent with own instructions/tools; blocked-tool inheritance (no recursive delegation) |
| `Skill` | Hermes | Markdown pack loaded into context when triggers match |
| `ProviderProfile` | Hermes | Declarative profile: name, baseUrl, authType, modelCatalog, quirks, aliases |
| `Thread` | Codex | Persisted conversation with auto-summarization past a token budget |
| `MoA` | Hermes | Optional advisory fan-out: reference models review before final answer |
| `Guardrail` | Codex + Hermes | Per-tool safety rules that can halt the turn with a controlled response |
| `EventEmitter` | openCode | Typed events: `content`, `thinking`, `toolCallStart`, `toolCallEnd`, `error`, `finish` |

## Public API (TypeScript)

```ts
import { OmniAgent, tool, toolset, subagent, memory } from "@omni/agent";

const agent = OmniAgent.create({
  model: "openai:gpt-5",                       // provider:model
  apiKey: process.env.OPENAI_API_KEY,          // BYOK
  baseUrl: "https://api.openai.com/v1",        // any OpenAI-compatible endpoint
  toolsets: ["universal"],                     // default bundles
  permission: { default: "ask" },              // ask | auto | deny
  memory: { enabled: true },
  maxIterations: 50,
});

agent.on("content", (delta) => streamToUI(delta));
agent.on("toolCall", (call) => console.log(call.name, call.args));

const reply = await agent.chat("Plan a trip to Tokyo");

// Custom tools & toolsets
agent.registerTool(tool({
  name: "get_weather",
  description: "…",
  parameters: { type: "object", properties: { city: { type: "string" } } },
  execute: async ({ city }) => ({ content: await fetchWeather(city) }),
}));

agent.registerToolset(toolset("finance", ["get_weather", "fetch_quote"], { compose: ["research"] }));

// Subagents
agent.registerSubagent(subagent({
  name: "researcher",
  instructions: "You research thoroughly…",
  toolsets: ["research"],
}));
// model can call delegate_task → spawns child agent, parent sees summary

// Threads
const thread = agent.thread("trip-planning");
await thread.chat("Add a day in Kyoto");

// Plugin hooks (host app integration)
agent.hook("preCall", (ctx) => { /* observe/modify messages */ });
agent.hook("postTool", (ctx) => { /* observe tool results */ });
```

## File Layout

```
packages/omni-agent/
├── src/
│   ├── index.ts            # public exports
│   ├── agent.ts            # OmniAgent class + chat()
│   ├── loop.ts             # AgentLoop (stream → dispatch → continue)
│   ├── events.ts           # typed EventEmitter + AgentEvent types
│   ├── thread.ts           # persistent threads + summarization
│   ├── tools/
│   │   ├── tool.ts         # tool() factory, ToolSpec
│   │   ├── toolset.ts      # toolset() + resolveToolset() composition
│   │   ├── builtin/        # web_search, read, write, todo, clarify, memory, shell(opt), browser(opt), code(opt)
│   │   ├── mcp.ts          # MCP stdio/SSE bridge
│   │   └── registry.ts     # tool discovery for the model schema
│   ├── permission.ts       # PermissionService (ask/grant/deny/auto, persistent)
│   ├── elicitation.ts      # human-in-the-loop pause/resume
│   ├── guardrails.ts       # per-tool safety + halt
│   ├── subagent.ts         # delegate_task: child agents + blocked-tool inheritance
│   ├── moa.ts              # advisory fan-out
│   ├── skills/
│   │   ├── skill.ts        # Skill pack loader
│   │   └── packs/          # universal default skills (research, writing, planning…)
│   ├── providers/
│   │   ├── registry.ts     # ProviderProfile registry
│   │   ├── profiles.ts     # openai, anthropic, openrouter, ollama, groq, openai-compatible
│   │   ├── client.ts       # chat completions + streaming + model fallback
│   │   └── usage.ts        # token tracking
│   ├── memory/             # MEMORY.md-style long-term memory
│   ├── compaction.ts       # token-budget summarization
│   ├── hooks.ts            # plugin hook system (preCall, postTool, onResponse, onTurn)
│   └── config.ts           # typed config schema
├── examples/               # node, express, browser, cli examples
├── tests/
├── package.json
└── README.md
```

## Implementation Priorities

1. Provider registry + streaming client + fallback (the BYOK foundation)
2. Agent loop with typed events
3. Tools + toolsets (universal default bundle)
4. Permission service + elicitation
5. Threads with summarization
6. Subagent delegation
7. Memory + skills
8. MCP bridge + MoA (later, behind flags)
9. Tests + examples + docs
