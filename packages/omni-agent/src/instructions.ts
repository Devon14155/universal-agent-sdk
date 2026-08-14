/**
 * Instruction-document discovery.
 *
 * Merges the two ecosystems' conventions so every host feels at home:
 *
 *  - Codex CLI: AGENTS.md, codex.md — walked from cwd up to the filesystem
 *    root (an ancestor's doc applies until a closer one shadows it).
 *  - openCode:  CLAUDE.md, CLAUDE.local.md, opencode.md, OPENCODE.md,
 *               .cursorrules, .cursor/rules (recursive md), .github/copilot-instructions.md
 *
 * Files are read in priority order (codex-first, then openCode, then
 * editor-specific; closer directories beat ancestors). Missing files are
 * silently skipped; read failures on a single file never fail agent startup.
 */
import { readTextFile } from "./env.js";

export const DEFAULT_INSTRUCTION_FILES = [
  "AGENTS.md",
  "codex.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "opencode.md",
  "OPENCODE.md",
  ".cursorrules",
  ".cursor/rules/**/*.md",
  ".github/copilot-instructions.md",
];

export interface DiscoverOptions {
  /** Override the scan roots (default: cwd → filesystem root). */
  paths?: string[];
  /** Override the filename list. */
  files?: string[];
  /** Skip the Codex-style upward walk to ancestor directories. */
  noAncestorWalk?: boolean;
}

async function globMdRecursive(dir: string): Promise<string[]> {
  // Recursive walk of .cursor/rules/*.md (openCode defaultContextPaths).
  const fs = await import("node:fs/promises");
  const pathMod = await import("node:path");
  const out: string[] = [];
  let stack: string[];
  try {
    stack = [pathMod.join(dir, ".cursor", "rules")];
  } catch {
    return out;
  }
  let depth = 0;
  while (stack.length && depth < 6) {
    depth++;
    const cur = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = pathMod.join(cur, e.name);
      if (e.isFile() && e.name.endsWith(".md")) out.push(full);
      else if (e.isDirectory()) stack.push(full);
    }
  }
  return out;
}

/** Ancestors of `root` from closest to furthest (Codex cwd→root walk). */
function ancestors(root: string): string[] {
  const pathMod = requirePath();
  const chain: string[] = [root];
  let cur = root;
  let depth = 0;
  while (depth < 20) {
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    cur = parent;
    chain.push(cur);
    depth++;
  }
  return chain;
}

function requirePath(): typeof import("node:path") {
  // Lazy import so the module stays importable where node:path is absent.
  return requirePath.cached ?? (requirePath.cached = requireSync("node:path"));
}
requirePath.cached = null as unknown as typeof import("node:path");

function requireSync(spec: string): typeof import("node:path") {
  // `require` exists in Node/CJS builds; in environments without it we fall
  // back to a minimal inline implementation so bundlers stay happy.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(spec) as typeof import("node:path");
  } catch {
    return {
      join: (...parts: string[]) => parts.join("/").replace(/\/+/g, "/"),
      dirname: (p: string) => {
        const i = p.lastIndexOf("/");
        return i === -1 ? "." : p.slice(0, i) || "/";
      },
      relative: (from: string, to: string) => to.replace(from + "/", ""),
    } as typeof import("node:path");
  }
}

/** Scan cwd (and ancestors, plus any explicit paths) for instruction documents. */
export async function discoverInstructions(cwd = process.cwd(), options: DiscoverOptions = {}): Promise<string> {
  const files = options.files ?? DEFAULT_INSTRUCTION_FILES;
  const explicit = options.paths && options.paths.length ? options.paths : null;
  const roots = explicit ?? ancestors(cwd);
  const sections: string[] = [];
  const seen = new Set<string>();

  const pathMod = requirePath();
  for (const root of roots) {
    for (const pattern of files) {
      const paths: string[] = [];
      if (pattern.includes("**")) {
        paths.push(...(await globMdRecursive(root)));
      } else {
        paths.push(pathMod.join(root, pattern));
      }
      for (const p of paths) {
        if (seen.has(p)) continue;
        seen.add(p);
        try {
          const content = await readTextFile(p);
          const rel = pathMod.relative(cwd, p);
          sections.push(`## ${rel}\n\n${content.trim()}`);
        } catch {
          // Missing/unreadable — skip silently.
        }
      }
    }
    if (explicit) break; // explicit paths disable the ancestor walk
    // Codex semantics: an AGENTS.md closer to the worktree shadows the same
    // filename in any ancestor — stop climbing once one is found.
    if (sections.some((s) => s.startsWith(`## AGENTS.md`) || s.startsWith("## codex.md"))) break;
  }
  return sections.length ? sections.join("\n\n---\n\n") : "";
}
