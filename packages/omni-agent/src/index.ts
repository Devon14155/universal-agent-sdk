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
