import type {
  JsonSchemaObject,
  Tool,
  ToolContext,
  ToolExecution,
  ToolSpec,
} from "../types.js";
import type { TodoStore } from "../todo.js";

/**
 * Tool factory + toolsets.
 *
 *  - ToolSpec shape follows Codex (`tools/src/tool_definition.ts`, OpenAI
 *    function schema).
 *  - Toolsets follow hermes-agent `toolsets.py`: named bundles that compose
 *    from other toolsets and individual tools, resolved by name.
 */

export function tool(opts: {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolExecution> | ToolExecution;
  defer?: boolean;
  exposeToSubagents?: boolean;
  sensitivity?: ToolSpec["sensitivity"];
  /** hermes check_fn: runtime availability predicate. */
  availability?: ToolSpec["availability"];
}): Tool {
  const spec: ToolSpec = {
    name: opts.name,
    description: opts.description,
    parameters: opts.parameters,
    defer: opts.defer,
    exposeToSubagents: opts.exposeToSubagents ?? true,
    sensitivity: opts.sensitivity ?? "safe",
    ...(opts.availability ? { availability: opts.availability } : {}),
  };
  const t: Tool = { spec, execute: async (args, ctx) => opts.execute(args, ctx) };
  return t;
}

/** Inject openCode ShellConfig (shell binary + args) into the shell tool. */
export function attachShellConfig(t: Tool, shellConfig: { path?: string; args?: string[] }): void {
  if (t.spec.name !== "shell") return;
  const base = t.execute.bind(t);
  t.execute = async (args, ctx) => base({ ...args, shell_config: shellConfig }, ctx);
}

/** Inject the TodoStore into the todo tool (called once during OmniAgent bootstrap). */
export function attachTodoStore(t: Tool, store: TodoStore): void {
  if (t.spec.name !== "todo") return;
  (t.spec as ToolSpec & { todoStore?: TodoStore }).todoStore = store;
  const base = t.execute.bind(t);
  t.execute = async (args, ctx) => {
    const s = (t.spec as ToolSpec & { todoStore?: TodoStore }).todoStore;
    if (s) s.replace(args.items as import("../types.js").TodoItem[]);
    return base(args, ctx);
  };
}

/* ─────────────────────────── Toolsets ─────────────────────────────────── */

export interface ToolsetDef {
  name: string;
  description: string;
  /** Individual tool names and/or nested toolset names. */
  members: string[];
  /** Nested toolsets this toolset composes from. */
  compose?: string[];
}

/**
 * Toolset storage, scoped per tool-registry identity.
 *
 * Each `ToolRegistry` has its own toolset view so multiple agents can coexist
 * in one process with different bundles (hermes-style per-instance toolsets).
 * Identity is keyed off the Map instance returned by `registry.all()` — the
 * same Map object is returned every call for one ToolRegistry.
 */
const TOOLSETS_BY_MAP = new WeakMap<Map<string, Tool>, Map<string, ToolsetDef>>();

function storeFor(map: Map<string, Tool>): Map<string, ToolsetDef> {
  let store = TOOLSETS_BY_MAP.get(map);
  if (!store) {
    store = new Map();
    TOOLSETS_BY_MAP.set(map, store);
  }
  return store;
}

/**
 * Register a toolset for a specific tool registry.
 *
 *   toolset(registry, "universal", ["web_search", "todo"]);
 */
export function toolset(registry: { all(): Map<string, Tool> }, name: string, members: string[], opts?: { description?: string; compose?: string[] }): string {
  const store = storeFor(registry.all());
  store.set(name, { name, description: opts?.description ?? `Toolset: ${name}`, members, compose: opts?.compose });
  return name;
}

export function getToolset(registry: { all(): Map<string, Tool> }, name: string): ToolsetDef | undefined {
  return storeFor(registry.all()).get(name);
}

/**
 * Resolve a list of toolset names into the flat set of tool names, honoring
 * composition (toolsets can contain other toolsets). `allTools` must be the
 * Map returned by the registry whose toolsets were registered (OmniAgent
 * wires this automatically).
 */
export function resolveToolsets(names: string[], allTools: Map<string, Tool>): string[] {
  const store = storeFor(allTools);
  const resolved = new Set<string>();
  const stack = [...names];
  const seen = new Set<string>();
  while (stack.length) {
    const name = stack.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    if (allTools.has(name)) {
      resolved.add(name);
      continue;
    }
    const ts = store.get(name);
    if (!ts) continue;
    for (const m of [...(ts.compose ?? []), ...ts.members]) stack.push(m);
  }
  return [...resolved];
}

export function describeToolsets(registry: { all(): Map<string, Tool> }): ToolsetDef[] {
  return [...storeFor(registry.all()).values()];
}
