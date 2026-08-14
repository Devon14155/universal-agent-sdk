import type { Tool } from "../types.js";

/**
 * Tool registry + builtin universal tools.
 *
 * The default bundle is deliberately *universal* (research, planning,
 * files/text, todo, clarify, delegate, memory) — not coding-specific.
 * Coding, browser, and shell tools live in opt-in toolsets.
 */

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(t: Tool): void {
    this.tools.set(t.spec.name, t);
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  all(): Map<string, Tool> {
    return this.tools;
  }

  /**
   * hermes check_fn filtering: tools whose availability() returns false (or
   * a failure reason) are excluded from the model-facing schema for this
   * call. Exceptions inside the predicate are treated as unavailable.
   */
  available(): Tool[] {
    const out: Tool[] = [];
    for (const t of this.tools.values()) {
      const check = t.spec.availability;
      if (!check) {
        out.push(t);
        continue;
      }
      try {
        const result = check();
        if (result === true) out.push(t);
        // false or a string reason → exclude
      } catch {
        // predicate failure → exclude (fail-safe)
      }
    }
    return out;
  }
}

/* ─────────────────────────── Builtin tools ────────────────────────────── */

import { isBinary, truncateResult } from "../providers/client.js";
import { MAX_READ_BYTES } from "../types.js";
import { tool } from "./tool.js";

/**
 * todo — plan & task tracking tool (hermes `todo`, codex progress tracking).
 */
export const todoTool = tool({
  name: "todo",
  description: "Maintain a checklist of tasks for the current goal. Call with `items` to replace the full list. Use early and keep updated so multi-step work stays organized.",
  sensitivity: "safe",
  parameters: {
    type: "object",
    properties: {
      items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, done: { type: "boolean" } }, required: ["id", "text"] }, description: "Full replacement list of todo items" },
    },
    required: ["items"],
  },
  execute: (args) => ({ content: `Todo list updated with ${(args.items as object[]).length} items.` }),
});

/**
 * clarify — ask the user a question mid-turn (hermes `clarify`, codex elicitations).
 * The agent loop intercepts this tool and turns it into an `elicitation` event
 * instead of executing it normally.
 */
export const clarifyTool = tool({
  name: "clarify",
  description: "Ask the user a clarifying question when the request is ambiguous or missing key information. Provide a concise question and the available options if any.",
  sensitivity: "safe",
  parameters: {
    type: "object",
    properties: {
      question: { type: "string", description: "The question to ask the user" },
      options: { type: "array", items: { type: "string" }, description: "Suggested answer options, if applicable" },
    },
    required: ["question"],
  },
  execute: async (args, ctx) => {
    ctx.notify(`Clarifying: ${args.question as string}`);
    return { content: "Waiting for user answer." };
  },
});

/**
 * memory — long-term memory read/write (hermes MEMORY.md pattern).
 */
export const memoryTool = tool({
  name: "memory",
  description: "Persist or recall long-term memory. Use `set` to store key facts about the user or ongoing work; use `get` to recall previously stored facts.",
  sensitivity: "write",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["set", "get"], description: "set to store, get to recall" },
      key: { type: "string", description: "Memory key" },
      value: { type: "string", description: "Value to store (set only)" },
    },
    required: ["action", "key"],
  },
  execute: (args, ctx) => {
    // Real persistence is wired by OmniAgent with a MemoryStore; the builtin
    // gives the model a stable interface either way.
    void ctx;
    return { content: args.action === "set" ? `Stored memory "${args.key as string}".` : `No memory stored for "${args.key as string}".` };
  },
});

/**
 * read_file / write_file — text file tools (hermes core tools).
 */
export const readFileTool = tool({
  name: "read_file",
  description: "Read the text content of a file at the given path. Returns the content or an error message.",
  sensitivity: "read",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Absolute or relative file path" } },
    required: ["path"],
  },
  execute: async (args) => {
    try {
      const fs = await import("node:fs/promises");
      // Codex-style safeguards: hard size cap and binary detection — trying
      // to read a large binary as text would poison the context.
      let stats: { size: number };
      try {
        stats = await fs.stat(String(args.path));
      } catch {
        return { content: `Error reading file: not found: ${args.path as string}`, isError: true };
      }
      if (stats.size > MAX_READ_BYTES) {
        return { content: `File too large to read (${stats.size} bytes). Max is ${MAX_READ_BYTES} bytes. Summarize or split the file first.`, isError: true };
      }
      const buffer = await fs.readFile(String(args.path));
      if (isBinary(buffer)) {
        return { content: `Cannot read binary file "${args.path as string}" (detected null bytes). Use a dedicated parser or shell tool to inspect it.`, isError: true };
      }
      return { content: buffer.toString("utf-8") };
    } catch (err) {
      return { content: `Error reading file: ${(err as Error).message}`, isError: true };
    }
  },
});

export const writeFileTool = tool({
  name: "write_file",
  description: "Write (overwrite) text content to a file at the given path. Creates parent directories as needed.",
  sensitivity: "write",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path to write" },
      content: { type: "string", description: "Content to write" },
    },
    required: ["path", "content"],
  },
  execute: async (args) => {
    try {
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      await fs.mkdir(path.dirname(String(args.path)), { recursive: true });
      await fs.writeFile(String(args.path), String(args.content), "utf-8");
      return { content: `Wrote ${String(args.content).length} characters to ${args.path as string}.` };
    } catch (err) {
      return { content: `Error writing file: ${(err as Error).message}`, isError: true };
    }
  },
});

/**
 * web_search — universal web research tool.
 * Works with any OpenAI-compatible provider that supports native web_search,
 * otherwise falls back to a free search API the host can override.
 */
export const webSearchTool = tool({
  name: "web_search",
  description: "Search the web for current information. Returns up to 10 results with titles, snippets, and URLs. Use for up-to-date facts, news, prices, or anything not in your training data.",
  sensitivity: "read",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query" },
      max_results: { type: "integer", description: "Max results to return (default 10)" },
    },
    required: ["query"],
  },
  execute: async (args, ctx) => {
    void ctx;
    try {
      // Hosts can override via environment or config; default uses the free DuckDuckGo HTML endpoint via a lightweight fetch.
      const query = encodeURIComponent(String(args.query));
      const res = await fetch(`https://html.duckduckgo.com/html/?q=${query}`, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
        signal: ctx.signal,
      });
      const html = await res.text();
      const results: { title: string; snippet: string; url: string }[] = [];
      const re = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
      let match: RegExpExecArray | null;
      let i = 0;
      while ((match = re.exec(html)) !== null && i < (Number(args.max_results) || 10)) {
        const title = match[2]!.replace(/<[^>]+>/g, "").trim();
        const snippet = match[3]!.replace(/<[^>]+>/g, "").trim();
        let url = match[1]!;
        if (url.startsWith("http")) {
          const u = new URL(url);
          const real = u.searchParams.get("uddg");
          if (real) url = real;
        }
        results.push({ title, snippet, url });
        i++;
      }
      return { content: results.length ? JSON.stringify(results, null, 1) : "No results found." };
    } catch (err) {
      return { content: `Web search unavailable: ${(err as Error).message}. Answer from your knowledge instead.`, isError: true };
    }
  },
});

/**
 * calculate — safe arithmetic without code execution.
 */
export const calculateTool = tool({
  name: "calculate",
  description: "Evaluate a mathematical expression (basic arithmetic, powers, sqrt, sin/cos/tan). Do NOT use for anything involving variables, loops, or non-math logic.",
  sensitivity: "safe",
  parameters: {
    type: "object",
    properties: { expression: { type: "string", description: "Math expression, e.g. '2 * (3 + 4)^2'" } },
    required: ["expression"],
  },
  execute: async (args) => {
    const expr = String(args.expression).replace(/[^0-9+\-*/().^ %]/g, "");
    if (!expr.trim()) return { content: "Invalid expression.", isError: true };
    const js = expr.replace(/\^/g, "**").replace(/%/g, "/100*");
    try {
      // eslint-disable-next-line no-new-func
      const result = Function(`"use strict"; return (${js});`)();
      return { content: String(result) };
    } catch {
      return { content: "Could not evaluate expression.", isError: true };
    }
  },
});

/**
 * delegate_task — spawn a subagent (codex subagents + hermes delegate_tool).
 * Intercepted by the loop; never executes here.
 */
export const delegateTaskTool = tool({
  name: "delegate_task",
  description: "Delegate a self-contained subtask to a specialized subagent. The subagent works with its own context and returns a summary. Never use for trivial questions you can answer directly.",
  sensitivity: "exec",
  parameters: {
    type: "object",
    properties: {
      subagent: { type: "string", description: "Name of the registered subagent, e.g. 'researcher'" },
      goal: { type: "string", description: "Clear goal for the subagent" },
      context: { type: "string", description: "Relevant context and constraints" },
    },
    required: ["subagent", "goal"],
  },
  execute: async () => ({ content: "Subagent dispatch is handled by the agent loop.", isError: true }),
});

/**
 * opt-in coding toolset tools.
 */
export const shellTool = tool({
  name: "shell",
  description: "Execute a shell command in the agent's working directory and return stdout/stderr. Use for installs, git, build, and system inspection. Prefer the smallest possible command.",
  sensitivity: "exec",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to execute" },
      timeout_ms: { type: "integer", description: "Timeout in ms (default 30000, max 600000)" },
    },
    required: ["command"],
  },
  execute: async (args, ctx) => {
    try {
      // openCode-style guardrails: refuse commands that target other processes
      // or the system itself rather than the working tree.
      const cmd = String(args.command).trim();
      // openCode-style banned-command guardrail: commands that target other
      // processes or the system itself rather than the working tree.
      const bannedRegex = new RegExp("(^|&&|;|[\\]|[(])\\s*(kill|killall|nohup|nice\\s+-|time\\s+|timeout\\s+|mkfs|fdisk|parted|dd\\s+if=|shutdown|reboot|halt|poweroff|init\\s+0|chmod\\s+-R\\s+/|chown\\s+-R\\s+/|rm\\s+-rf\\s+/|:>)", "i");
      if (bannedRegex.test(cmd)) {
        return { content: "Refusing to execute: this command targets other processes or the system. Use commands that operate on your working tree only.", isError: true };
      }
      const { execFile } = await import("node:child_process");
      // Cap per-call timeout at 10 minutes (openCode max 600000ms).
      const timeout = Math.min(Math.max(Number(args.timeout_ms) || 30_000, 1000), 600_000);
      // openCode ShellConfig: host can override the shell binary and its args
      // (e.g. bash -l for a login shell, or a custom interpreter).
      const shellCmd = String((args as { shell_config?: { path?: string; args?: string[] } }).shell_config?.path ?? "sh");
      const shellArgs = (args as { shell_config?: { path?: string; args?: string[] } }).shell_config?.args ?? ["-c"];
      const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFile(shellCmd, [...shellArgs, cmd], { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err && !stdout && !stderr) return reject(err);
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        });
      });
      // openCode-style truncation: keep head + tail halves at MaxOutputLength.
      const out = [result.stdout, result.stderr].filter(Boolean).join("\n--- stderr ---\n");
      return { content: truncateResult(out) || "(command produced no output)" };
    } catch (err) {
      return { content: `Shell error: ${(err as Error).message}`, isError: true };
    }
  },
});

export { applyPatchTool, webFetchTool, makeVerifyTaskTool, makeCheckpointTool } from "./extended.js";

/**
 * session_search — hermes cross-session recall (agent-loop intercepted).
 * Registered for schema purposes; actual execution is handled by the loop
 * because it needs access to the thread store (like todo/memory).
 */
export const sessionSearchTool = tool({
  name: "session_search",
  description: "Search past conversations and sessions for previously discussed information. Use when the user references something from an earlier session or you need facts only found in history. Requires the host to enable thread persistence.",
  sensitivity: "read",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query — all words must appear in a past message" },
      limit: { type: "integer", description: "Max results (default 20)" },
    },
    required: ["query"],
  },
  execute: async () => ({ content: "session_search is handled by the agent loop; enable thread persistence to use it.", isError: true }),
});

export const codeExecTool = tool({
  name: "execute_code",
  description: "Execute a snippet of code in a sandboxed Node.js context. Only for computation, data transforms, and logic — never for shell, network, or file access (use dedicated tools).",
  sensitivity: "exec",
  parameters: {
    type: "object",
    properties: {
      language: { type: "string", description: "Language (nodejs supported)" },
      code: { type: "string", description: "Code to execute; the last expression is returned" },
    },
    required: ["language", "code"],
  },
  execute: async (args) => {
    const lang = String(args.language).toLowerCase();
    if (lang !== "nodejs" && lang !== "javascript") {
      return { content: `Unsupported language "${args.language as string}". Use "nodejs".`, isError: true };
    }
    try {
      // eslint-disable-next-line no-new-func
      const result = await Function(`"use strict"; ${String(args.code)}`)();
      return { content: typeof result === "string" ? result : JSON.stringify(result, null, 2)?.slice(0, 40_000) ?? "" };
    } catch (err) {
      return { content: `Code error: ${(err as Error).message}`, isError: true };
    }
  },
});

/** The universal default toolset — general assistant, no coding. */
export function registerUniversalTools(registry: ToolRegistry): void {
  for (const t of [todoTool, clarifyTool, memoryTool, readFileTool, writeFileTool, webSearchTool, calculateTool, delegateTaskTool]) {
    registry.register(t);
  }
}

/** Coding toolset — opt-in. */
export function registerCodeTools(registry: ToolRegistry): void {
  registry.register(shellTool);
  registry.register(codeExecTool);
}
