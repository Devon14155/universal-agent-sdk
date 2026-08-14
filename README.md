# Universal Agent SDK

A monorepo containing **@omni/agent** — a universal, bring-your-own-key agentic SDK fusing the best engineering from [OpenAI Codex CLI](https://github.com/openai/codex), [openCode](https://github.com/opencode-ai/opencode), and the [OpenHermes agent](https://github.com/NousResearch/hermes-agent).

The SDK turns any OpenAI-compatible model into a fully agentic assistant that your users can embed in any app, with their own API key and the model of their choice. It is universal (general-purpose, not coding-only), permission-gated, and ships both a Node build and a browser-only build.

| Package | Path | Purpose |
| --- | --- | --- |
| `@omni/agent` | `packages/omni-agent/` | The SDK itself — see its [README](packages/omni-agent/README.md) for the full documentation |

## Design lineage

| Reference project | What was adopted |
| --- | --- |
| OpenAI Codex CLI | Agentic tool-calling loop, approval-policy model, subagents with inherited blocked tools, persistent threads |
| openCode | Multi-provider registry, typed event streams, permission grants, pre/post-call hooks |
| OpenHermes agent | Composable toolsets, provider profiles with quirks, `delegate_task` dispatch, skills, long-term memory, mixture-of-agents |

## Getting started

```bash
pnpm install
pnpm run build
pnpm run test        # full suite
pnpm run example     # interactive chat demo (set OMNI_API_KEY, optionally OMNI_MODEL)
```

## Quick embed

```ts
import { OmniAgent } from "@omni/agent";

const agent = OmniAgent.create({
  model: "openai:gpt-5",                      // any provider:model
  apiKey: process.env.OPENAI_API_KEY,         // BYOK — yours
  toolsets: ["universal"],
  permission: { default: "ask" },
});

agent.on("content", (e) => console.log(e.content));
const reply = await agent.chat("Plan a weekend trip to Kyoto under $800.");
```

## License

MIT
