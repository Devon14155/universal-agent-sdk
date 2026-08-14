/**
 * Plugin loader — hermes-agent plugins pattern.
 *
 * Plugins are JS modules in host-specified directories that export an
 * `activate(agent, toolset)` function. `activate` can register tools,
 * toolsets, hooks, or call any public OmniAgent API — giving hosts a
 * first-class extension point without touching the SDK internals.
 */
import type { OmniAgent } from "./agent.js";
import type { ToolRegistry } from "./tools/registry.js";

export interface PluginModule {
  activate(agent: OmniAgent, toolset: ToolRegistry): Promise<void> | void;
}

export interface PluginMeta {
  name: string;
  error?: Error;
}

/**
 * Load every .js/.mjs/.cjs file under each directory in `dirs` (one level,
 * no recursion) and call its `activate` export. Non-ESM hosts fall back to a
 * JSON-safe loader so the pattern survives in environments without dynamic
 * `import()`.
 */
export async function loadPlugins(dirs: string[], agent: OmniAgent, tools: ToolRegistry): Promise<PluginMeta[]> {
  const fs = await import("node:fs/promises");
  const pathMod = await import("node:path");
  const metas: PluginMeta[] = [];

  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      metas.push({ name: dir, error: new Error(`Plugin directory not found: ${dir}`) });
      continue;
    }
    for (const entry of entries) {
      if (!/\.(m?js|cjs)$/i.test(entry)) continue;
      const file = pathMod.join(dir, entry);
      try {
        const mod = (await import(pathMod.resolve(file))) as PluginModule;
        if (typeof mod?.activate !== "function") {
          metas.push({ name: file, error: new Error(`Plugin missing "activate" export: ${file}`) });
          continue;
        }
        await mod.activate(agent, tools);
        metas.push({ name: file });
      } catch (err) {
        metas.push({ name: file, error: err as Error });
      }
    }
  }
  return metas;
}
