# @omni/agent — Usage Guide

**Repository:** [https://github.com/Devon14155/universal-agent-sdk](https://github.com/Devon14155/universal-agent-sdk)

This guide explains how to install, configure, and extend **@omni/agent**, the universal bring-your-own-key (BYOK) agentic SDK published to your GitHub account. It combines the agentic tool-calling loop, approval policies, and subagent model of OpenAI's Codex CLI, the multi-provider registry, typed event streams, and permission grants of openCode, and the composable toolsets, delegation, skills, long-term memory, and mixture-of-agents patterns of the OpenHermes agent — into one small, embeddable TypeScript library.

## What it is

@omni/agent is a plugin-style SDK, not an application. It gives your users an agentic assistant inside their own apps: they supply their API key and pick their model, and the SDK handles the rest — planning with checklists, web research, file handling, arithmetic, asking clarifying questions, delegating to specialist subagents, persisting memory and conversation threads, compressing context, and reviewing answers with a panel of extra models. The assistant is deliberately universal: coding tools (`shell`, `execute_code`) are opt-in so a general assistant never gets dangerous access unless granted.

## Installation

The package is ready to publish to npm once you are satisfied with it:

```bash
cd packages/omni-agent
npm publish --access public
```

Until then, anyone can install it directly from GitHub:

```bash
npm install Devon14155/universal-agent-sdk#main
# pnpm: pnpm add github:Devon14155/universal-agent-sdk
```

It works in Node 18+ (CommonJS and ESM), Bun, Deno, and browsers (via the `@omni/agent/browser` entry).

## BYOK: the core idea

The SDK never stores or relays keys. Every agent instance is created with the user's own key, pointing at the model of their choice:

```ts
import { OmniAgent } from "@omni/agent";

const agent = await OmniAgent.create({
  model: "openai:gpt-5",           // "provider:model" reference
  apiKey: currentUserApiKey,       // your user's own key
});
```

Model references use the `provider:model` format. Built-in provider profiles cover OpenAI, Anthropic, OpenRouter, Groq, xAI, Fireworks, Ollama, and LM Studio, and any other OpenAI-compatible endpoint can be registered in one call:

```ts
import { registerCustomProvider } from "@omni/agent";

registerCustomProvider({
  name: "my-vendor",
  baseUrl: "https://api.myvendor.ai/v1",
  authType: "api_key",              // "api_key" | "none" | "custom_header"
  apiMode: "chat_completions",      // "chat_completions" | "responses"
});

const agent = await OmniAgent.create({ model: "my-vendor:hermes-3.5", apiKey: key });
```

A built-in **fallback chain** retries the next model on capacity or 5xx errors, and the `moa` option fans out to extra models for advisory review before answering — both patterns lifted directly from the source projects.

## Capability model: toolsets

Tools are organized into named, composable bundles, the OpenHermes approach made type-safe. The default `universal` toolset (`todo`, `clarify`, `memory`, `read_file`, `write_file`, `web_search`, `calculate`, `delegate_task`) makes the agent useful for anything; `research` and `files` cover narrower scopes; `code` (`shell`, `execute_code`) is opt-in for when you trust the agent.

```ts
import { toolset, tool } from "@omni/agent";

// Enable built-in toolsets:
const agent = await OmniAgent.create({
  model: "openai:gpt-5", apiKey, toolsets: ["universal", "code"],
});

// Compose or create your own:
toolset(agent, "analytics", ["web_search", "calculate", "todo"]);
toolset(agent, "power", ["analytics", "code"]);

// Author a custom tool in seconds:
tool(agent, {
  name: "send_email",
  description: "Send an email to a recipient.",
  sensitivity: "unsafe",           // safe | unsafe | dangerous
  parameters: {
    type: "object",
    properties: {
      to: { type: "string" }, subject: { type: "string" }, body: { type: "string" },
    },
    required: ["to", "subject", "body"],
  },
  execute: async (args) => { await emailService.send(args); return { content: `Sent to ${args.to}.` }; },
});
```

## The trust dial: permissions

Adopted from Codex's `--approval-mode`, every tool call passes through the permission service before execution:

```ts
const agent = await OmniAgent.create({
  model: "openai:gpt-5", apiKey,
  permission: {
    default: "ask",                                    // auto | ask | deny
    grants: { calculate: "auto", todo: "auto", web_search: "auto" },
  },
});

// Runtime control:
agent.setPermission("read_file", "auto");
agent.autoApprove("calculate");
```

## Subagents and delegation

Register specialist agents; the agent dispatches work to them with its built-in `delegate_task` tool. Children inherit the parent's blocked tools by default (no delegation, clarification, or memory writes), keeping them focused:

```ts
agent.registerSubagent({
  name: "researcher",
  instructions: "Verify every claim with web_search before summarizing.",
  toolsets: ["research"],
});
agent.registerSubagent({ name: "writer", instructions: "Draft, revise once, deliver.", blockTools: ["shell"] });
```

## Human-in-the-loop

When the request is ambiguous, the agent fires `clarify`, which becomes an `elicitation` event your UI answers:

```ts
agent.on("elicitation", (e) => {
  showQuestion(e.question);                        // e.question, e.toolCall
  // ... later:
  agent.answerElicitation(e.sessionId, userAnswer);
});
```

## Persistence: threads and memory

Conversations are stored as threads (Codex pattern), and long-term memory (the OpenHermes MEMORY.md pattern) survives across sessions, injected into prompts automatically:

```ts
const agent = await OmniAgent.create({
  model: "openai:gpt-5", apiKey,
  memory: { enabled: true, path: ".omni-memory.json" },
});

const reply = await agent.chatInThread("trip", "Also book a hotel.");
console.log(await agent.listThreads());
```

Both are Node-only; the browser build omits them while keeping everything else.

## Observability: events and hooks

A fully typed event stream (the openCode pattern) lets your app render every phase of agent activity:

```ts
agent.on("content", (e) => streamText(e.content));              // streaming text deltas
agent.on("toolCallStart", (e) => console.log("▶", e.toolCall.name));
agent.on("toolCallEnd", (e) => console.log("✓", e.toolResult.content));
agent.on("elicitation", (e) => promptUser(e.question));
agent.on("compaction", () => console.log("context summarized"));
agent.on("finish", (e) => console.log(e.finishReason));         // stop | length | cancelled | error | guardrail_halt
```

And two hook points let you intercept the loop itself:

```ts
agent.hook("preCall", (ctx) => ctx.setMessages(injectRagContext(ctx.messages)));
agent.hook("onResponse", (ctx) => ctx.setContent(filterProfanity(ctx.content)));
```

## External tools: MCP

Mount any Model Context Protocol server as agent tools in one call:

```ts
import { loadMcpTools } from "@omni/agent";
loadMcpTools(agent, { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/home"] });
loadMcpTools(agent, { url: "https://mcp.example.com/sse" });
```

## Skills

Skill packs inject specialty instructions when the conversation matches their triggers (planning, research, writing):

```ts
import { SkillManager } from "@omni/agent";
const skills = new SkillManager();
skills.register({ name: "writing", triggers: ["essay", "draft", "blog"], instructions: "..." });
```

## Browser apps

The browser build (`@omni/agent/browser`) strips only the Node-specific features (shell, file I/O, disk threads/memory). Everything else — the full agent loop, universal tools, permissions, subagents, skills, events, MCP-over-URL — works in the browser, and the user's key goes straight from their tab to the model endpoint:

```html
<script type="module">
  import { OmniAgent } from "@omni/agent/browser";
  const agent = await OmniAgent.create({ model: "openai:gpt-5", apiKey: input.value });
  agent.on("content", (e) => render(e.content));
  const reply = await agent.chat("Summarize today's headlines");
</script>
```

A complete single-file demo lives in `examples/browser/index.html`. In environments without `globalThis.crypto`, inject an ID generator with `setUuid(() => nanoid())`.

## Development commands

| Command | Purpose |
| --- | --- |
| `pnpm install` | Install dependencies |
| `pnpm run lint` | Typecheck (strict) |
| `pnpm run test` | Run all 43 tests |
| `pnpm run build` | Build Node ESM + CJS + type declarations |
| `pnpm run build:browser` | Build the browser bundle |
| `pnpm run example` | Interactive chat demo (set `OMNI_API_KEY`, optionally `OMNI_MODEL`) |

## Repository layout

| Path | Contents |
| --- | --- |
| `packages/omni-agent/src/agent.ts` | The `OmniAgent` class — public API surface |
| `packages/omni-agent/src/loop.ts` | The agentic engine (tool loop, fallback, compaction, cancellation) |
| `packages/omni-agent/src/tools/` | Tool definitions, registry, builtins (universal + code), MCP bridge |
| `packages/omni-agent/src/providers/` | Provider registry (profiles, quirks) and the streaming client |
| `packages/omni-agent/src/permission.ts` | Approval policy (`auto`/`ask`/`deny` + grants) |
| `packages/omni-agent/src/subagent.ts` | Subagent registry with blocked-tool inheritance |
| `packages/omni-agent/src/skills/` | Skill packs and trigger matching |
| `packages/omni-agent/src/memory/`, `src/thread.ts` | Long-term memory and persistent threads |
| `packages/omni-agent/src/moa.ts`, `src/compaction.ts` | Mixture-of-agents advisory review; context summarization |
| `packages/omni-agent/src/env.ts` | Platform abstraction (keeps the browser build free of Node builtins) |
| `docs/ARCHITECTURE.md` | Full architecture and design-lineage document |

## Design lineage

| Source | Adopted patterns |
| --- | --- |
| [OpenAI Codex CLI](https://github.com/openai/codex) | Tool-calling loop with "always ends on assistant message" invariant; approval policy; subagents; threads; cancellation |
| [openCode](https://github.com/opencode-ai/opencode) | Provider registry; typed event streams; permission grants; `preCall`/`postTool` hooks |
| [OpenHermes agent](https://github.com/NousResearch/hermes-agent) | Composable toolsets; provider profiles with quirks; `delegate_task`; `clarify`; skills; MEMORY.md-style memory; MoA review |

## License

MIT
