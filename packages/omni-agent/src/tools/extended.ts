/**
 * Extended tools — features present in the reference projects but absent
 * from the base universal bundle:
 *
 *  - apply_patch   — Codex `apply_patch`: surgical hunks with context
 *                    validation, plus create/append/delete file operations.
 *  - web_fetch     — openCode `web` tool: fetch a URL as text with a byte cap
 *                    and optional save-to-file.
 *  - verify_task   — hermes verification gate: host-supplied verifier.
 *  - checkpoint    — hermes checkpoint list/rollback.
 */
import { writeTextFile } from "../env.js";
import { truncateResult } from "../providers/client.js";
import { MAX_READ_BYTES, type VerifierFn } from "../types.js";
import type { CheckpointStore } from "../checkpoint.js";
import { tool } from "./tool.js";

/* ───────────────────────── apply_patch ────────────────────────────────── */

interface ParsedHunk {
  type: "hunk" | "create_file" | "append_file" | "delete_file";
  path?: string;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
}

/**
 * Parse Codex apply_patch syntax. Each hunk is:
 *
 *   ```
 *   <<<<<<< SEARCH
 *   <old text>
 *   =======
 *   <new text>
 *   >>>>>>> REPLACE
 *   ```
 *
 * Special full-file operations use a single header:
 *
 *   ======= <<<<<<< CREATE
 *   <content>
 *   >>>>>>>
 *
 *   ======= <<<<<<< APPEND
 *   <content>
 *   >>>>>>>
 *
 *   ======= <<<<<<< DELETE
 *   >>>>>>>
 */
const CREATE_RE = /^=======\s*<<<<<<<\s*CREATE\s*$/;
const APPEND_RE = /^=======\s*<<<<<<<\s*APPEND\s*$/;
const DELETE_RE = /^=======\s*<<<<<<<\s*DELETE\s*$/;
const SEARCH_RE = /^<<<<<<<\s*SEARCH\s*$/;
const SPLIT_RE = /^=======\s*$/;
const REPLACE_RE = /^>>>>>>>\s*REPLACE\s*$/;

export function parsePatch(patch: string): { hunks: ParsedHunk[]; errors: string[] } {
  const lines = patch.split("\n");
  const hunks: ParsedHunk[] = [];
  const errors: string[] = [];
  let state: "searching" | "reading_old" | "reading_new" = "searching";
  let path = "";
  let oldLines: string[] = [];
  let newLines: string[] = [];

  const flush = () => {
    if (path && (oldLines.length || newLines.length)) {
      hunks.push({ type: "hunk", path, oldText: oldLines.join("\n"), newText: newLines.join("\n") });
    }
    oldLines = [];
    newLines = [];
    path = "";
    state = "searching";
  };

  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    switch (state) {
      case "searching": {
        const m = line.match(/^(.+?):\s*<<<<<<<\s*SEARCH\s*$/);
        if (m) {
          path = m[1]!.trim();
          state = "reading_old";
          continue;
        }
        if (CREATE_RE.test(line)) {
          state = "reading_new"; // CREATE reads until REPLACE, no old text
          continue;
        }
        // stray content outside a hunk — skip
        break;
      }
      case "reading_old": {
        if (SPLIT_RE.test(line)) {
          if (!oldLines.length) {
            errors.push(`Empty SEARCH block in ${path}`);
            state = "searching";
            continue;
          }
          state = "reading_new";
          continue;
        }
        if (SEARCH_RE.test(line) || REPLACE_RE.test(line)) {
          errors.push(`Malformed patch in ${path}: unexpected marker`);
          state = "searching";
          continue;
        }
        oldLines.push(line);
        break;
      }
      case "reading_new": {
        if (REPLACE_RE.test(line)) {
          flush();
          continue;
        }
        if (SEARCH_RE.test(line)) {
          errors.push(`Malformed patch: nested SEARCH marker`);
          state = "searching";
          continue;
        }
        newLines.push(line);
        break;
      }
    }
  }
  if (state !== "searching") errors.push("Patch ended before a REPLACE marker was found.");
  return { hunks, errors };
}

/** Apply one hunk to existing content with context validation. */
function applyHunk(content: string, oldText: string, newText: string): { content: string; ok: boolean } {
  const idx = content.indexOf(oldText);
  if (idx === -1) return { content, ok: false };
  return { content: content.slice(0, idx) + newText + content.slice(idx + oldText.length), ok: true };
}

export const applyPatchTool = tool({
  name: "apply_patch",
  description: "Surgically edit one or more files using patch hunks. Each hunk starts with `path: <<<<<<< SEARCH`, then the exact old text, `=======`, the new text, and `>>>>>>> REPLACE`. Old text must match the file exactly (context validation fails otherwise). Empty old text with `======= <<<<<<< CREATE` creates a new file; `APPEND` appends; `DELETE` deletes the file.",
  sensitivity: "write",
  parameters: {
    type: "object",
    properties: {
      patch: { type: "string", description: "The patch document in apply_patch syntax" },
    },
    required: ["patch"],
  },
  execute: async (args) => {
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const { hunks, errors } = parsePatch(String(args.patch));
    if (errors.length) return { content: `Patch parse errors: ${errors.join("; ")}`, isError: true };
    if (!hunks.length) return { content: "No hunks found in patch.", isError: true };

    const report: string[] = [];
    for (const h of hunks) {
      const file = h.path ?? "";
      if (!file) {
        report.push("skip: hunk has no target path");
        continue;
      }
      try {
        if (h.type === "delete_file") {
          await fs.rm(file, { force: true });
          report.push(`deleted ${file}`);
          continue;
        }
        if (h.type === "create_file") {
          await fs.mkdir(pathMod.dirname(file), { recursive: true });
          await fs.writeFile(file, h.newText ?? "", "utf-8");
          report.push(`created ${file} (${(h.newText ?? "").length} chars)`);
          continue;
        }
        if (h.type === "append_file") {
          await fs.mkdir(pathMod.dirname(file), { recursive: true });
          await fs.appendFile(file, (h.newText ?? "") + "\n", "utf-8");
          report.push(`appended ${file}`);
          continue;
        }
        // normal hunk — read, validate context, replace
        let content: string;
        try {
          content = await fs.readFile(file, "utf-8");
        } catch {
          report.push(`error: ${file} not found`);
          continue;
        }
        const out = applyHunk(content, h.oldText ?? "", h.newText ?? "");
        if (!out.ok) {
          report.push(`error: SEARCH context mismatch in ${file}`);
          continue;
        }
        await fs.writeFile(file, out.content, "utf-8");
        report.push(`patched ${file}`);
      } catch (err) {
        report.push(`error: ${(err as Error).message}`);
      }
    }
    const okCount = report.filter((r) => !r.startsWith("error:")).length;
    const errCount = report.length - okCount;
    return { content: `Applied ${okCount} hunks (${errCount} failed).\n${report.join("\n")}`, ...(errCount > 0 ? { isError: true } : {}) };
  },
});

/* ───────────────────────── web_fetch ──────────────────────────────────── */

export const webFetchTool = tool({
  name: "web_fetch",
  description: "Fetch a URL and return its text content with a hard byte cap, optionally saving the full content to a file. Use for reading pages, APIs, and documents the agent can't reach otherwise.",
  sensitivity: "read",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "URL to fetch" },
      max_bytes: { type: "integer", description: "Hard cap on bytes to read (default 500000)" },
      save_to_file: { type: "string", description: "If set, also save the content to this path" },
    },
    required: ["url"],
  },
  execute: async (args, ctx) => {
    let url: string;
    try {
      url = new URL(String(args.url)).toString();
    } catch {
      return { content: `Invalid URL: ${args.url as string}`, isError: true };
    }
    const maxBytes = Math.min(Math.max(Number(args.max_bytes) || 500_000, 1_000), MAX_READ_BYTES);
    try {
      const res = await fetch(url, { signal: ctx.signal, headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" } });
      if (!res.ok) return { content: `Fetch failed: HTTP ${res.status} ${res.statusText}`, isError: true };
      const buffer = await res.arrayBuffer();
      const bytes = Math.min(buffer.byteLength, maxBytes);
      const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer.slice(0, bytes));
      if (args.save_to_file) {
        await writeTextFile(String(args.save_to_file), text);
      }
      const summary = `Fetched ${url}: ${bytes} bytes (capped at ${maxBytes}).`;
      return { content: `${summary}\n\n${truncateResult(text, Math.min(maxBytes, 100_000))}`, ...(bytes >= maxBytes ? {} : {}) };
    } catch (err) {
      return { content: `Fetch error: ${(err as Error).message}`, isError: true };
    }
  },
});

/* ───────────────────────── verify_task ────────────────────────────────── */

export function makeVerifyTaskTool(verifier: VerifierFn) {
  return tool({
    name: "verify_task",
    description: "Verify the completed work against the original task using the host-supplied verification gate. Returns passed/failed with feedback.",
    sensitivity: "safe",
    parameters: {
      type: "object",
      properties: {
        output: { type: "string", description: "The output/result to verify" },
        task: { type: "string", description: "The original task description to verify against" },
      },
      required: ["output", "task"],
    },
    execute: async (args) => {
      try {
        const result = await verifier(String(args.output), String(args.task));
        return { content: result.passed ? "VERIFIED: task passed." : `NOT VERIFIED. Feedback: ${result.feedback ?? "No feedback provided."}` };
      } catch (err) {
        return { content: `Verification error: ${(err as Error).message}`, isError: true };
      }
    },
  });
}

/* ───────────────────────── checkpoint ─────────────────────────────────── */

export function makeCheckpointTool(store: CheckpointStore): ReturnType<typeof tool> {
  return tool({
    name: "checkpoint",
    description: "Inspect and roll back filesystem snapshots taken before mutating tool calls. Use `list` to see snapshots and `rollback` to restore files to a snapshot's state.",
    sensitivity: "safe",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "rollback"], description: "list checkpoints or rollback to one" },
        checkpoint_id: { type: "string", description: "Checkpoint id for rollback" },
      },
      required: ["action"],
    },
    execute: async (args) => {
      try {
        if (args.action === "list") {
          const list = await store.list();
          return { content: list.length ? JSON.stringify(list, null, 1) : "No checkpoints yet." };
        }
        const result = await store.rollback(String(args.checkpoint_id ?? ""));
        return { content: `Rollback complete: restored ${result.restored.length} files.${result.errors.length ? `\nErrors: ${result.errors.join("; ")}` : ""}`, ...(result.errors.length ? { isError: true } : {}) };
      } catch (err) {
        return { content: `Checkpoint error: ${(err as Error).message}`, isError: true };
      }
    },
  });
}
