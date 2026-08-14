import type { OmniAgentConfig, ToolSpec } from "./types.js";
import type { ToolRegistry } from "./tools/registry.js";

/**
 * Subagents — fusing codex's composable subagents (awaiter, explorer) with
 * hermes-agent's delegate_tool: a child agent with its own conversation,
 * inherited toolsets minus blocked tools, and a focused system prompt.
 *
 * Blocked-tool inheritance (hermes DELEGATE_BLOCKED_TOOLS): children can
 * never recurse delegation, ask the user, or write shared memory — keeping
 * delegation safe and the parent's context limited to summaries.
 */

const DEFAULT_BLOCKED_TOOLS = new Set(["delegate_task", "clarify", "memory"]);

export interface SubagentDef {
  name: string;
  description?: string;
  /** Instructions scoped to this subagent's specialty. */
  instructions: string;
  /** Toolset names the subagent gets; if omitted, inherits the parent's. */
  toolsets?: string[];
  /** Extra tools to block beyond the default set. */
  blockTools?: string[];
  /** Optional dedicated model, e.g. "openrouter:nousresearch/hermes-3.5:free". */
  model?: string;
  /** Max reasoning iterations for this subagent (caps budget vs the parent's). */
  maxIterations?: number;
}

export interface ResolvedSubagent {
  def: SubagentDef;
  /** Tool names available to the subagent after blocking. */
  allowedTools: Set<string>;
}

export class SubagentRegistry {
  private subagents = new Map<string, SubagentDef>();

  register(def: SubagentDef): void {
    this.subagents.set(def.name, def);
  }

  get(name: string): SubagentDef | undefined {
    return this.subagents.get(name);
  }

  all(): SubagentDef[] {
    return [...this.subagents.values()];
  }

  /** Resolve allowed tools for a subagent given the parent's available tool names. */
  resolve(name: string, parentToolNames: string[]): ResolvedSubagent | undefined {
    const def = this.subagents.get(name);
    if (!def) return undefined;
    const blocked = new Set([...DEFAULT_BLOCKED_TOOLS, ...(def.blockTools ?? [])]);
    const allowed = new Set(parentToolNames.filter((n) => !blocked.has(n)));
    return { def, allowedTools: allowed };
  }
}

export function subagent(def: SubagentDef): SubagentDef {
  return def;
}

/** Derive the subagent's system prompt from its instructions + parent context. */
export function buildSubagentPrompt(def: SubagentDef, goal: string, context?: string): string {
  const parts: string[] = [
    def.instructions,
    "",
    `## Your delegated goal`,
    goal,
    ...(context ? ["", "## Context from the parent agent", context] : []),
    "",
    "Work autonomously. When done, return a concise summary of what you accomplished and any findings the parent needs. Do not ask the user questions — resolve ambiguity using your best judgment and state your assumptions.",
  ];
  return parts.join("\n");
}

export function buildSubagentConfig(parent: OmniAgentConfig, sub: SubagentDef): OmniAgentConfig {
  return {
    ...parent,
    model: sub.model ?? parent.model,
    instructions: undefined, // subagent instructions replace the parent system prompt
    toolsets: sub.toolsets ?? parent.toolsets,
    moa: undefined, // no advisory fan-out inside subagents
    signal: parent.signal,
    ...(sub.maxIterations != null ? { maxIterations: sub.maxIterations } : {}),
  };
}

export interface ToolSpecSource {
  specs(): ToolSpec[];
}
