# @omni/agent vs. the Agent SDK Landscape (v0.5.0)

A candid positioning document for a company or individual deciding whether to build an agent with omni or with one of the established agent SDKs. Sources: each project's public documentation, npm/GitHub pages, and independent production-readiness comparisons of the 2026 agent-framework landscape [1][2][3].

## 1. The competitive field

The market splits into three classes. **Official model-provider SDKs** (OpenAI Codex SDK, OpenAI Agents SDK, Anthropic Claude Agent SDK) ship the deepest integration with their own models but carry that model as a dependency of your architecture. **Orchestration platforms** (LangChain/LangGraph, CrewAI, Microsoft AutoGen) model agents as graphs, roles, or conversations and sell an ecosystem of pre-built integrations. **Framework libraries** (Vercel AI SDK, Mastra, and omni) aim to be embeddable general-purpose SDKs.

| SDK | Class | Primary model access | Language | Runtime | Rough maturity signal |
| --- | --- | --- | --- | --- | --- |
| **@omni/agent** | Framework library | 9+ providers, BYOK, any OpenAI-compatible | TypeScript | Node **and browser** | 5 release rounds vs. three references |
| [@openai/codex](https://github.com/openai/codex) SDK | CLI-wrapper SDK | OpenAI ChatGPT only | TypeScript | Node, CLI installed | Large user base, but a process wrapper, not a library |
| [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) | Official SDK | OpenAI only | Python/JS | Model runtime | Fast adoption, less battle-tested at scale |
| [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) | Official SDK | Anthropic only | Python | Model runtime | Documented open gaps in state persistence and permission scoping |
| [LangGraph](https://langchain-ai.github.io/langgraph/) | Orchestration graph | Any (via LangChain) | Python/TS | Any | 130k+ stars, most production deployments |
| [CrewAI](https://www.crewai.com/) | Multi-agent roles | Any (via LangChain) | Python | Any | 49k+ stars, demo-friendly |
| [AutoGen 2.0](https://microsoft.github.io/autogen/) | Conversation loops | Any (Azure pull) | Python | Any | Microsoft-maintained |
| [Vercel AI SDK](https://sdk.vercel.ai/) | Framework library | Any | TypeScript | Any | Frontend-first tooling |
| [Mastra](https://mastra.ai/) | Framework library | Any | TypeScript | Any | Thin tool loop |

## 2. Head-to-head mechanics

### vs. the official provider SDKs

The Codex SDK is the most common point of confusion: it is a **TypeScript wrapper around the Codex CLI** that exchanges JSONL over stdin/stdout [4]. That architecture means your app's agent carries a CLI installation, a subprocess, and OpenAI-only models; omni is a plain import with no subprocess, no CLI dependency, and nine-plus providers behind the same `provider:model` string. The Claude Agent SDK is a stronger comparison — a genuine Python agent harness with tool loop, subagents, MCP, permissions, and compaction — but its public issue tracker documents the gaps omni already closes: no state persistence across compaction, no per-agent permission scoping, no compaction lifecycle hook, and a bundled CLI binary in the 270–340 MiB range [5][6]. The OpenAI Agents SDK contributes Guardrails and handoffs but is single-provider and has the simplest retry handling of the three.

### vs. the orchestration platforms

LangGraph is the strongest system in the landscape for **explicit workflow control** — nodes, edges, conditional routing, and pause/resume human-in-the-loop on a persisted state graph. If your agent is really a deterministic workflow with AI steps, LangGraph is the right tool and omni does not pretend otherwise. But that power costs boilerplate: every agent step is a node, every branch an edge, and simple request/reply agents are verbose. omni's single-loop design — with subagents, plan mode, and typed events — reaches the same outcomes for interactive agents in a fraction of the code. CrewAI and AutoGen address a different shape entirely (multi-agent role assignment and multi-agent conversation/debate); omni covers that shape through `delegate_task`, subagents with per-agent tool filtering and `maxIterations` budgets, and advisory MOA — lighter weight, no conversation-debate semantics.

### vs. other framework libraries

Vercel AI SDK and Mastra are the closest architectural cousins — TypeScript, provider-agnostic, embeddable. Both are meaningfully thinner on agent mechanics: neither ships a permission service (auto/ask/deny grants, dangerous-pattern escalation, approval policies), a fallback-chain retry stack, context-window recovery, TodoStore/checkpoint/apply_patch agent-side state, or a browser build of comparable completeness. Mastra's memory and workflows are the closest it comes, and it stops short of a full agentic loop with safety semantics.

## 3. What omni wins on

The fusion story is the differentiator. No single reference combines agent-side task state, file checkpointing with rollback, multi-ecosystem instruction discovery, approval policies, plan mode, and a multi-provider BYOK client — omni does, and it layers that onto a resilience stack stricter than any of the three sources (openCode's retry classification, hermes's adaptive tiers, Codex's context recovery, fused). Where the landscape leaders each have one axis of strength — LangGraph's graph control, the provider SDKs' model depth, CrewAI's role semantics — omni's strength is the **completeness of the agent loop itself**: one typed library that any app can import, on any provider, with safety and state mechanisms no competitor ships end-to-end.

## 4. What omni honestly does not win on

A company should pick with eyes open. LangGraph retains the decisive edge in explicit workflow orchestration and has the deepest integration ecosystem (hundreds of connectors through LangChain) plus LangSmith observability, which omni delegates to the host — omni emits rich typed events for any telemetry stack to consume, but ships no dashboard. The official SDKs own their models' newest features by months; omni follows provider APIs at the OpenAI-compatible abstraction level, which covers Chat Completions and Responses surfaces but not provider-exclusive protocols. CrewAI and AutoGen still express multi-agent debate patterns more natively. And no single commit buys production battle-hours: omni has 119 tests, formalized resilience, and a design audited against three mature projects, but it lacks the multi-year incident history of LangChain-era software.

## 5. Verdict

For a company building **an agent into its product** — dashboard assistant, support copilot, ops monitor, research sidecar — the realistic shortlist is omni, LangGraph, and Mastra. Choose LangGraph when the agent is a governed workflow; Mastra when you need its opinionated memory/workflow DX; choose omni when you want the complete agentic loop (safety, state, resilience, multi-provider BYOK, plugins, plan mode) as one small, typed, dependency-light import that runs in Node **and** in the browser. For **coding agents** the choice is the provider SDKs (Codex CLI SDK, Claude Agent SDK) or omni with the code toolset — omni's is the only multi-model option among them.

| Decision factor | omni | LangGraph | Provider SDKs | CrewAI/AutoGen |
| --- | --- | --- | --- | --- |
| Embeddable library (no CLI/subprocess) | yes | yes | Codex: no (CLI) | python deps |
| Multi-provider BYOK | 9+ providers | via LangChain | no | via LangChain |
| Browser runtime | yes | partial | no | no |
| Permissions/safety (grants, dangerous-command escalation, approval policies) | full | none built-in | partial/undocumented gaps | none |
| Agent-side state (todo/checkpoints/undo/steer/loops) | full | graph state only | compaction gaps documented | none |
| Explicit workflow graphs | loops + subagents + plan mode | yes (best-in-class) | no | conversation graphs |
| Observability platform | host-provided (typed events) | LangSmith | host-provided | host-provided |
| Ecosystem breadth | plugins, skills, MCP | largest (LangChain) | model-specific | roles/tasks |

[1]: https://pub.towardsai.net/top-ai-agent-frameworks-in-2026-a-production-ready-comparison-7ba5e39ad56d "Top AI Agent Frameworks in 2026 — Towards AI"
[2]: https://augmentcode.com/claude-agent-sdk-review "Claude Agent SDK review — Augment"
[3]: https://github.com/NousResearch/hermes-agent "NousResearch/hermes-agent"
[4]: https://github.com/openai/codex/tree/main/sdk/typescript "OpenAI Codex TypeScript SDK"
[5]: https://github.com/anthropics/claude-agent-sdk/issues/25999 "Claude Agent SDK — state persistence across compaction"
[6]: https://github.com/anthropics/claude-agent-sdk/issues/54898 "Claude Agent SDK — per-agent permission scoping"
