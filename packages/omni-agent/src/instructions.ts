/**
 * Instruction-document discovery.
 *
 * Merges the two ecosystems' conventions so every host feels at home:
 *
 *  - Codex CLI: AGENTS.md, codex.md
 *  - openCode:  CLAUDE.md, CLAUDE.local.md, opencode.md, OPENCODE.md,
 *               .cursorrules, .cursor/rules/*.md, .github/copilot-instructions.md
 *
 * Files are read in priority order (codex-first, then openCode, then
 * editor-specific). Missing files are silently skipped; read failures on a
 * single file never fail the whole agent startup.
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
  /** Override the scan roots (default: cwd). */
  paths?: string[];
  /** Override the filename list. */
  files?: string[];
}

async function globMd(dir: string): Promise<string[]> {
  // Lightweight globs for the two patterns we actually need.
  const fs = await import("node:fs/promises");
  const pathMod = await import("node:path");
  const out: string[] = [];
  try {
    const rules = await fs.readdir(pathMod.join(dir, ".cursor", "rules"));
    for (const f of rules) {
      if (f.endsWith(".md")) out.push(pathMod.join(dir, ".cursor", "rules", f));
    }
  } catch {
    // .cursor/rules doesn't exist — nothing to add.
  }
  return out;
}

/** Scan cwd (and any explicit paths) for instruction documents and return their combined content. */
export async function discoverInstructions(cwd = process.cwd(), options: DiscoverOptions = {}): Promise<string> {
  const files = options.files ?? DEFAULT_INSTRUCTION_FILES;
  const roots = options.paths && options.paths.length ? options.paths : [cwd];
  const sections: string[] = [];

  for (const root of roots) {
    for (const pattern of files) {
      const paths: string[] = [];
      if (pattern.includes("**")) {
        paths.push(...(await globMd(root)));
      } else {
        paths.push((await import("node:path")).join(root, pattern));
      }
      for (const p of paths) {
        try {
          const content = await readTextFile(p);
          const rel = (await import("node:path")).relative(cwd, p);
          sections.push(`## ${rel}\n\n${content.trim()}`);
        } catch {
          // Missing/unreadable — skip silently.
        }
      }
    }
  }
  return sections.length ? sections.join("\n\n---\n\n") : "";
}
