/**
 * @omni/agent — a universal, bring-your-own-key agentic SDK.
 *
 * Fuses the best of:
 *  - OpenAI Codex CLI  → agentic tool loop, approval policy, subagents, threads
 *  - openCode          → multi-provider registry, typed event streams, permissions
 *  - OpenHermes        → toolsets, declarative provider profiles, delegation, skills
 */

export { OmniAgent } from "./agent.js";
export type { OmniAgentConfig } from "./types.js";
export { AgentEvents } from "./events.js";
export type { AgentEvent, AgentEventType } from "./types.js";
export { tool, toolset, resolveToolsets, describeToolsets, getToolset } from "./tools/tool.js";
export { ToolRegistry } from "./tools/registry.js";
export type { Tool, ToolSpec, ToolContext, ToolExecution, JsonSchemaObject, JsonSchema } from "./types.js";
export { PermissionService } from "./permission.js";
export type { ApprovalLevel, PermissionDecision, PermissionRequest } from "./types.js";
export { HookRegistry } from "./hooks.js";
export { MemoryStore } from "./memory/memory.js";
export { SkillManager } from "./skills/skill.js";
export type { SkillPack } from "./types.js";
export { SubagentRegistry, subagent, buildSubagentPrompt, buildSubagentConfig } from "./subagent.js";
export type { SubagentDef } from "./subagent.js";
export { gatherAdvisory } from "./moa.js";
export { compact, estimateTokens } from "./compaction.js";
export { ThreadStore } from "./thread.js";
export { getProfile, listProviders, parseModelRef, registerCustomProvider } from "./providers/registry.js";
export { loadMcpTools } from "./tools/mcp.js";
export type { McpServerConfig } from "./tools/mcp.js";
export { ProviderClientImpl, safeParse } from "./providers/client.js";
export type { ProviderProfile, ProviderClient, CompletionChoice, CompletionRequest, ChatMessage, ToolCall, ToolResult } from "./types.js";

// ── v0.3.0: hermes TodoStore/checkpoints/verification, Codex apply_patch,
//    openCode web_fetch/instructions/plugins
export { TodoStore, capTodoText, formatTodoInjection } from "./todo.js";
export type { TodoItem, TodoEntry, VerifierFn } from "./types.js";
export { CheckpointStore } from "./checkpoint.js";
export type { Checkpoint } from "./checkpoint.js";
export { discoverInstructions, DEFAULT_INSTRUCTION_FILES } from "./instructions.js";
export { loadAgentFromConfig, resolveApiKey } from "./config-loader.js";
export type { AgentConfigFile } from "./config-loader.js";
export { loadPlugins } from "./plugins.js";
export type { PluginModule, PluginMeta } from "./plugins.js";
export { applyPatchTool, webFetchTool, makeVerifyTaskTool, makeCheckpointTool } from "./tools/registry.js";
export { parsePatch } from "./tools/extended.js";

// ── v0.5.0: hermes /loop + /steer + /undo as first-class SDK methods
export { RecurringRunner, replySimilarity } from "./timer.js";
export type { RecurringOptions, RecurringRun, RecurringEvent } from "./types.js";

// ── v0.6.0: LangGraph-grade StateGraph orchestration (channels/reducers,
//    conditional edges, interrupt/HITL, checkpointing, time travel, llm nodes)
export {
  StateGraph,
  CompiledGraph,
  START,
  END,
  appendReducer,
  lastValueReducer,
  addReducer,
  interrupt,
  isInterrupt,
  applyWrites,
  llmNode,
  InMemoryCheckpointer,
} from "./graph.js";
export type { InterruptError } from "./graph.js";
export type {
  Reducer,
  Channels,
  GraphCheckpoint,
  Checkpointer,
  RunConfig,
  GraphRunResult,
  NodeFn,
} from "./graph.js";

// ── v0.7.0: LangGraph source audit — waiting/fan-in edges, Command/Send
//    dynamic control flow, Topic/Ephemeral channels, node retry policy,
//    updateState attribution
export { topicReducer, ephemeralReducer, command, send, isCommand } from "./graph.js";
export type { Command, Send, RetryPolicy } from "./graph.js";

// ── v0.8.0: CrewAI/AutoGen multi-agent role debate + LangSmith observability
export { DebatePanel, Crew, agentSystemPrompt } from "./debate.js";
export type {
  DebateAgent,
  DebateResult,
  DebateTurn,
  DebateOptions,
  DebateEvent,
  DebateStrategy,
  CrewTask,
  CrewAgent,
  CrewProcess,
  CrewRunResult,
} from "./debate.js";
export { pipe, ConsoleSink, JsonFileSink, WebhookSink, LangSmithExporter } from "./observe.js";
export type { EventSink, LangSmithExporterOptions, WebhookSinkOptions } from "./observe.js";
