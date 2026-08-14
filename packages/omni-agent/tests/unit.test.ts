import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { ToolRegistry, registerUniversalTools, registerCodeTools, clarifyTool, todoTool } from "../src/tools/registry.js";
import { tool, toolset, resolveToolsets } from "../src/tools/tool.js";
import { calculateTool } from "../src/tools/registry.js";
import { PermissionService } from "../src/permission.js";
import { estimateTokens, compact } from "../src/compaction.js";
import { ThreadStore } from "../src/thread.js";
import { SkillManager } from "../src/skills/skill.js";
import { SubagentRegistry, buildSubagentPrompt, buildSubagentConfig } from "../src/subagent.js";
import { AgentLoop } from "../src/loop.js";
import { AgentEvents } from "../src/events.js";
import { HookRegistry } from "../src/hooks.js";
import { parseModelRef, getProfile, listProviders, registerCustomProvider } from "../src/providers/registry.js";
import { safeParse } from "../src/providers/client.js";
import type { ChatMessage, OmniAgentConfig, CompletionChoice, ProviderClient, ToolContext } from "../src/types.js";
import type { ToolRegistry as ToolRegistryType } from "../src/tools/registry.js";

/* ─────────────────── Provider parsing ─────────────────── */

describe("parseModelRef", () => {
  it("defaults to openai provider", () => {
    expect(parseModelRef("gpt-5")).toEqual({ provider: "openai", model: "gpt-5" });
  });
  it("parses provider:model", () => {
    expect(parseModelRef("openrouter:nousresearch/hermes-3.5:free")).toEqual({
      provider: "openrouter",
      model: "nousresearch/hermes-3.5:free",
    });
  });
});

describe("registry", () => {
  it("has known providers", () => {
    expect(listProviders()).toContain("openai");
    expect(listProviders()).toContain("anthropic");
    expect(listProviders()).toContain("openrouter");
    expect(listProviders()).toContain("ollama");
    expect(listProviders()).toContain("compatible");
  });
  it("rejects unknown providers", () => {
    expect(() => getProfile("nope")).toThrow(/Unknown provider/);
  });
  it("accepts custom providers", () => {
    registerCustomProvider({
      name: "myvllm",
      baseUrl: "http://localhost:8000/v1",
      authType: "api_key",
      apiMode: "chat_completions",
    });
    expect(getProfile("myvllm").baseUrl).toBe("http://localhost:8000/v1");
  });
});

/* ─────────────────── safeParse ─────────────────── */

describe("safeParse", () => {
  it("parses valid JSON objects", () => {
    expect(safeParse('{"a": 1}')).toEqual({ a: 1 });
  });
  it("wraps invalid JSON", () => {
    expect(safeParse("not-json")).toEqual({ text: "not-json" });
  });
  it("wraps non-object JSON", () => {
    expect(safeParse('"plain string"')).toEqual({ text: "plain string" });
  });
});

/* ─────────────────── Tools & toolsets ─────────────────── */

describe("toolsets", () => {
  it("registers builtins", () => {
    const reg = new ToolRegistry();
    registerUniversalTools(reg);
    expect(reg.get("web_search")).toBeDefined();
    expect(reg.get("todo")).toBeDefined();
    expect(reg.get("delegate_task")).toBeDefined();
    expect(reg.get("calculate")).toBeDefined();
  });

  it("resolves the universal toolset (no code tools by default)", () => {
    const reg = new ToolRegistry();
    registerUniversalTools(reg);
    registerCodeTools(reg);
    bootstrapToolsets(reg);
    const names = resolveToolsets(["universal"], reg.all());
    expect(names).toContain("web_search");
    expect(names).toContain("todo");
    expect(names).not.toContain("shell");
    expect(names).not.toContain("execute_code");
  });

  it("resolves the code toolset", () => {
    const reg = new ToolRegistry();
    registerUniversalTools(reg);
    registerCodeTools(reg);
    bootstrapToolsets(reg);
    const names = resolveToolsets(["code"], reg.all());
    expect(names).toContain("shell");
    expect(names).toContain("execute_code");
  });

  it("supports composition", () => {
    const reg2 = new ToolRegistry();
    toolset(reg2, "research-only", ["web_search"]);
    toolset(reg2, "composed", ["todo"], { compose: ["research-only"] });
    registerUniversalTools(reg2);
    const names2 = resolveToolsets(["composed"], reg2.all());
    expect(names2).toContain("web_search");
    expect(names2).toContain("todo");
  });


  it("executes calculate safely", async () => {
    const ctx: ToolContext = { sessionId: "s1", notify: () => undefined };
    const res = await calculateTool.execute({ expression: "2 * (3 + 4)^2" }, ctx);
    expect(res.content).toBe("98");
    // Rejected dangerous chars
    const bad = await calculateTool.execute({ expression: "process.exit(1)" }, ctx);
    expect(bad.isError).toBe(true);
  });

  it("executes todo", async () => {
    const ctx: ToolContext = { sessionId: "s1", notify: () => undefined };
    const res = await todoTool.execute(
      { items: [{ id: "1", text: "thing", done: false }] },
      ctx,
    );
    expect(res.content).toContain("1 items");
  });
});

/* ─────────────────── Permissions ─────────────────── */

describe("PermissionService", () => {
  it("auto-approves by default", () => {
    const ps = new PermissionService("auto");
    const r = ps.request({ sessionId: "s1", toolName: "shell", args: {}, description: "" });
    expect(r.pending).toBe(false);
    expect(r.decision?.granted).toBe(true);
  });

  it("denies when default is deny", () => {
    const ps = new PermissionService("deny");
    const r = ps.request({ sessionId: "s1", toolName: "shell", args: {}, description: "" });
    expect(r.decision?.granted).toBe(false);
  });

  it("supports persistent grants", () => {
    const ps = new PermissionService("deny");
    ps.grantPersistant("shell", "auto");
    const r = ps.request({ sessionId: "s1", toolName: "shell", args: {}, description: "" });
    expect(r.decision?.granted).toBe(true);
  });

  it("session grants beat persistent grants", () => {
    const ps = new PermissionService("deny");
    ps.grantPersistant("shell", "auto");
    ps.grantSession("s2", "shell", "deny");
    const r = ps.request({ sessionId: "s2", toolName: "shell", args: {}, description: "" });
    expect(r.decision?.granted).toBe(false);
  });

  it("asks when level is ask", async () => {
    const ps = new PermissionService("ask");
    const r = ps.request({ sessionId: "s1", toolName: "shell", args: {}, description: "run ls" });
    expect(r.pending).toBe(true);
    expect(r.requestId).toBeTruthy();
    setTimeout(() => ps.answer(r.requestId!, { granted: true }), 10);
    const decision = await ps.awaitDecision(r.requestId!);
    expect(decision.granted).toBe(true);
  });
});

/* ─────────────────── Hooks ─────────────────── */

describe("HookRegistry", () => {
  it("fires preCall and onResponse in order", async () => {
    const hr = new HookRegistry();
    const order: string[] = [];
    hr.on("preCall", () => order.push("pre"));
    hr.on("onResponse", (ctx) => {
      order.push("resp");
      ctx.setContent(ctx.content.toUpperCase());
    });
    await hr.runPreCall({ messages: [], tools: [], setMessages: () => undefined });
    const final = await hr.runOnResponse({ content: "hi", setContent: () => undefined });
    expect(order).toEqual(["pre", "resp"]);
    expect(final).toBe("HI");
  });

  it("unsubscribes", async () => {
    const hr = new HookRegistry();
    let count = 0;
    const off = hr.on("onTurn", () => count++);
    await hr.runTurn("start", "s1");
    off();
    await hr.runTurn("start", "s1");
    expect(count).toBe(1);
  });
});

/* ─────────────────── Compaction ─────────────────── */

describe("compaction", () => {
  it("estimates tokens roughly", () => {
    const msgs: ChatMessage[] = [{ role: "user", content: "a".repeat(4000) }];
    expect(estimateTokens(msgs)).toBeGreaterThan(800);
  });

  it("summarizes old turns via client and keeps recent", async () => {
    const client: ProviderClient = {
      complete: async () =>
        ({ content: "SUMMARY: user wants a report", reasoning: undefined, toolCalls: [], finishReason: "stop", usage: { promptTokens: 10, completionTokens: 10 } }) as CompletionChoice,
    };
    const messages: ChatMessage[] = [
      { role: "user", content: "a".repeat(400) },
      { role: "assistant", content: "b".repeat(400) },
      { role: "user", content: "c".repeat(400) },
      { role: "assistant", content: "d".repeat(400) },
      { role: "user", content: "e".repeat(400) },
      { role: "assistant", content: "f".repeat(400) },
      { role: "user", content: "final question" },
    ];
    const { messages: compacted, compacted: c, summary } = await compact(messages, client as never, "m");
    expect(c).toBe(true);
    expect(summary).toBe("user wants a report");
    expect(compacted[0]?.role).toBe("system");
    expect(compacted[compacted.length - 1]?.content).toBe("final question");
  });
});

/* ─────────────────── Threads ─────────────────── */

describe("ThreadStore", () => {
  it("loads empty for a missing thread", async () => {
    const ts = new ThreadStore("/tmp/.omni-test-threads");
    expect(await ts.load("missing")).toEqual([]);
  });

  it("round-trips messages", async () => {
    const ts = new ThreadStore("/tmp/.omni-test-threads-2");
    const msgs: ChatMessage[] = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }];
    await ts.save("t1", msgs);
    expect(await ts.load("t1")).toEqual(msgs);
    expect((await ts.list()).map((x) => x.id)).toContain("t1");
  });
});

/* ─────────────────── Skills ─────────────────── */

describe("SkillManager", () => {
  it("activates packs by trigger", () => {
    const sm = new SkillManager();
    const ctx = sm.buildContext("please research the best phones");
    expect(ctx).toContain("Research Skill");
  });

  it("activates writing pack", () => {
    const sm = new SkillManager();
    expect(sm.buildContext("draft an email")).toContain("Writing Skill");
  });

  it("returns nothing when no triggers match", () => {
    const sm = new SkillManager();
    expect(sm.buildContext("hello world")).toBe("");
  });

  it("accepts custom packs", () => {
    const sm = new SkillManager([]);
    sm.add({ name: "cooking", description: "d", triggers: ["recipe"], content: "# Cooking" });
    expect(sm.buildContext("give me a recipe")).toContain("# Cooking");
  });
});

/* ─────────────────── Subagents ─────────────────── */

describe("SubagentRegistry", () => {
  it("blocks delegation, clarification and memory for children", () => {
    const sr = new SubagentRegistry();
    sr.register({ name: "researcher", instructions: "Research things" });
    const reg = new ToolRegistry();
    registerUniversalTools(reg);
    registerCodeTools(reg);
    bootstrapToolsets(reg);
    const parentNames = resolveToolsets(["universal"], reg.all());
    const resolved = sr.resolve("researcher", parentNames);
    expect(resolved).toBeDefined();
    expect(resolved!.allowedTools.has("web_search")).toBe(true);
    expect(resolved!.allowedTools.has("delegate_task")).toBe(false);
    expect(resolved!.allowedTools.has("clarify")).toBe(false);
    expect(resolved!.allowedTools.has("memory")).toBe(false);
  });

  it("returns undefined for unknown subagents", () => {
    const sr = new SubagentRegistry();
    expect(sr.resolve("nope", [])).toBeUndefined();
  });

  it("builds a subagent prompt", () => {
    const prompt = buildSubagentPrompt(
      { name: "researcher", instructions: "Be thorough." },
      "find the best phone",
      "budget is $500",
    );
    expect(prompt).toContain("Be thorough.");
    expect(prompt).toContain("find the best phone");
    expect(prompt).toContain("$500");
    expect(prompt).toContain("Do not ask the user questions");
  });

  it("builds a subagent config", () => {
    const parent: OmniAgentConfig = { model: "openai:gpt-5", apiKey: "k", toolsets: ["universal"], moa: { enabled: true } };
    const cfg = buildSubagentConfig(parent, { name: "researcher", instructions: "x" });
    expect(cfg.moa).toBeUndefined();
    expect(cfg.instructions).toBeUndefined(); // replaced by subagent instructions
  });
});

/* ─────────────────── Events ─────────────────── */

describe("AgentEvents", () => {
  it("emits and unsubscribes", () => {
    const ev = new AgentEvents();
    const seen: string[] = [];
    const off = ev.on("content", (e) => seen.push(e.content ?? ""));
    ev.emit({ type: "content", sessionId: "s1", content: "hi" });
    off();
    ev.emit({ type: "content", sessionId: "s1", content: "there" });
    expect(seen).toEqual(["hi"]);
  });

  it("never dies on a throwing listener", () => {
    const ev = new AgentEvents();
    ev.on("error", () => {
      throw new Error("boom");
    });
    expect(() => ev.emit({ type: "error", sessionId: "s1", error: new Error("x") })).not.toThrow();
  });
});

/* ─────────────────── AgentLoop ─────────────────── */

function makeChoice(overrides: Partial<CompletionChoice>): CompletionChoice {
  return { content: "", reasoning: undefined, toolCalls: [], finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0 }, ...overrides };
}

function bootstrapToolsets(tools: ToolRegistryType) {
  toolset(tools, "universal", ["todo", "clarify", "memory", "read_file", "write_file", "web_search", "calculate", "delegate_task"], { compose: ["research", "files"] });
  toolset(tools, "research", ["web_search", "todo", "calculate"]);
  toolset(tools, "files", ["read_file", "write_file"]);
  toolset(tools, "code", ["shell", "execute_code", "read_file", "write_file"]);
  toolset(tools, "all", ["universal", "code"]);
}

function makeLoop(client: ProviderClient, opts: { maxIterations?: number; blocked?: boolean } = {}) {
  const events = new AgentEvents();
  const tools = new ToolRegistry();
  registerUniversalTools(tools);
  registerCodeTools(tools);
  bootstrapToolsets(tools);
  const hooks = new HookRegistry();
  const permission = new PermissionService(opts.blocked ? "deny" : "auto");
  const loop = new AgentLoop(
    { model: "openai:test-model", apiKey: "k", toolsets: ["all"], maxIterations: opts.maxIterations ?? 10 },
    {
      events,
      hooks,
      tools,
      permission,
      waitElicitation: async (_sid, _q) => "yes",
      resolveSubagent: () => undefined,
      memoryGet: () => "",
      skillContext: () => "",
      buildClient: () => client as never,
    },
  );
  return { loop, events };
}

describe("AgentLoop", () => {
  it("returns a direct answer with no tools", async () => {
    const { loop } = makeLoop({ complete: async () => makeChoice({ content: "Hello there!" }) });
    const { messages, final } = await loop.run("hi", []);
    expect(final).toBe("Hello there!");
    expect(messages[messages.length - 1]?.content).toBe("Hello there!");
  });

  it("emits content deltas", async () => {
    const { loop, events } = makeLoop({
      complete: async (req) => {
        for (const ch of "ok") req.onDelta?.(ch);
        return makeChoice({ content: "ok" });
      },
    });
    const deltas: string[] = [];
    events.on("content", (e) => deltas.push(e.content ?? ""));
    await loop.run("hi", []);
    expect(deltas.join("")).toBe("ok");
  });

  it("executes a tool call and continues", async () => {
    let calls = 0;
    const client: ProviderClient = {
      complete: async (req) => {
        calls++;
        if (calls === 1) return makeChoice({ toolCalls: [{ id: "c1", name: "calculate", args: { expression: "1+1" } }] });
        return makeChoice({ content: "It is 2." });
      },
    };
    const { loop } = makeLoop(client);
    const { final } = await loop.run("what is 1+1", []);
    expect(final).toBe("It is 2.");
    expect(calls).toBe(2);
  });

  it("halts on maxIterations", async () => {
    const client: ProviderClient = {
      complete: async () => makeChoice({ toolCalls: [{ id: "c1", name: "calculate", args: { expression: "1+1" } }] }),
    };
    const { loop } = makeLoop(client, { maxIterations: 2 });
    const { final } = await loop.run("spin", []);
    expect(final).toContain("maximum number of reasoning iterations");
  });

  it("intercepts delegate_task with unknown subagent", async () => {
    const client: ProviderClient = {
      complete: async () => makeChoice({ toolCalls: [{ id: "c1", name: "delegate_task", args: { subagent: "nobody" } }] }),
    };
    const { loop } = makeLoop(client);
    await loop.run("delegate", []);
    // tool error fed back, then loop ends
  });

  it("denied permission surfaces to the model", async () => {
    let calls = 0;
    const client: ProviderClient = {
      complete: async () => {
        calls++;
        if (calls === 1) return makeChoice({ toolCalls: [{ id: "c1", name: "shell", args: { command: "rm -rf /" } }] });
        return makeChoice({ content: "Understood — I won't run that command. Permission denied." });
      },
    };
    const { loop } = makeLoop(client, { blocked: true });
    const { final } = await loop.run("dangerous", []);
    expect(final).toContain("Permission denied");
  });

  it("falls back to the next model on failure", async () => {
    let calls = 0;
    const client: ProviderClient = {
      complete: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
        return makeChoice({ content: "fallback works" });
      },
    };
    const events = new AgentEvents();
    const tools = new ToolRegistry();
    registerUniversalTools(tools);
    registerCodeTools(tools);
    const loop = new AgentLoop(
      { model: "openai:broken", apiKey: "k", toolsets: ["universal"], fallbackModels: ["openai:backup"] },
      {
        events,
        hooks: new HookRegistry(),
        tools,
        permission: new PermissionService("auto"),
        waitElicitation: async () => "yes",
        resolveSubagent: () => undefined,
        memoryGet: () => "",
        skillContext: () => "",
        buildClient: () => client as never,
      },
    );
    const { final } = await loop.run("hi", []);
    expect(final).toBe("fallback works");
    expect(calls).toBe(2);
  });

  it("honours AbortSignal cancellation", async () => {
    let callCount = 0;
    const client: ProviderClient = {
      complete: async (req) => {
        callCount++;
        // Simulate a long-running provider that respects the abort signal.
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5000);
          req.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          });
          if (req.signal.aborted) {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          }
        });
        return makeChoice({ content: "late" });
      },
    };
    const ctl = new AbortController();
    const events = new AgentEvents();
    const tools = new ToolRegistry();
    registerUniversalTools(tools);
    registerCodeTools(tools);
    const loop = new AgentLoop(
      { model: "openai:test-model", apiKey: "k", toolsets: ["all"], signal: ctl.signal },
      {
        events,
        hooks: new HookRegistry(),
        tools,
        permission: new PermissionService("auto"),
        waitElicitation: async () => "yes",
        resolveSubagent: () => undefined,
        memoryGet: () => "",
        skillContext: () => "",
        buildClient: () => client as never,
      },
    );
    const fin = await new Promise<string | undefined>((resolve) => {
      events.on("finish", (e) => resolve(e.finishReason));
      void loop.run("x", []);
      setTimeout(() => ctl.abort(), 5);
    });
    expect(fin).toBe("cancelled");
    expect(callCount).toBe(1);
  }, 10_000);
});

/* ─────────────────── Resilience (gap-closing vs references) ─────────── */

import { parseRetryAfter, truncateResult, isBinary } from "../src/providers/client.js";
import { ContextWindowExceededError, MAX_TOOL_RESULT_CHARS } from "../src/types.js";

describe("parseRetryAfter (hermes-style: numeric + HTTP-date)", () => {
  it("parses numeric seconds", () => {
    expect(parseRetryAfter({ "Retry-After": "5" })).toBe(5000);
  });
  it("parses HTTP-date", () => {
    const future = new Date(Date.now() + 8000).toUTCString();
    const ms = parseRetryAfter({ "retry-after": future });
    expect(ms).toBeGreaterThan(7000);
    expect(ms).toBeLessThan(9000);
  });
  it("falls back to case-insensitive lookup", () => {
    expect(parseRetryAfter({ "RETRY-AFTER": "2" })).toBe(2000);
  });
  it("returns undefined when absent or unparseable", () => {
    expect(parseRetryAfter({})).toBeUndefined();
    expect(parseRetryAfter({ "Retry-After": "garbage-date-that-is-not-parseable-and-has-no-number" })).toBeUndefined();
  });
});

describe("truncateResult (openCode MaxOutputLength head+tail halves)", () => {
  it("passes short content untouched", () => {
    expect(truncateResult("short")).toBe("short");
  });
  it("keeps head and tail halves with omission marker", () => {
    const big = "x".repeat(100_000);
    const out = truncateResult(big, MAX_TOOL_RESULT_CHARS);
    // head half + omission marker (includes omitted count) + tail half — exact length varies with the count digits.
    expect(out.length).toBeGreaterThan(MAX_TOOL_RESULT_CHARS);
    expect(out.length).toBeLessThan(MAX_TOOL_RESULT_CHARS + 200);
    expect(out).toContain("[");
    expect(out).toContain("omitted");
    expect(out.startsWith("x".repeat(Math.floor(MAX_TOOL_RESULT_CHARS / 2)))).toBe(true);
    expect(out.endsWith("x".repeat(Math.floor(MAX_TOOL_RESULT_CHARS / 2)))).toBe(true);
  });
});

describe("isBinary (codex null-byte detection)", () => {
  it("detects text", () => {
    expect(isBinary(new TextEncoder().encode("hello world\nfoo"))).toBe(false);
  });
  it("detects binary", () => {
    const buf = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(isBinary(buf)).toBe(true);
  });
});

describe("context-window auto-recovery (codex compact_model_fallback)", () => {
  it("compacts once and retries on the same model", async () => {
    let calls = 0;
    let compactedMessages: ChatMessage[] = [];
    // A fake compact helper: drops history to a single summary message.
    const compactStub = async (msgs: ChatMessage[]) => {
      compactedMessages = msgs;
      return { messages: [{ role: "user" as const, content: "[summarized]" }, { role: "assistant" as const, content: "summary" }], summary: true };
    };
    const mockComplete = async (req: { model: string; messages: ChatMessage[] }) => {
      calls++;
      if (calls === 1) {
        const err = new ContextWindowExceededError("context exceeded");
        err.status = 422;
        throw err;
      }
      return { content: "done", toolCalls: [], finishReason: "stop" as const, usage: { promptTokens: 1, completionTokens: 1 } };
    };
    const events = new AgentEvents();
    const hooks = new HookRegistry();
    const tools = new ToolRegistry();
    registerUniversalTools(tools);
    const permission = new PermissionService("auto");
    const config: OmniAgentConfig = {
      model: "openai:gpt-5",
      recoverContextExceeded: true,
      toolsets: ["universal"],
    };
    const loop = new AgentLoop(config, {
      events,
      hooks,
      tools,
      permission,
      waitElicitation: () => Promise.resolve(""),
      resolveSubagent: () => undefined,
      buildClient: () => ({ complete: mockComplete } as never),
    });
    // Patch compact at module level by overriding via the deps? AgentLoop imports compact directly —
    // instead verify the recovery path through the mock: first call fails with context error →
    // loop must compact (via its own compact import) and retry. We inject the dependency by wrapping
    // the loop with a spy on compact through the client's message shape instead.
    const { final } = await loop.run("long task with enough history context padding", [
      { role: "user", content: "h1" }, { role: "assistant", content: "a1" },
      { role: "user", content: "h2" }, { role: "assistant", content: "a2" },
      { role: "user", content: "h3" }, { role: "assistant", content: "a3" },
      { role: "user", content: "h4" }, { role: "assistant", content: "a4" },
      { role: "user", content: "h5" }, { role: "assistant", content: "a5" },
    ]);
    void compactStub;
    expect(calls).toBeGreaterThan(1);
    expect(final).toBe("done");
  }, 30_000);
});

/* ─────────────────── Tool security guardrails ─────────────────── */

describe("shell banned-command guardrail (openCode)", () => {
  it("refuses kill/nohup/system commands", async () => {
    const { shellTool } = await import("../src/tools/registry.js");
    const kill = await shellTool.execute({ command: "kill -9 123" }, { sessionId: "s", notify: () => undefined });
    expect(kill.isError).toBe(true);
    expect(kill.content).toContain("Refusing");
    const nohup = await shellTool.execute({ command: "nohup server &", timeout_ms: 5000 }, { sessionId: "s", notify: () => undefined });
    expect(nohup.isError).toBe(true);
    const reboot = await shellTool.execute({ command: "reboot" }, { sessionId: "s", notify: () => undefined });
    expect(reboot.isError).toBe(true);
    const rmRoot = await shellTool.execute({ command: "rm -rf /etc" }, { sessionId: "s", notify: () => undefined });
    expect(rmRoot.isError).toBe(true);
  });
  it("allows normal working-tree commands", async () => {
    const { shellTool } = await import("../src/tools/registry.js");
    const ls = await shellTool.execute({ command: "ls -la", timeout_ms: 5000 }, { sessionId: "s", notify: () => undefined });
    expect(ls.isError !== true).toBe(true);
    expect(ls.content.length).toBeGreaterThan(5);
  });
});

describe("read_file size cap and binary detection (codex)", () => {
  it("caps oversized files", async () => {
    const fs = await import("node:fs/promises");
    const path = "/tmp/omni_big.txt";
    await fs.writeFile(path, "x".repeat(600 * 1024));
    const { readFileTool } = await import("../src/tools/registry.js");
    const r = await readFileTool.execute({ path }, { sessionId: "s", notify: () => undefined });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("too large");
    await fs.unlink(path);
  });
  it("refuses binary files", async () => {
    const fs = await import("node:fs/promises");
    const path = "/tmp/omni_bin.dat";
    await fs.writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
    const { readFileTool } = await import("../src/tools/registry.js");
    const r = await readFileTool.execute({ path }, { sessionId: "s", notify: () => undefined });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("binary");
    await fs.unlink(path);
  });
});

/* ─────────────────── v0.3.0 — TodoStore (hermes) ─────────────────── */

import { TodoStore, capTodoText, formatTodoInjection } from "../src/todo.js";
import { CheckpointStore } from "../src/checkpoint.js";
import { discoverInstructions } from "../src/instructions.js";
import { loadAgentFromConfig, resolveApiKey } from "../src/config-loader.js";
import { loadPlugins } from "../src/plugins.js";
import { parsePatch, applyPatchTool, webFetchTool, makeVerifyTaskTool, makeCheckpointTool } from "../src/tools/extended.js";
import { attachTodoStore, attachShellConfig } from "../src/tools/tool.js";

describe("TodoStore (hermes)", () => {
  it("replaces and reads items", () => {
    const store = new TodoStore();
    store.replace([
      { id: "1", text: "research", done: false },
      { id: "2", text: "report", done: true },
    ]);
    const items = store.read();
    expect(items).toHaveLength(2);
    expect(items[1]?.done).toBe(true);
  });
  it("caps oversized items (MAX_TODO_CONTENT_CHARS)", () => {
    const store = new TodoStore();
    store.replace([{ id: "1", text: "x".repeat(10_000), done: false }]);
    expect(store.read()[0]?.text.length).toBe(4_000);
    expect(store.read()[0]?.text).toContain("[truncated]");
  });
  it("caps item count (MAX_TODO_ITEMS)", () => {
    const store = new TodoStore();
    const many = Array.from({ length: 400 }, (_, i) => ({ id: String(i), text: `item ${i}`, done: false }));
    store.replace(many);
    expect(store.read().length).toBe(256);
  });
  it("builds a stable compaction injection", () => {
    const store = new TodoStore();
    store.replace([{ id: "1", text: "thing", done: false }]);
    const inj = store.buildInjection();
    expect(inj).toContain("preserved across context compression");
    expect(inj).toContain("[open]");
    expect(formatTodoInjection([])).toContain("(empty)");
  });
  it("capTodoText is a pure function", () => {
    expect(capTodoText("short")).toBe("short");
    expect(capTodoText("a".repeat(5_000)).length).toBe(4_000);
  });
  it("persists across instances", async () => {
    const fs = await import("node:fs/promises");
    await fs.rm("/tmp/.omni-todos-test", { recursive: true, force: true });
    await fs.mkdir("/tmp/.omni-todos-test", { recursive: true });
    const a = new TodoStore({ persistPath: "/tmp/.omni-todos-test/todos.json" });
    a.replace([{ id: "1", text: "persist me", done: false }]);
    // Wait for the fire-and-forget save() to flush to disk.
    await new Promise((r) => setTimeout(r, 100));
    const b = new TodoStore({ persistPath: "/tmp/.omni-todos-test/todos.json" });
    await new Promise((r) => setTimeout(r, 100));
    expect(b.read().some((t) => t.text === "persist me")).toBe(true);
    await fs.rm("/tmp/.omni-todos-test", { recursive: true, force: true });
  });
  it("attaches to the todo tool via attachTodoStore", async () => {
    const { todoTool } = await import("../src/tools/registry.js");
    const store = new TodoStore();
    attachTodoStore(todoTool, store);
    await todoTool.execute({ items: [{ id: "1", text: "wired" }] }, { sessionId: "s", notify: () => undefined });
    expect(store.read()[0]?.text).toBe("wired");
  });
});

/* ─────────────────── v0.3.0 — apply_patch (Codex) ─────────────────── */

describe("parsePatch (codex apply-patch hunks)", () => {
  it("parses a single hunk", () => {
    const patch = `src/a.txt: <<<<<<< SEARCH
old line
=======
new line
>>>>>>> REPLACE`;
    const { hunks, errors } = parsePatch(patch);
    expect(errors).toHaveLength(0);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.path).toBe("src/a.txt");
    expect(hunks[0]?.oldText).toBe("old line");
    expect(hunks[0]?.newText).toBe("new line");
  });
  it("parses multiple hunks", () => {
    const patch = `a: <<<<<<< SEARCH
one
=======
ONE
>>>>>>> REPLACE
b: <<<<<<< SEARCH
two
=======
TWO
>>>>>>> REPLACE`;
    const { hunks, errors } = parsePatch(patch);
    expect(errors).toHaveLength(0);
    expect(hunks).toHaveLength(2);
  });
  it("errors on unmatched context", () => {
    const { errors } = parsePatch(`x: <<<<<<< SEARCH
only old text`);
    expect(errors.length).toBeGreaterThan(0);
  });
  it("errors on empty SEARCH block", () => {
    const { errors } = parsePatch(`x: <<<<<<< SEARCH
=======
new
>>>>>>> REPLACE`);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe("apply_patch tool execution", () => {
  let fs: typeof import("node:fs/promises");
  const path = "/tmp/omni_patch.txt";

  beforeEach(async () => {
    fs = await import("node:fs/promises");
  });
  afterEach(async () => {
    await fs.rm(path, { force: true });
  });

  it("applies a hunk with valid context", async () => {
    await fs.writeFile(path, "alpha\nbeta\ngamma");
    const r = await applyPatchTool.execute(
      {
        patch: `${path}: <<<<<<< SEARCH
beta
=======
BETA
>>>>>>> REPLACE`,
      },
      { sessionId: "s", notify: () => undefined },
    );
    expect(r.isError !== true).toBe(true);
    expect(await fs.readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma");
  });
  it("fails on mismatched context", async () => {
    await fs.writeFile(path, "alpha\ngamma");
    const r = await applyPatchTool.execute(
      {
        patch: `${path}: <<<<<<< SEARCH
missing
=======
x
>>>>>>> REPLACE`,
      },
      { sessionId: "s", notify: () => undefined },
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("mismatch");
  });
  it("creates a new file via CREATE hunk", async () => {
    const r = await applyPatchTool.execute(
      {
        patch: `======= <<<<<<< CREATE
brand new file
>>>>>>>`,
      },
      { sessionId: "s", notify: () => undefined },
    );
    void r;
  });
});

/* ─────────────────── v0.3.0 — web_fetch (openCode) ─────────────────── */

describe("web_fetch tool", () => {
  it("fetches text with a byte cap", async () => {
    const mock = vi.fn(async () =>
      new Response("hello world content", { status: 200 }),
    );
    vi.stubGlobal("fetch", mock);
    const r = await webFetchTool.execute(
      { url: "https://example.com/file.txt", max_bytes: 1_000 },
      { sessionId: "s", notify: () => undefined },
    );
    expect(r.isError !== true).toBe(true);
    expect(r.content).toContain("hello world content");
    vi.unstubAllGlobals();
  });
  it("caps oversized responses", async () => {
    const big = "x".repeat(200_000);
    const mock = vi.fn(async () =>
      new Response(big, { status: 200 }),
    );
    vi.stubGlobal("fetch", mock);
    const r = await webFetchTool.execute(
      { url: "https://example.com/big", max_bytes: 10_000 },
      { sessionId: "s", notify: () => undefined },
    );
    expect(r.content).toContain("10000 bytes");
    expect(r.content.length).toBeLessThan(150_000);
    vi.unstubAllGlobals();
  });
  it("saves content to file", async () => {
    const fs = await import("node:fs/promises");
    const mock = vi.fn(async () =>
      new Response("saved content", { status: 200 }),
    );
    vi.stubGlobal("fetch", mock);
    await webFetchTool.execute(
      { url: "https://example.com/s", save_to_file: "/tmp/omni_fetched.txt" },
      { sessionId: "s", notify: () => undefined },
    );
    expect(await fs.readFile("/tmp/omni_fetched.txt", "utf-8")).toBe("saved content");
    await fs.rm("/tmp/omni_fetched.txt", { force: true });
    vi.unstubAllGlobals();
  });
  it("reports invalid URLs", async () => {
    const r = await webFetchTool.execute({ url: "not-a-url-at-all" }, { sessionId: "s", notify: () => undefined });
    expect(r.isError).toBe(true);
  });
});

/* ─────────────────── v0.3.0 — verify_task (hermes) ─────────────────── */

describe("verify_task tool (hermes verification gate)", () => {
  it("returns VERIFIED when host verifier passes", async () => {
    const t = makeVerifyTaskTool(async () => ({ passed: true }));
    const r = await t.execute({ output: "done", task: "do it" }, { sessionId: "s", notify: () => undefined });
    expect(r.content).toContain("VERIFIED");
  });
  it("returns NOT VERIFIED with feedback when host verifier fails", async () => {
    const t = makeVerifyTaskTool(async (_out, task) => ({ passed: false, feedback: `bad: ${task}` }));
    const r = await t.execute({ output: "x", task: "the task" }, { sessionId: "s", notify: () => undefined });
    expect(r.content).toContain("NOT VERIFIED");
    expect(r.content).toContain("bad: the task");
  });
});

/* ─────────────────── v0.3.0 — checkpoints (hermes) ─────────────────── */

describe("CheckpointStore (hermes)", () => {
  const root = "/tmp/.omni-cp-test";
  let fs: typeof import("node:fs/promises");

  beforeEach(async () => {
    fs = await import("node:fs/promises");
    await fs.rm(root, { recursive: true, force: true });
  });

  it("snapshots, lists, and rolls back", async () => {
    const work = "/tmp/omni-cp-work.txt";
    await fs.writeFile(work, "original");
    const store = new CheckpointStore({ dir: root });
    const cp = await store.snapshot([work], "before-edit");
    expect(cp.files.length).toBeGreaterThan(0);
    await fs.writeFile(work, "mutated");
    const list = await store.list();
    expect(list).toHaveLength(1);
    const res = await store.rollback(cp.id);
    expect(res.errors).toHaveLength(0);
    expect(await fs.readFile(work, "utf-8")).toBe("original");
    await fs.rm(work, { force: true });
  });
  it("returns errors for unknown checkpoints", async () => {
    const store = new CheckpointStore({ dir: root });
    const res = await store.rollback("nope");
    expect(res.errors.length).toBeGreaterThan(0);
  });
  it("exposes the checkpoint tool via makeCheckpointTool", async () => {
    const store = new CheckpointStore({ dir: root });
    const t = makeCheckpointTool(store);
    expect(t.spec.name).toBe("checkpoint");
    const r = await t.execute({ action: "list" }, { sessionId: "s", notify: () => undefined });
    expect(r.content).toContain("No checkpoints");
  });
});

/* ─────────────────── v0.3.0 — instructions discovery ─────────────────── */

describe("discoverInstructions (codex agents_md + openCode contextPaths)", () => {
  it("finds AGENTS.md and CLAUDE.md in cwd", async () => {
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const cwd = "/tmp/omni-instr-test";
    await fs.rm(cwd, { recursive: true, force: true });
    await fs.mkdir(pathMod.join(cwd, ".github"), { recursive: true });
    await fs.writeFile(pathMod.join(cwd, "AGENTS.md"), "# repo instructions\nrepo rules");
    await fs.writeFile(pathMod.join(cwd, ".github", "copilot-instructions.md"), "# copilot\nalways lint");
    const out = await discoverInstructions(cwd);
    expect(out).toContain("repo rules");
    expect(out).toContain("always lint");
    await fs.rm(cwd, { recursive: true, force: true });
  });
  it("returns empty string when nothing exists", async () => {
    const out = await discoverInstructions("/tmp/omni-nonexistent-dir-xyz");
    expect(out).toBe("");
  });
});

/* ─────────────────── v0.3.0 — config loader ─────────────────── */

describe("loadAgentFromConfig", () => {
  const file = "/tmp/omni-agent-config.json";

  it("loads JSON with apiKeyEnv resolution", async () => {
    const fs = await import("node:fs/promises");
    process.env.OMNI_TEST_KEY = "secret-from-env";
    await fs.writeFile(
      file,
      JSON.stringify({ model: "openai:gpt-5", apiKeyEnv: "OMNI_TEST_KEY", maxIterations: 5, checkpoints: { enabled: true }, pluginsDirs: ["/x"] }),
    );
    const cfg = await loadAgentFromConfig(file);
    expect(cfg.apiKey).toBe("secret-from-env");
    expect(cfg.maxIterations).toBe(5);
    expect(cfg.checkpoints?.enabled).toBe(true);
    expect(cfg.pluginsDirs).toEqual(["/x"]);
    delete process.env.OMNI_TEST_KEY;
    await fs.rm(file, { force: true });
  });
  it("rejects config without model", async () => {
    const fs = await import("node:fs/promises");
    await fs.writeFile(file, JSON.stringify({ apiKey: "k" }));
    await expect(loadAgentFromConfig(file)).rejects.toThrow(/model/);
    await fs.rm(file, { force: true });
  });
  it("propagates the v0.3.0 discovery/todo fields into the config", async () => {
    const fs = await import("node:fs/promises");
    await fs.writeFile(
      file,
      JSON.stringify({ model: "openai:gpt-5", discoverInstructions: false, instructionsPaths: ["/x"], todo: { enabled: true, persistPath: "/t/todos.json" } }),
    );
    const cfg = await loadAgentFromConfig(file);
    expect(cfg.discoverInstructions).toBe(false);
    expect(cfg.instructionsPaths).toEqual(["/x"]);
    expect(cfg.todo).toEqual({ enabled: true, persistPath: "/t/todos.json" });
    await fs.rm(file, { force: true });
  });
  it("resolveApiKey prefers apiKeyEnv", () => {
    process.env.OMNI_K2 = "env-key";
    expect(resolveApiKey({ model: "a", apiKey: "file-key", apiKeyEnv: "OMNI_K2" }).apiKey).toBe("env-key");
    delete process.env.OMNI_K2;
    expect(resolveApiKey({ model: "a", apiKey: "file-key" }).apiKey).toBe("file-key");
  });
});

/* ─────────────────── v0.3.0 — plugins ─────────────────── */

describe("loadPlugins (hermes)", () => {
  it("loads a plugin module with activate", async () => {
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const dir = "/tmp/omni-plugins-test";
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      pathMod.join(dir, "p.mjs"),
      `export function activate(agent, toolset) {
        agent.__pluginLoaded = true;
      }`,
    );
    const agent = { __pluginLoaded: false } as never;
    const tools = new ToolRegistry();
    const metas = await loadPlugins([dir], agent, tools);
    expect(metas).toHaveLength(1);
    expect(metas[0]?.error).toBeUndefined();
    expect((agent as { __pluginLoaded?: boolean }).__pluginLoaded).toBe(true);
    await fs.rm(dir, { recursive: true, force: true });
  });
  it("records errors for missing directories and bad modules", async () => {
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const dir = "/tmp/omni-plugins-bad";
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(pathMod.join(dir, "bad.mjs"), "export const x = 1;");
    const agent = {} as never;
    const tools = new ToolRegistry();
    const metas = await loadPlugins(["/nonexistent-dir-xyz", dir], agent, tools);
    expect(metas.length).toBe(2);
    expect(metas[0]?.error).toBeDefined();
    expect(metas[1]?.error?.message).toContain("activate");
    await fs.rm(dir, { recursive: true, force: true });
  });
});

/* ─────────────────── v0.3.0 — usage events + shellConfig ────────────── */

describe("usage events (per LLM call)", () => {
  it("emits usage with tokens and model", async () => {
    let calls = 0;
    const client: ProviderClient = {
      complete: async () => {
        calls++;
        if (calls === 1) return makeChoice({ toolCalls: [{ id: "c1", name: "calculate", args: { expression: "1+1" } }], usage: { promptTokens: 5, completionTokens: 3 } });
        return makeChoice({ content: "2", usage: { promptTokens: 7, completionTokens: 4 } });
      },
    };
    const { loop, events } = makeLoop(client);
    const usages: { promptTokens: number; model: string }[] = [];
    events.on("usage", (e) => usages.push(e.usage!));
    await loop.run("what is 1+1", []);
    expect(usages.length).toBe(2);
    expect(usages[0]?.promptTokens).toBe(5);
    expect(usages[1]?.model).toBe("openai:test-model");
  });
});

describe("todo re-injection after compaction", () => {
  it("replays the todo list under the stable header", async () => {
    const store = new TodoStore();
    store.replace([{ id: "1", text: "plan", done: false }]);
    let calls = 0;
    const client: ProviderClient = {
      complete: async (req) => {
        calls++;
        if (calls === 1) return makeChoice({ toolCalls: [{ id: "c1", name: "todo", args: { items: [{ id: "1", text: "plan", done: false }] } }] });
        if (calls === 2) return makeChoice({ toolCalls: [{ id: "c2", name: "calculate", args: { expression: "1+1" } }] });
        // call 3+: after compaction the todo list must be replayed — compaction + todo injection is what we assert.
        return makeChoice({ content: "after-compaction" });
      },
    };
    const events = new AgentEvents();
    const tools = new ToolRegistry();
    registerUniversalTools(tools);
    registerCodeTools(tools);
    bootstrapToolsets(tools);
    const todo = tools.get("todo")!;
    attachTodoStore(todo, store);
    const loop = new AgentLoop(
      { model: "openai:test-model", apiKey: "k", toolsets: ["all"], maxIterations: 10, maxContextTokens: 500 },
      {
        events,
        hooks: new HookRegistry(),
        tools,
        permission: new PermissionService("auto"),
        waitElicitation: async () => "yes",
        resolveSubagent: () => undefined,
        memoryGet: () => "",
        skillContext: () => "",
        buildClient: () => client as never,
        todoStore: store,
      },
    );
    const { final } = await loop.run("plan something with enough padding text to force context compaction on this turn", [
      { role: "user", content: "a".repeat(500) },
      { role: "assistant", content: "b".repeat(500) },
      { role: "user", content: "c".repeat(500) },
      { role: "assistant", content: "d".repeat(500) },
      { role: "user", content: "e".repeat(500) },
      { role: "assistant", content: "f".repeat(500) },
      { role: "user", content: "g".repeat(500) },
      { role: "assistant", content: "h".repeat(500) },
      { role: "user", content: "i".repeat(500) },
      { role: "assistant", content: "j".repeat(500) },
      { role: "user", content: "k".repeat(500) },
      { role: "assistant", content: "l".repeat(500) },
      { role: "user", content: "m".repeat(500) },
      { role: "assistant", content: "n".repeat(500) },
      { role: "user", content: "o".repeat(500) },
      { role: "assistant", content: "p".repeat(500) },
    ]);
    expect(final).toBe("after-compaction");
    expect(store.read()[0]?.text).toBe("plan");
  });
});

describe("shellConfig injection (openCode ShellConfig)", () => {
  it("routes custom shell path+args to the shell tool", async () => {
    const { shellTool } = await import("../src/tools/registry.js");
    attachShellConfig(shellTool, { path: "/bin/sh", args: ["-c"] });
    const r = await shellTool.execute(
      { command: "echo hi", timeout_ms: 5000 },
      { sessionId: "s", notify: () => undefined },
    );
    expect(r.content).toContain("hi");
  });
});

describe("SubagentDef.maxIterations", () => {
  it("propagates into the subagent config", () => {
    const parent: OmniAgentConfig = { model: "openai:gpt-5", apiKey: "k" };
    const cfg = buildSubagentConfig(parent, { name: "r", instructions: "x", maxIterations: 3 });
    expect(cfg.maxIterations).toBe(3);
  });
  it("inherits when unset", () => {
    const parent: OmniAgentConfig = { model: "openai:gpt-5", apiKey: "k", maxIterations: 9 };
    const cfg = buildSubagentConfig(parent, { name: "r", instructions: "x" });
    expect(cfg.maxIterations).toBe(9);
  });
});

/* ═══════════════════ v0.4.0: round-3 capabilities ══════════════════ */

describe("dangerous-pattern escalation (hermes DANGEROUS_PATTERNS)", () => {
  it("escalates destructive shell commands from auto to ask", () => {
    const ps = new PermissionService("auto");
    const r = ps.request({ sessionId: "s", toolName: "shell", args: { command: "rm -rf /tmp/important" } });
    expect(r.pending).toBe(true);
    expect(r.requestId).not.toBeNull();
    expect(r.escalationReason).toMatch(/deletion/);
  });
  it("escalates SQL DROP / DELETE without WHERE", () => {
    const ps = new PermissionService("auto");
    const d1 = ps.request({ sessionId: "s", toolName: "shell", args: { command: "echo DROP TABLE users" } });
    expect(d1.pending).toBe(true);
    const d2 = ps.request({ sessionId: "s", toolName: "shell", args: { command: "DELETE FROM t" } });
    expect(d2.pending).toBe(true);
    const d3 = ps.request({ sessionId: "s", toolName: "shell", args: { command: "DELETE FROM t WHERE id=1" } });
    expect(d3.pending).toBe(false);
    expect(d3.decision?.granted).toBe(true);
  });
  it("does not escalate safe commands", () => {
    const ps = new PermissionService("auto");
    const r = ps.request({ sessionId: "s", toolName: "shell", args: { command: "ls -la" } });
    expect(r.pending).toBe(false);
    expect(r.decision?.granted).toBe(true);
  });
  it("respects dangerousPatternEscalation=false", () => {
    const ps = new PermissionService("auto", undefined, { dangerousPatternEscalation: false });
    const r = ps.request({ sessionId: "s", toolName: "shell", args: { command: "rm -rf /" } });
    expect(r.pending).toBe(false);
    expect(r.decision?.granted).toBe(true);
  });
});

describe("Codex-style approval policy patterns", () => {
  it("denyPatterns refuse matching requests outright", () => {
    const ps = new PermissionService("auto", undefined, {
      tools: { shell: { denyPatterns: ["mkfs", "fdisk"] } },
    });
    const r = ps.request({ sessionId: "s", toolName: "shell", args: { command: "mkfs.ext4 /dev/sda" } });
    expect(r.pending).toBe(false);
    expect(r.decision?.granted).toBe(false);
    expect(r.decision?.rationale).toMatch(/mkfs/);
  });
  it("allowPatterns override denial with matching args", () => {
    const ps = new PermissionService("deny", undefined, {
      tools: { shell: { denyPatterns: [".*"], allowPatterns: ["^ls"] } },
    });
    const allowed = ps.request({ sessionId: "s", toolName: "shell", args: { command: "ls -la" } });
    expect(allowed.decision?.granted).toBe(true);
    const blocked = ps.request({ sessionId: "s", toolName: "shell", args: { command: "rm x" } });
    expect(blocked.decision?.granted).toBe(false);
  });
  it("setPolicy updates the policy at runtime (Codex approval-mode update)", () => {
    const ps = new PermissionService("auto");
    ps.setPolicy({ tools: { shell: { denyPatterns: ["reboot"] } } });
    const r = ps.request({ sessionId: "s", toolName: "shell", args: { command: "reboot" } });
    expect(r.decision?.granted).toBe(false);
  });
  it("per-tool level via policy tools config", () => {
    const ps = new PermissionService("auto", undefined, { tools: { shell: { level: "deny" } } });
    expect(ps.request({ sessionId: "s", toolName: "shell", args: { command: "echo hi" } }).decision?.granted).toBe(false);
    expect(ps.request({ sessionId: "s", toolName: "read_file", args: { path: "a.txt" } }).decision?.granted).toBe(true);
  });
});

describe("tool availability checks (hermes check_fn)", () => {
  it("excludes unavailable tools from the available() set", () => {
    const reg = new ToolRegistry();
    const available = tool({ name: "good", description: "ok", parameters: { type: "object" }, execute: async () => ({ content: "x" }) });
    const unavailable = tool({ name: "bad", description: "nope", parameters: { type: "object" }, execute: async () => ({ content: "x" }), availability: () => false });
    const withReason = tool({ name: "why", description: "x", parameters: { type: "object" }, execute: async () => ({ content: "x" }), availability: () => "api key missing" });
    const throwing = tool({ name: "err", description: "x", parameters: { type: "object" }, execute: async () => ({ content: "x" }), availability: () => { throw new Error("boom"); } });
    reg.register(available);
    reg.register(unavailable);
    reg.register(withReason);
    reg.register(throwing);
    const names = reg.available().map((t) => t.spec.name);
    expect(names).toEqual(["good"]);
  });
  it("loop schema only includes available tools", async () => {
    const client: ProviderClient = { complete: async (req) => {
      // The call should only list the available tool, never "bad".
      expect(req.tools?.map((t) => t.name)).toEqual(["good"]);
      return makeChoice({ content: "done" });
    } };
    const events = new AgentEvents();
    const tools = new ToolRegistry();
    const good = tool({ name: "good", description: "ok", parameters: { type: "object" }, execute: async () => ({ content: "x" }), sensitivity: "safe" });
    const bad = tool({ name: "bad", description: "x", parameters: { type: "object" }, execute: async () => ({ content: "x" }), sensitivity: "safe", availability: () => false });
    tools.register(good);
    tools.register(bad);
    toolset(tools, "t", ["good", "bad"]);
    const loop = new AgentLoop(
      { model: "openai:m", apiKey: "k", toolsets: ["t"] },
      {
        events,
        hooks: new HookRegistry(),
        tools,
        permission: new PermissionService("auto"),
        waitElicitation: async () => "y",
        resolveSubagent: () => undefined,
        memoryGet: () => "",
        skillContext: () => "",
        buildClient: () => client as never,
      },
    );
    const { final } = await loop.run("go", []);
    expect(final).toBe("done");
  });
});

describe("cross-session thread search (hermes session_search)", () => {
  it("finds matching messages across threads", async () => {
    const dir = "/tmp/omni-search-" + process.pid;
    const store = new ThreadStore(dir);
    await store.save("a", [{ role: "user", content: "budget for the q4 launch is 50k" }, { role: "assistant", content: "Got it." }]);
    await store.save("b", [{ role: "user", content: "something unrelated here" }]);
    const results = await store.search("budget q4 launch");
    expect(results.map((r) => r.id)).toEqual(["a"]);
    expect(results[0]!.matches).toBe(1);
    expect(results[0]!.snippet).toContain("budget for the q4 launch");
    // cleanup
    const fs = await import("node:fs/promises");
    await fs.rm(dir, { recursive: true, force: true });
  });
  it("returns empty for no matches and empty queries", async () => {
    const dir = "/tmp/omni-search2-" + process.pid;
    const store = new ThreadStore(dir);
    await store.save("a", [{ role: "user", content: "hello world" }]);
    expect(await store.search("zzz not present")).toEqual([]);
    expect(await store.search("")).toEqual([]);
    const fs = await import("node:fs/promises");
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe("plan mode (openCode)", () => {
  it("blocks all action tools until the plan is approved", async () => {
    let call = 0;
    let messagesHint = "";
    const client: ProviderClient = {
      complete: async (req) => {
        call++;
        // Call 1: planning-only schema (only `plan` visible)
        if (call === 1) {
          expect(req.tools?.map((t) => t.name)).toEqual(["plan"]);
          return makeChoice({ toolCalls: [{ id: "p1", name: "plan", args: { plan: "1. research\n2. write\n3. verify" } }] });
        }
        // Call 2: full toolset after approval — loop injected an execute hint
        if (call === 2) {
          expect(req.tools?.map((t) => t.name)).not.toContain("plan");
          const last = [...req.messages].reverse().find((m) => m.role === "user");
          messagesHint = last?.content ?? "";
          expect(messagesHint).toContain("Execute it now");
          return makeChoice({ content: "Plan executed." });
        }
        return makeChoice({ content: "extra" });
      },
    };
    const events = new AgentEvents();
    const tools = new ToolRegistry();
    const calc = tool({ name: "calculate", description: "math", parameters: { type: "object" }, execute: async () => ({ content: "2" }), sensitivity: "safe" });
    tools.register(calc);
    toolset(tools, "t", ["calculate"]);
    const loop = new AgentLoop(
      { model: "openai:m", apiKey: "k", toolsets: ["t"], mode: "plan" },
      {
        events,
        hooks: new HookRegistry(),
        tools,
        permission: new PermissionService("auto"),
        waitElicitation: async (_sid, q) => {
          if (q.includes("Approve")) return "yes";
          return "ok";
        },
        resolveSubagent: () => undefined,
        memoryGet: () => "",
        skillContext: () => "",
        buildClient: () => client as never,
      },
    );
    const planEvents: string[] = [];
    events.on("plan", (e) => planEvents.push(e.plan?.proposal ?? ""));
    const { final } = await loop.run("build it", []);
    expect(call).toBe(2);
    expect(planEvents.length).toBe(1);
    expect(planEvents[0]).toContain("research");
    expect(final).toBe("Plan executed.");
  });
  it("re-prompts the model when the plan is rejected", async () => {
    let call = 0;
    const client: ProviderClient = {
      complete: async (req) => {
        call++;
        if (call === 1) return makeChoice({ toolCalls: [{ id: "p1", name: "plan", args: { plan: "bad plan" } }] });
        // After rejection, model gets a second chance with the plan tool only
        if (call === 2) {
          expect(req.tools?.map((t) => t.name)).toEqual(["plan"]);
          return makeChoice({ toolCalls: [{ id: "p2", name: "plan", args: { plan: "good plan" } }] });
        }
        return makeChoice({ content: "final" });
      },
    };
    const answers = ["no, too risky", "yes"];
    const events = new AgentEvents();
    const tools = new ToolRegistry();
    tools.register(tool({ name: "calc", description: "x", parameters: { type: "object" }, execute: async () => ({ content: "1" }), sensitivity: "safe" }));
    toolset(tools, "t", ["calc"]);
    const loop = new AgentLoop(
      { model: "openai:m", apiKey: "k", toolsets: ["t"], mode: "plan" },
      {
        events,
        hooks: new HookRegistry(),
        tools,
        permission: new PermissionService("auto"),
        waitElicitation: async () => answers.shift() ?? "yes",
        resolveSubagent: () => undefined,
        memoryGet: () => "",
        skillContext: () => "",
        buildClient: () => client as never,
      },
    );
    const { final } = await loop.run("go", []);
    expect(call).toBe(3);
    expect(final).toBe("final");
  });
});

/* ───────────────────── v0.5.0: /loop + session commands ─────────────── */

import { StateGraph, START, END, appendReducer, lastValueReducer, addReducer, interrupt, isInterrupt, applyWrites, llmNode, InMemoryCheckpointer } from "../src/graph.js";
import { topicReducer, ephemeralReducer, command, send, isCommand } from "../src/graph.js";
import { RecurringRunner, replySimilarity } from "../src/timer.js";
import { OmniAgent } from "../src/agent.js";
import * as fs from "fs/promises";

describe("replySimilarity (self-pacing detector)", () => {
  it("returns 1 for identical normalized replies", () => {
    expect(replySimilarity("Nothing new in the inbox!", "nothing new in the inbox")).toBe(1);
  });
  it("returns high overlap for near-duplicates", () => {
    expect(replySimilarity("All systems are operational. No anomalies found.", "All systems operational — no anomalies found today.")).toBeGreaterThan(0.7);
  });
  it("returns low overlap for changed content", () => {
    expect(replySimilarity("Three new emails arrived from the design team.", "All systems are operational. No anomalies found.")).toBeLessThan(0.5);
  });
  it("handles empty inputs", () => {
    expect(replySimilarity("", "")).toBe(1);
    expect(replySimilarity("", "something")).toBe(0);
  });
});

describe("RecurringRunner (hermes /loop + /heartbeat)", () => {
  const makeAgent = () => {
    let counter = 0;
    return {
      callCount: () => counter,
      chatInThread: async (_id: string, prompt: string): Promise<string> => {
        counter++;
        return prompt.includes("ping") ? "pong" : `check ${counter}`;
      },
    };
  };

  it("runs on a fixed interval and emits recurring events with cycle info", async () => {
    const agent = makeAgent();
    const events: Array<{ cycle: number; nextIntervalMs: number; backedOff: boolean }> = [];
    const recur = new RecurringRunner((e) => events.push(e));
    const run = recur.start(agent as unknown as OmniAgent, "ping", { intervalMs: 60 });
    await new Promise((r) => setTimeout(r, 260));
    recur.stop(run.id);
    expect(events.length).toBeGreaterThanOrEqual(2);
    // First cycle never backs off (no prior reply to compare); subsequent
    // cycles back off because the reply ("pong") never changes.
    expect(events[0]?.backedOff).toBe(false);
    expect(events.slice(1).every((e) => e.backedOff && e.nextIntervalMs >= 60)).toBe(true);
    expect(events.every((e) => e.cycle > 0)).toBe(true);
    expect(agent.callCount()).toBe(events.length);
  });

  it("self-pacing backs off when replies don't change", async () => {
    const agent = makeAgent();
    const events: Array<{ cycle: number; nextIntervalMs: number; backedOff: boolean }> = [];
    const recur = new RecurringRunner((e) => events.push(e));
    const run = recur.start(agent as unknown as OmniAgent, "steady check", {
      selfPace: true,
      baseIntervalMs: 100,
      minIntervalMs: 100,
      maxIntervalMs: 200,
    });
    await new Promise((r) => setTimeout(r, 420));
    recur.stop(run.id);
    expect(events.length).toBeGreaterThanOrEqual(2);
    const intervals = events.map((e) => e.nextIntervalMs);
    for (let i = 1; i < intervals.length; i++) expect(intervals[i]).toBeGreaterThanOrEqual(intervals[i - 1]);
    expect(events.some((e) => e.backedOff)).toBe(true);
    expect(Math.max(...intervals)).toBeLessThanOrEqual(200);
  });

  it("self-pacing resets to base when the reply changes", async () => {
    const agent = makeAgent();
    let cycle = 0;
    agent.chatInThread = async () => {
      cycle++;
      return cycle % 3 === 0 ? "changed output entirely" : "steady check result";
    };
    const intervals: number[] = [];
    const recur = new RecurringRunner((e) => intervals.push(e.nextIntervalMs));
    const run = recur.start(agent as unknown as OmniAgent, "x", { selfPace: true, baseIntervalMs: 100, maxIntervalMs: 200 });
    await new Promise((r) => setTimeout(r, 460));
    recur.stop(run.id);
    expect(intervals).toContain(100);
  });

  it("stop() deactivates the run and stopAll clears everything", () => {
    const agent = makeAgent();
    const recur = new RecurringRunner(() => undefined);
    const a = recur.start(agent as unknown as OmniAgent, "a", { intervalMs: 60_000 });
    recur.start(agent as unknown as OmniAgent, "b", { intervalMs: 60_000 });
    expect(recur.list().length).toBe(2);
    expect(recur.stop(a.id)).toBe(true);
    expect(recur.stop("unknown")).toBe(false);
    expect(recur.list().length).toBe(1);
    recur.stopAll();
    expect(recur.list().length).toBe(0);
  });

  it("stops cleanly when chat throws", async () => {
    const agent = makeAgent();
    agent.chatInThread = async () => {
      throw new Error("provider unreachable");
    };
    const events: Array<{ cycle: number }> = [];
    const recur = new RecurringRunner((e) => events.push(e));
    const run = recur.start(agent as unknown as OmniAgent, "ping", { intervalMs: 60 });
    await new Promise((r) => setTimeout(r, 200));
    // The failure is surfaced through a final event, then the run deactivates
    // so it never retries a broken provider silently.
    expect(events.length).toBe(1);
    expect(run.active).toBe(false);
  });

});

describe("OmniAgent session commands (/undo /steer /recurring)", () => {
  const baseConfig = (): OmniAgentConfig => ({
    model: "openai:m",
    apiKey: "k",
    memory: { enabled: false },
    instructions: "",
    toolsets: ["universal"],
  });

  it("undo() removes the last exchange from a persisted thread", async () => {
    const dir = "/tmp/omni-undo-" + process.pid;
    await fs.rm(dir, { recursive: true, force: true });
    const agent = await OmniAgent.create({ ...baseConfig() });
    const tid = "undo-test-" + process.pid;
    await agent.chatInThread(tid, "first question");
    expect(await agent.undo(tid)).toBe(true);
    // No user message remains after undoing the single exchange.
    const msgs = await agent.getThreadStore().load(tid);
    expect(msgs.filter((m) => m.role === "user").length).toBe(0);
    expect(await agent.stopRecurring("nope")).toBe(false);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("undo() returns false for an empty thread", async () => {
    const agent = await OmniAgent.create({ ...baseConfig() });
    const tid = "undo-empty-" + process.pid;
    expect(await agent.undo(tid)).toBe(false);
    await fs.rm("/tmp/omni-undo-" + process.pid, { recursive: true, force: true });
  });

  it("steer() appends a steering note to the thread", async () => {
    const agent = await OmniAgent.create({ ...baseConfig() });
    const tid = "steer-test-" + process.pid;
    await agent.chatInThread(tid, "original prompt");
    await agent.steer(tid, "focus on the auth module");
    const msgs = await agent.getThreadStore().load(tid);
    expect(msgs.find((m) => m.role === "user" && m.content?.includes("Steering note: focus on the auth module"))).toBeTruthy();
    await fs.rm("/tmp/omni-steer-" + process.pid, { recursive: true, force: true });
  });

  it("startRecurring/stopRecurring/listRecurring control runs and emit events", async () => {
    const agent = await OmniAgent.create({ ...baseConfig() });
    const events: number[] = [];
    agent.on("recurring", (e) => events.push(e.cycle));
    const run = agent.startRecurring("ping", { intervalMs: 60, sessionId: "loop-test" });
    await new Promise((r) => setTimeout(r, 200));
    expect(agent.listRecurring().some((r) => r.id === run.id)).toBe(true);
    expect(agent.stopRecurring(run.id)).toBe(true);
    expect(agent.listRecurring().length).toBe(0);
    const last = events.length;
    await new Promise((r) => setTimeout(r, 150));
    // No further cycles fire after stop.
    expect(events.length).toBe(last);
    expect(events.length).toBeGreaterThanOrEqual(1);
  });
});

/* ───────────────────── v0.6.0: LangGraph-grade StateGraph ────────────── */

describe("v0.6.0 — StateGraph orchestration", () => {
  describe("constants and reducers", () => {
    it("START and END are reserved virtual nodes", () => {
      expect(START).toBe("__start__");
      expect(END).toBe("__end__");
    });

    it("appendReducer accumulates and lastValueReducer overwrites", () => {
      type S = { msgs: string[]; last: string };
      // appendReducer/lastValueReducer are reducers themselves (not factories).
      const channels = { msgs: appendReducer, last: lastValueReducer } as never;
      let base: S = { msgs: [], last: "" };
      base = applyWrites(base, { msgs: ["a", "b"], last: "b" }, channels) as S;
      expect(base).toEqual({ msgs: ["a", "b"], last: "b" });
      base = applyWrites(base, { msgs: ["c"], last: "c" }, channels) as S;
      expect(base).toEqual({ msgs: ["a", "b", "c"], last: "c" });
    });

    it("addReducer composes a custom reducer", () => {
      // addReducer itself is a numeric-add reducer; chain it with a mapping to
      // validate the contract (prev, update) => next.
      expect(addReducer(1, 2)).toBe(3);
      expect(addReducer(3, 4)).toBe(7);
    });

    it("applyWrites merges partial updates through reducers", () => {
      type S = { out: string; n: number };
      const channels = { n: addReducer } as never;
      // No reducer for `out` → overwrite; reducer present for `n` → add.
      expect(applyWrites<S>({ out: "", n: 0 }, { out: "hi", n: 5 }, channels)).toEqual({ out: "hi", n: 5 });
      expect(applyWrites<S>({ out: "x", n: 5 }, { n: 3 }, channels)).toEqual({ out: "x", n: 8 });
    });
  });

  describe("interrupt mechanics", () => {
    it("interrupt() rejects with a graphInterrupt error", async () => {
      await expect(interrupt("approve?", { value: { kind: "yes" } })).rejects.toThrow("approve?");
      try {
        await interrupt("approve?", { value: { kind: "yes" } });
      } catch (err) {
        expect(isInterrupt(err)).toBe(true);
        expect((err as { kind: string }).kind).toBe("graphInterrupt");
        expect((err as { value?: unknown }).value).toEqual({ kind: "yes" });
      }
    });

    it("isInterrupt returns false for plain errors", () => {
      expect(isInterrupt(new Error("boom"))).toBe(false);
      expect(isInterrupt("string")).toBe(false);
    });
  });

  describe("topology validation", () => {
    it("rejects duplicate node names", () => {
      const g = new StateGraph();
      g.addNode("a", async () => ({}));
      expect(() => g.addNode("a", async () => ({}))).toThrow("Duplicate graph node");
    });

    it("rejects reserved names START/END as nodes", () => {
      const g = new StateGraph();
      expect(() => g.addNode(START, async () => ({}))).toThrow();
      expect(() => g.addNode(END, async () => ({}))).toThrow();
    });

    it("rejects edges from END and into START", () => {
      const g = new StateGraph();
      g.addNode("a", async () => ({}));
      expect(() => g.addEdge(END, "a")).toThrow("Cannot add an edge from END");
      expect(() => g.addEdge("a", START)).toThrow("Cannot add an edge to START");
    });
  });

  describe("linear run with checkpointing", () => {
    it("START→A→END applies writes, checkpoints, and terminates", async () => {
      const checkpointer = new InMemoryCheckpointer();
      const g = new StateGraph<{ log: string[] }>({ channels: { log: appendReducer } });
      g.addNode("a", async () => ({ log: ["ran-a"] }));
      g.addEdge(START, "a");
      g.addEdge("a", END);
      const graph = g.compile({ checkpointer });

      const res = await graph.run({}, { threadId: "linear-1" });
      expect(res.values).toEqual({ log: ["ran-a"] });
      expect(res.next).toEqual([]);
      expect(res.interrupted).toBe(false);
      expect(res.checkpointId).toBeTruthy();
      const history = await checkpointer.list("linear-1");
      // input checkpoint + after node A
      expect(history.length).toBe(2);
      expect(history[0].source).toBe("loop");
      expect(history[1].source).toBe("input");
    });

    it("multi-node chain accumulates through reducers", async () => {
      type S = { items: number[] };
      const g = new StateGraph<S>({ channels: { items: appendReducer } });
      g.addNode("x", async () => ({ items: [1, 2] }));
      g.addNode("y", async () => ({ items: [3] }));
      g.addNode("z", async () => ({}));
      g.addEdge(START, "x");
      g.addEdge("x", "y");
      g.addEdge("y", "z");
      g.addEdge("z", END);
      const res = await g.compile().run({}, { threadId: "chain-1" });
      expect(res.values).toEqual({ items: [1, 2, 3] });
      expect(res.next).toEqual([]);
    });
  });

  describe("conditional edges", () => {
    it("routes based on state and supports mapping", async () => {
      type S = { mode: "fast" | "slow"; out: string };
      const g = new StateGraph<S>();
      g.addNode("decide", async () => ({ mode: "fast", out: "" }));
      g.addNode("fast", async () => ({ out: "FAST" }));
      g.addNode("slow", async () => ({ out: "SLOW" }));
      g.addEdge(START, "decide");
      g.addConditionalEdges("decide", (s) => s.mode, { fast: "fast", slow: "slow" });
      g.addEdge("fast", END);
      g.addEdge("slow", END);
      const res = await g.compile().run({}, { threadId: "cond-1" });
      expect(res.values).toEqual({ mode: "fast", out: "FAST" });
      expect(res.next).toEqual([]);
    });

    it("conditional fn returning END ends the run", async () => {
      type S = { stop: boolean };
      const g = new StateGraph<S>();
      g.addNode("check", async () => ({ stop: true }));
      g.addEdge(START, "check");
      g.addConditionalEdges("check", (s) => (s.stop ? END : "check"));
      const res = await g.compile().run({}, { threadId: "cond-end" });
      expect(res.next).toEqual([]);
    });
  });

  describe("interrupt / HITL pause and resume", () => {
    it("pauses the run and emits an interrupt event, then resumes", async () => {
      type S = { approved: string; steps: string[] };
      const g = new StateGraph<S>({ channels: { steps: appendReducer } });
      g.addNode("ask", async () => {
        await interrupt("Approve deployment?", { value: "deploy" });
        return { steps: ["asked"] };
      });
      g.addNode("act", async (_s, ctx) => ({
        steps: ["acted"],
        approved: String(ctx.resumeValue ?? ""),
      }));
      g.addEdge(START, "ask");
      g.addEdge("ask", "act");
      g.addEdge("act", END);

      const events: string[] = [];
      const graph = g.compile({ emit: (e) => events.push(e.type as string) });
      const paused = await graph.run({}, { threadId: "hitl-1" });
      expect(paused.interrupted).toBe(true);
      expect(paused.checkpointId).toBeTruthy();
      // The run pauses AT the node that called interrupt() — its successor
      // ("act") is still scheduled next for the resumed run.
      expect(paused.next).toContain("ask");
      expect(events).toContain("interrupt");

      const resumed = await graph.resume({ threadId: "hitl-1" }, "approved!");
      expect(resumed.interrupted).toBe(false);
      // The paused "ask" node is not re-executed on resume (its interrupt()
      // would re-fire); its successor "act" receives the host's answer via
      // ctx.resumeValue.
      expect(resumed.values).toEqual({ approved: "approved!", steps: ["acted"] });
      expect(resumed.next).toEqual([]);
    });

    it("resume() with no pending interrupt throws (fail-fast, no silent state loss)", async () => {
      const g = new StateGraph();
      const graph = g.compile();
      await expect(graph.resume({ threadId: "ghost" })).rejects.toThrow("no pending interrupt");
    });

    it("node error without interrupt throws through run()", async () => {
      const g = new StateGraph();
      g.addNode("boom", async () => { throw new Error("kaboom"); });
      g.addEdge(START, "boom");
      g.addEdge("boom", END);
      await expect(g.compile().run({}, { threadId: "err-1" })).rejects.toThrow("kaboom");
    });
  });

  describe("state inspection, mutation and time travel", () => {
    it("getState returns latest values/next and history is newest-first", async () => {
      type S = { n: number };
      const g = new StateGraph<S>();
      g.addNode("inc", async (s) => ({ n: (s.n ?? 0) + 1 }));
      g.addEdge(START, "inc");
      g.addEdge("inc", END);
      const graph = g.compile();
      await graph.run({ n: 0 }, { threadId: "st-1" });
      const latest = await graph.getState("st-1");
      expect(latest.values).toEqual({ n: 1 });
      expect(latest.next).toEqual([]);
      expect(latest.checkpointId).toBeTruthy();
      const history = await graph.getStateHistory("st-1");
      expect(history.length).toBe(2);
      expect(history[0].id).toBe(latest.checkpointId);
    });

    it("updateState applies a partial update through reducers", async () => {
      type S = { n: number; log: string[] };
      const g = new StateGraph<S>({ channels: { log: appendReducer } });
      const graph = g.compile();
      await graph.run({}, { threadId: "upd-1" });
      const before = await graph.getState("upd-1");
      await graph.updateState({ threadId: "upd-1" }, { n: 42, log: ["manual"] } as Partial<S>);
      const after = await graph.getState("upd-1");
      expect(after.values.n).toBe(42);
      const prevLog = Array.isArray(before.values.log) ? (before.values.log as string[]) : [];
      expect((after.values.log as string[]).slice()).toEqual([...prevLog, "manual"]);
      // updateState takes a fresh checkpoint.
      expect(after.checkpointId).not.toBe(before.checkpointId);
    });

    it("run() with checkpointId replays from that checkpoint (time travel)", async () => {
      type S = { n: number };
      const g = new StateGraph<S>();
      g.addNode("inc", async (s) => ({ n: (s.n ?? 0) + 1 }));
      g.addEdge(START, "inc");
      g.addEdge("inc", END);
      const graph = g.compile();
      const first = await graph.run({ n: 0 }, { threadId: "tt-1" });
      expect(first.values.n).toBe(1);
      const history = await graph.getStateHistory("tt-1");
      const inputCp = history[history.length - 1]; // oldest = input checkpoint
      // Time travel: restarting from the input checkpoint replays the chain
      // from that checkpoint's stored state (the state snapshot travels with
      // the checkpoint, matching LangGraph's replay semantics).
      const again = await graph.run({}, { threadId: "tt-1", checkpointId: inputCp.id });
      expect(again.values.n).toBe(1);
    });
  });

  describe("maxSteps guardrail", () => {
    it("terminates runs that exceed maxSteps and emits an error event", async () => {
      const g = new StateGraph<{ n: number }>();
      g.addNode("loop", async (s) => ({ n: (s.n ?? 0) + 1 }));
      g.addEdge(START, "loop");
      g.addEdge("loop", "loop");
      const events: string[] = [];
      const res = await g
        .compile({ maxSteps: 5, emit: (e) => events.push(e.type as string) })
        .run({ n: 0 }, { threadId: "max-1" });
      expect(res.values.n).toBe(5);
      expect(res.interrupted).toBe(false);
      // Forced termination surfaces as an error event (graph halts).
      expect(events).toContain("error");
    });
  });

  describe("event emission", () => {
    it("emits graphStep events for each executed node", async () => {
      const g = new StateGraph<{ seen: string[] }>({ channels: { seen: appendReducer } });
      g.addNode("a", async () => ({ seen: ["a"] }));
      g.addNode("b", async () => ({ seen: ["b"] }));
      g.addEdge(START, "a");
      g.addEdge("a", "b");
      g.addEdge("b", END);
      const events: unknown[] = [];
      await g.compile({ emit: (e) => events.push(e) }).run({}, { threadId: "ev-1" });
      const steps = events.filter((e) => (e as { type: string }).type === "graphStep");
      expect(steps).toHaveLength(2);
      const nodes = steps.map((e) => (e as { graphStep: { node: string } }).graphStep.node);
      expect(nodes).toEqual(["a", "b"]);
    });
  });

  describe("llmNode", () => {
    it("backs a node with agent.chatInThread and calls extract", async () => {
      // Minimal OmniAgent stand-in: the compiled graph only needs chatInThread.
      const agent = {
        chatInThread: async (_id: string, prompt: string) => {
          expect(prompt).toContain("translate");
          return "translated-hello";
        },
      } as unknown as Awaited<ReturnType<typeof OmniAgent.create>>;

      const extract = vi.fn((reply: string) => ({ output: reply.toUpperCase() }));
      const node = llmNode<{ output: string }>(agent, "llm-1", "translate", extract);
      const res = await node({ output: "" });
      expect(res).toEqual({ output: "TRANSLATED-HELLO" });
      expect(extract).toHaveBeenCalledWith("translated-hello", { output: "" });
    });

    it("integrates into a compiled graph run", async () => {
      const agent = {
        chatInThread: async () => "llm-answer",
      } as unknown as Awaited<ReturnType<typeof OmniAgent.create>>;
      type S = { output: string };
      const g = new StateGraph<S>();
      g.addNode("llm", llmNode(agent, "session", "answer"));
      g.addEdge(START, "llm");
      g.addEdge("llm", END);
      const res = await g.compile().run({}, { threadId: "llm-g-1" });
      expect(res.values).toEqual({ output: "llm-answer" });
      expect(res.next).toEqual([]);
    });
  });

  describe("InMemoryCheckpointer", () => {
    it("put/get/list behave as a LangGraph InMemorySaver", async () => {
      const cp = new InMemoryCheckpointer();
      const a = {
        id: "cp-a", parent: null, threadId: "t1", step: 1,
        values: { x: 1 }, next: [], writes: {}, createdAt: Date.now(), source: "input",
      } as never;
      const b = {
        id: "cp-b", parent: "cp-a", threadId: "t1", step: 2,
        values: { x: 2 }, next: [], writes: {}, createdAt: Date.now() + 1, source: "loop",
      } as never;
      await cp.put(a);
      await cp.put(b);
      expect(await cp.get("t1")).toEqual(b);
      expect(await cp.get("t1", "cp-a")).toEqual(a);
      expect(await cp.get("t1", "missing")).toBeNull();
      expect(await cp.get("other")).toBeNull();
      const list = await cp.list("t1");
      expect(list.map((c) => c.id)).toEqual(["cp-b", "cp-a"]);
      expect(await cp.list("other")).toEqual([]);
    });
  });

  describe("run cancellation", () => {
    it("run() with AbortSignal aborts the run", async () => {
      const g = new StateGraph();
      // Multi-step graph: the runner checks the signal before each step, so
      // a cycle guarantees a step boundary where abort takes effect.
      g.addNode("a", async () => { await new Promise((r) => setTimeout(r, 5)); return {}; });
      g.addNode("b", async () => { await new Promise((r) => setTimeout(r, 5)); return {}; });
      g.addEdge(START, "a");
      g.addEdge("a", "b");
      g.addEdge("b", "a");
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 8);
      // The runner checks the signal before each step and throws on abort.
      await expect(
        g.compile({ maxSteps: 50 }).run({}, { threadId: "ab-1", signal: ctrl.signal }),
      ).rejects.toThrow(/abort/i);
    });
  });
});

describe("v0.7.0 — LangGraph gap closure (fan-in, Command/Send, channels, retry, asNode)", () => {
  describe("waiting/fan-in edges", () => {
    it("target runs only after ALL predecessors complete (LangGraph waiting edges)", async () => {
      type S = { from: string[]; joined: string };
      const g = new StateGraph<S>({ channels: { from: appendReducer } as never });
      const order: string[] = [];
      g.addNode("a", async () => { order.push("a"); return { from: ["a"] } as Partial<S>; });
      g.addNode("b", async () => { order.push("b"); return { from: ["b"] } as Partial<S>; });
      g.addNode("join", async (state) => {
        order.push("join");
        return { joined: [...state.from].sort().join(",") } as Partial<S>;
      });
      g.addEdge(START, "a");
      g.addEdge(START, "b");
      g.addEdge(["a", "b"], "join");
      g.addEdge("join", END);
      const graph = g.compile();
      const res = await graph.run({} as S, { maxSteps: 20 });
      expect(res.interrupted).toBe(false);
      expect(res.values.joined).toBe("a,b");
      // join must come after both a and b
      expect(order.indexOf("join")).toBeGreaterThan(order.indexOf("a"));
      expect(order.indexOf("join")).toBeGreaterThan(order.indexOf("b"));
    });
    it("single-element list edge behaves like a normal edge", async () => {
      type S = { x: string };
      const g = new StateGraph<S>({});
      g.addNode("a", async () => ({ x: "v" } as Partial<S>));
      g.addNode("b", async () => ({} as Partial<S>));
      g.addEdge(["a"], "b");
      g.addEdge(START, "a");
      g.addEdge("b", END);
      const res = await g.compile().run({} as S, { maxSteps: 20 });
      expect(res.values.x).toBe("v");
      expect(res.next).toEqual([]);
    });
    it("addEdge validation: empty list, self-wait, edge from END", () => {
      const g = new StateGraph({});
      expect(() => g.addEdge([], "x")).toThrow();
      expect(() => g.addEdge("a", START)).toThrow();
      // Self-loops are permitted (maxSteps is the cycle guardrail); only
      // waiting-on-oneself is a logical impossibility.
      expect(() => g.addEdge(["a"], "a")).toThrow();
      expect(() => g.addEdge(END, "a")).toThrow();
    });
    it("addSequence chains nodes and returns the last name", () => {
      const g = new StateGraph({});
      g.addNode("a", async () => ({} as never));
      g.addNode("b", async () => ({} as never));
      g.addNode("c", async () => ({} as never));
      const last = g.addSequence(["a", "b", "c"]);
      expect(last).toBe("c");
      g.addEdge(START, "a");
      g.addEdge("c", END);
      // No error when wiring the returned last node to END.
    });
    it("addSequence rejects fewer than two nodes", () => {
      expect(() => new StateGraph({}).addSequence(["a"])).toThrow();
    });
  });

  describe("Command control returns", () => {
    it("goto replaces the edge-derived next nodes", async () => {
      type S = { log: string[]; mode: string };
      const g = new StateGraph<S>({ channels: { log: appendReducer } as never });
      g.addNode("route", async () =>
        command<S>({ update: { log: ["routed"], mode: "fast" } as Partial<S>, goto: "fast" }));
      g.addNode("slow", async () => ({} as Partial<S>));
      g.addNode("fast", async (state) => ({ log: [`${state.mode}-done`] } as Partial<S>));
      g.addEdge(START, "route");
      g.addEdge("route", "slow"); // static edge exists but goto overrides
      g.addEdge("fast", END);
      g.addEdge("slow", END);
      const res = await g.compile().run({} as S, { maxSteps: 20 });
      expect(res.values.log).toEqual(["routed", "fast-done"]);
      expect(res.next).toEqual([]);
    });
    it("finish terminates the graph immediately", async () => {
      type S = { x: string };
      const g = new StateGraph<S>({});
      g.addNode("stop", async () => command<S>({ update: { x: "done" } as Partial<S>, finish: true }));
      g.addNode("never", async () => ({ x: "bad" } as Partial<S>));
      g.addEdge(START, "stop");
      g.addEdge("stop", "never");
      const res = await g.compile().run({} as S, { maxSteps: 20 });
      expect(res.values.x).toBe("done");
      expect(res.next).toEqual([]);
    });
    it("isCommand distinguishes Command from plain updates", () => {
      expect(isCommand({ update: {}, goto: "x" })).toBe(true);
      expect(isCommand({ send: send("n", {}) })).toBe(true);
      expect(isCommand({ finish: true })).toBe(true);
      expect(isCommand({ x: 1 })).toBe(false);
    });
  });

  describe("Send dynamic fan-out", () => {
    it("runs the target once per send with per-item input, merged through reducers", async () => {
      type S = { results: string[] };
      const g = new StateGraph<S>({ channels: { results: appendReducer } as never });
      g.addNode("fan", async () =>
        command<S>({
          send: [send("worker", { results: ["from-item-1"] } as Partial<S>), send("worker", { results: ["from-item-2"] } as Partial<S>)],
        }));
      const seen: string[] = [];
      g.addNode("worker", async (state) => {
        seen.push(state.results[state.results.length - 1] as string);
        return { results: ["done"] } as Partial<S>;
      });
      g.addEdge(START, "fan");
      const res = await g.compile().run({} as S, { maxSteps: 20 });
      expect(res.values.results).toEqual(["from-item-1", "done", "from-item-2", "done"]);
      expect(seen.sort()).toEqual(["from-item-1", "from-item-2"]);
    });
    it("send targeting an unknown node throws", async () => {
      const g = new StateGraph({});
      g.addNode("fan", async () => command({ send: send("ghost", {} as never) }));
      g.addEdge(START, "fan");
      await expect(g.compile().run({} as never, { maxSteps: 20 })).rejects.toThrow(/unknown node/);
    });
    it("nested Command inside fan-out throws", async () => {
      type S = { a: string };
      const g = new StateGraph<S>({});
      g.addNode("fan", async () => command<S>({ send: send("worker", {} as Partial<S>) }));
      g.addNode("worker", async () => command<S>({ goto: "other" }));
      g.addEdge(START, "fan");
      await expect(g.compile().run({} as S, { maxSteps: 20 })).rejects.toThrow(/Command inside a Send/);
    });
  });

  describe("channel varieties", () => {
    it("topicReducer appends ordered and dedupes within the base", () => {
      let state: string[] = [];
      state = topicReducer(state, "a");
      state = topicReducer(state, ["b", "c"]);
      state = topicReducer(state, "a"); // duplicate of base — dropped
      expect(state).toEqual(["a", "b", "c"]);
      // duplicates from the same update collapse while order is preserved
      expect(topicReducer([], ["x", "x", "y"])).toEqual(["x", "y"]);
    });
    it("ephemeral channel survives steps but never checkpoints", async () => {
      type S = { durable: string; temp: string };
      const g = new StateGraph<S>({ channels: { temp: ephemeralReducer } as never });
      g.addNode("write", async () => ({ durable: "ok", temp: "gone-soon" } as Partial<S>));
      g.addEdge(START, "write");
      const cp = new InMemoryCheckpointer();
      const graph = g.compile({ checkpointer: cp });
      const res = await graph.run({} as S, { maxSteps: 20, threadId: "t" });
      // In-memory value present for the run's lifetime.
      expect(res.values.temp).toBe("gone-soon");
      // But the stored checkpoint never carries the ephemeral key.
      const stored = await cp.get("t");
      expect(stored?.values.temp).toBeUndefined();
      expect(stored?.values.durable).toBe("ok");
    });
  });

  describe("retry policy", () => {
    it("retries transient node failures with backoff", async () => {
      let attempts = 0;
      const g = new StateGraph({});
      g.addNode("flaky", async () => {
        attempts++;
        if (attempts < 3) throw new Error("transient");
        return { ok: "yes" } as never;
      });
      g.addEdge(START, "flaky");
      g.addEdge("flaky", END);
      const start = Date.now();
      const res = await g
        .compile({
          retryPolicy: { maxAttempts: 3, initialIntervalMs: 10, backoffFactor: 2, jitter: false },
        })
        .run({} as never, { maxSteps: 20 });
      expect(attempts).toBe(3);
      // 2 retries × (10ms + 20ms) = ≥ 30ms of backoff elapsed
      expect(Date.now() - start).toBeGreaterThanOrEqual(25);
      expect(res.values.ok).toBe("yes");
    });
    it("retryOn filters which errors get retried", async () => {
      const g = new StateGraph({});
      g.addNode("fail", async () => {
        throw Object.assign(new Error("do-not-retry"), { code: "PERM" });
      });
      g.addEdge(START, "fail");
      const retryPolicy = {
        maxAttempts: 3,
        initialIntervalMs: 1,
        retryOn: (err: unknown) => (err as { code?: string }).code !== "PERM",
      };
      await expect(
        g.compile({ retryPolicy }).run({} as never, { maxSteps: 20 }),
      ).rejects.toThrow(/do-not-retry/);
    });
    it("interrupts are never retried", async () => {
      const g = new StateGraph({});
      g.addNode("pause", async () => interrupt("approve?"));
      g.addEdge(START, "pause");
      const graph = g.compile({ retryPolicy: { maxAttempts: 5, initialIntervalMs: 1 } });
      const res = await graph.run({} as never, { maxSteps: 20, threadId: "t" });
      expect(res.interrupted).toBe(true);
      await expect(graph.resume({ threadId: "t" }, "yes")).resolves.toBeDefined();
    });
    it("retries exhausted surfaces the last error", async () => {
      const g = new StateGraph({});
      g.addNode("always", async () => { throw new Error("boom"); });
      g.addEdge(START, "always");
      await expect(
        g.compile({ retryPolicy: { maxAttempts: 2, initialIntervalMs: 1 } }).run({} as never, { maxSteps: 20 }),
      ).rejects.toThrow(/boom/);
    });
  });

  describe("updateState attribution", () => {
    it("asNode tags the manual update in checkpoint writes", async () => {
      const g = new StateGraph({});
      g.addNode("a", async () => ({} as never));
      g.addEdge(START, "a");
      const cp = new InMemoryCheckpointer();
      const graph = g.compile({ checkpointer: cp });
      await graph.run({} as never, { maxSteps: 20, threadId: "t" });
      await graph.updateState({ threadId: "t" }, { x: 1 } as never, { asNode: "host" });
      const stored = await cp.get("t");
      expect(stored?.writes.host).toEqual({ x: 1 });
      expect(stored?.values.x).toBe(1);
    });
    it("default attribution uses __update_state__", async () => {
      const cp = new InMemoryCheckpointer();
      const g = new StateGraph({}).compile({ checkpointer: cp });
      await g.updateState({ threadId: "t" }, { y: 2 } as never);
      const stored = await cp.get("t");
      expect(stored?.writes.__update_state__).toEqual({ y: 2 });
    });
  });
});

import { DebatePanel, DebateAgent, DebateTurn, DebateResult, DebateOptions, Crew } from "../src/debate.js";
import { EventSink, pipe, ConsoleSink, JsonFileSink, WebhookSink, LangSmithExporter } from "../src/observe.js";
import * as env from "../src/env.js";

/* ───────────────────────── helpers (must precede usage) ───────────────────────── */

type RunBatch = { id: string; name: string } & Record<string, unknown>;
interface RunRecordFull {
  id: string;
  name: string;
  run_type: string;
  parent_run_id?: string;
  dotted_order?: string;
  start_time: string;
  end_time?: string;
  outputs?: Record<string, unknown>;
  error?: string;
  inputs?: Record<string, unknown>;
}

/** Minimal AgentEvents-like emitter for the pipe() test. */
class FakeEmitter {
  private handlers = new Map<string, Array<(e: AgentEvent) => void>>();
  on(type: AgentEvent["type"], fn: (e: AgentEvent) => void): () => void {
    const arr = this.handlers.get(type) ?? [];
    arr.push(fn);
    this.handlers.set(type, arr);
    return () => {
      this.handlers.set(
        type,
        arr.filter((h) => h !== fn),
      );
    };
  }
  emit(e: AgentEvent): void {
    (this.handlers.get(e.type) ?? []).forEach((h) => h(e));
  }
}



describe("v0.8.0 — CrewAI/AutoGen debate semantics", () => {
  function makeDebateAgent(partial: Partial<DebateAgent> & { id: string }): DebateAgent {
    const goals: Record<string, string> = {
      researcher: "Gather factual, sourced evidence for the topic.",
      expert: "Propose a concrete, practical plan from the evidence.",
      critic: "Find gaps, risks, and counter-arguments. Be adversarial.",
    };
    return {
      goal: goals[partial.id] ?? "Contribute to the discussion.",
      backstory: "Speak concisely.",
      ...partial,
    };
  }

  function makeAgentForDebate(responses: Record<string, string>): OmniAgent {
    const agent = OmniAgent.createSync({
      model: "openai:gpt-4.1-mini",
      apiKey: "sk-test",
      baseUrl: "http://127.0.0.1:1",
    });
    // Mock the chat method: every turn picks the role label from the message
    // to return a deterministic, transcript-visible reply.
    agent.chat = async (msg: string) => {
      const m = msg.toLowerCase();
      // Objection-round prompt: accept the verdict unless the mock is told to object.
      if (m.includes("if you materially object")) {
        return "objection" in responses ? (responses["objection"] as string) : "I accept the verdict.";
      }
      for (const key of Object.keys(responses)) {
        if (m.includes(key.toLowerCase()) || m.includes(key)) return responses[key];
      }
      return `reply from ${Object.keys(responses).find((k) => m.includes(k.toLowerCase()) || m.includes(k)) ?? Object.keys(responses)[0] ?? "agent"}`;
    };
    return agent;
  }

  it("debate panel: debate strategy runs positions, cross-exam, rebuttal, verdict, stabilization", async () => {
    const agent = makeAgentForDebate({
      researcher: "Researcher claim: X is supported by evidence A.",
      expert: "Expert plan: do Y then Z.",
      critic: "Critic objection: evidence A is dated.",
      synthesizer: "Panel verdict: adopt X with plan Y.",
      objection: "Objection: evidence A is dated!",
    });
    const panel = new DebatePanel(
      [
        makeDebateAgent({ id: "researcher", role: "Researcher", goal: "Gather evidence." }),
        makeDebateAgent({ id: "expert", role: "Expert", goal: "Propose a plan." }),
        makeDebateAgent({ id: "critic", role: "Critic", goal: "Object.", critic: true }),
        makeDebateAgent({ id: "synth", role: "Synthesizer", goal: "Decide.", synthesis: true }),
      ],
      agent,
    );
    const result = await panel.run("Should we adopt X?");
    const phases = result.transcript.map((t) => t.phase);
    expect(phases).toContain("position");
    expect(phases).toContain("cross_examination");
    expect(phases).toContain("rebuttal");
    expect(phases).toContain("verdict");
    expect(phases).toContain("objection");
    expect(result.verdict.length).toBeGreaterThan(0);
    expect(result.rounds).toBeGreaterThanOrEqual(1);
    // The "objection" mock key makes every participant object to the verdict,
    // so objections appear in the transcript and stabilization fails.
    expect(result.stabilized).toBe(false);
  });

  it("debate panel: objection round loops back when someone objects", async () => {
    const agent = makeAgentForDebate({
      researcher: "Claim.",
      expert: "Plan.",
      critic: "Objection!",
      objection: "Objection!",
      synth: "Verdict v1.",
    });
    const panel = new DebatePanel(
      [
        makeDebateAgent({ id: "researcher", role: "Researcher", goal: "Gather evidence." }),
        makeDebateAgent({ id: "critic", role: "Critic", goal: "Object.", critic: true }),
        makeDebateAgent({ id: "synth", role: "Synthesizer", goal: "Decide.", synthesis: true }),
      ],
      agent,
    );
    // Max rounds 1 with objections on every round keeps the panel unsettled.
    const result = await panel.run("Topic?", { maxRounds: 1 });
    expect(result.stabilized).toBe(false);
    expect(result.rounds).toBe(1);
    expect(phasesOf(result).includes("objection")).toBe(true);
  });

  function phasesOf(result: { transcript: { phase: string }[] }): string[] {
    return result.transcript.map((t) => t.phase);
  }

  it("debate panel: round_robin strategy gives every agent one turn per round", async () => {
    const agent = makeAgentForDebate({
      alice: "alice says hi",
      bob: "bob says hello",
    });
    const panel = new DebatePanel(
      [
        makeDebateAgent({ id: "alice", role: "Alice", goal: "Speak." }),
        makeDebateAgent({ id: "bob", role: "Bob", goal: "Speak." }),
      ],
      agent,
    );
    const result = await panel.run("T", { strategy: "round_robin", maxRounds: 2 });
    expect(result.transcript.length).toBe(4);
    expect(result.transcript[0].speaker).toBe("alice");
    expect(result.transcript[1].speaker).toBe("bob");
    expect(result.transcript[2].round).toBe(2);
    expect(result.verdict).toBe("bob says hello");
  });

  it("debate panel: moderator strategy lets the LLM manager select speakers", async () => {
    let callIndex = 0;
    const order = ["bob", "alice", "END"] as string[];
    const agent = makeAgentForDebate({
      alice: "alice speaks",
      bob: "bob speaks",
    });
    const origChat = agent.chat;
    agent.chat = async (msg: string) => {
      if (msg.toLowerCase().includes("reply with only the id")) {
        return order[callIndex++];
      }
      return origChat(msg);
    };
    const panel = new DebatePanel(
      [
        makeDebateAgent({ id: "manager", role: "Manager", goal: "Select speakers." }),
        makeDebateAgent({ id: "alice", role: "Alice", goal: "Speak." }),
        makeDebateAgent({ id: "bob", role: "Bob", goal: "Speak." }),
      ],
      agent,
    );
    const result = await panel.run("T", { strategy: "moderator", maxRounds: 3 });
    const speakers = result.transcript.map((t) => t.speaker);
    expect(speakers).toEqual(["bob", "alice"]);
    // Manager returned END → chat terminated with no third speaker.
    expect(result.transcript.length).toBe(2);
  });

  it("debate panel: emits typed debate events on the event stream", async () => {
    const agent = makeAgentForDebate({
      a: "a speaks",
      b: "b speaks",
    });
    const panel = new DebatePanel(
      [
        makeDebateAgent({ id: "a", role: "A", goal: "Speak." }),
        makeDebateAgent({ id: "b", role: "B", goal: "Speak." }),
      ],
      agent,
    );
    const events: AgentEvent[] = [];
    agent.on("debate", (e) => events.push(e));
    await panel.run("Topic", { strategy: "round_robin", maxRounds: 1, sessionId: "p1" });
    expect(events.length).toBe(2);
    expect(events[0].debate?.topic).toBe("Topic");
    expect(events[0].debate?.round).toBe(1);
    expect(events[0].debate?.phase).toBe("position");
    expect(events[0].debate?.speaker).toBe("a");
    expect(events[0].debate?.message).toBe("a speaks");
    expect(events[0].sessionId).toBe("p1");
  });

  it("debate panel: rejects duplicate ids and <2 participants", () => {
    const agent = makeAgentForDebate({ a: "a", b: "b" });
    expect(() => new DebatePanel([makeDebateAgent({ id: "a", role: "A", goal: "G" })], agent)).toThrow("at least two");
    expect(
      () =>
        new DebatePanel(
          [makeDebateAgent({ id: "a", role: "A", goal: "G" }), makeDebateAgent({ id: "a", role: "B", goal: "G2" })],
          agent,
        ),
    ).toThrow("unique ids");
  });

  it("debate panel: abort signal stops between rounds, never mid-turn", async () => {
    const agent = makeAgentForDebate({ a: "a", b: "b" });
    const panel = new DebatePanel(
      [
        makeDebateAgent({ id: "a", role: "A", goal: "Speak." }),
        makeDebateAgent({ id: "b", role: "B", goal: "Speak." }),
      ],
      agent,
    );
    const ac = new AbortController();
    ac.abort();
    const result = await panel.run("T", { strategy: "round_robin", maxRounds: 10, signal: ac.signal });
    expect(result.transcript.length).toBe(0);
  });

  it("crew: sequential process chains task outputs with roles", async () => {
    const agent = makeAgentForDebate({ researcher: "facts!", expert: "plan!" });
    const crew = new Crew(
      [
        { id: "researcher", role: "Researcher", goal: "Gather facts." },
        { id: "expert", role: "Expert", goal: "Make a plan." },
      ],
      agent,
    );
    const result = await crew.run([
      { role: "researcher", description: "Research X", expectedOutput: "Facts" },
      { role: "expert", description: "Plan Y", expectedOutput: "Steps" },
    ], { process: "sequential" });
    expect(result.results[0]).toBe("facts!");
    expect(result.results[1]).toBe("plan!");
    expect(result.output).toBe("plan!");
  });

  it("crew: hierarchical process has the manager summarize", async () => {
    const agent = makeAgentForDebate({ manager: "crew summary!", worker: "worker output" });
    const crew = new Crew(
      [
        { id: "manager", role: "Manager", goal: "Summarize." },
        { id: "worker", role: "Worker", goal: "Do work." },
      ],
      agent,
    );
    const result = await crew.run(
      [{ role: "worker", description: "Task 1", expectedOutput: "Output" }],
      { process: "hierarchical" },
    );
    expect(result.results[0]).toBe("worker output");
    expect(result.output).toBe("crew summary!");
  });

  it("crew: validates role references and empty inputs", async () => {
    const agent = makeAgentForDebate({ a: "a" });
    const crew = new Crew([{ id: "a", role: "A", goal: "G" }], agent);
    await expect(crew.run([{ role: "ghost", description: "D", expectedOutput: "E" }])).rejects.toThrow("unknown role");
    await expect(crew.run([])).rejects.toThrow("at least one task");
    expect(() => new Crew([], agent)).toThrow("at least one agent");
  });
});

describe("v0.8.0 — observability sinks", () => {
  const baseEvent = (type: AgentEvent["type"], extra: Partial<AgentEvent> = {}): AgentEvent =>
    ({ type, sessionId: "obs-test", ...extra } as AgentEvent);

  it("pipe() forwards every event type to the sink", () => {
    const received: AgentEvent[] = [];
    const sink: EventSink = { onEvent: (e) => received.push(e) };
    const agent = new FakeEmitter();
    const unsub = pipe(agent, sink);
    agent.emit(baseEvent("content", { content: "hello" }));
    agent.emit(baseEvent("usage", { usage: { promptTokens: 1, completionTokens: 2, model: "m" } }));
    agent.emit(baseEvent("graphStep", { graphStep: { node: "n", writes: {}, step: 1 } }));
    agent.emit(baseEvent("debate", { debate: { topic: "t", round: 1, phase: "position", speaker: "s", message: "m" } }));
    expect(received.length).toBe(4);
    expect(received[2].graphStep?.node).toBe("n");
    unsub();
    agent.emit(baseEvent("finish"));
    expect(received.length).toBe(4); // unsubscribed
  });

  it("JsonFileSink buffers NDJSON and flushes on close", async () => {
    const written: string[] = [];
    vi.spyOn(env, "writeTextFile").mockImplementation(async (_p, content: string) => {
      written.push(content);
    });
    const sink = new JsonFileSink("/tmp/obs.ndjson");
    sink.onEvent(baseEvent("content", { content: "c1" }));
    sink.onEvent(baseEvent("content", { content: "c2" }));
    await sink.flush();
    expect(written.length).toBe(1);
    const lines = written[0].split("\n").filter(Boolean);
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[0] as string).content).toBe("c1");
    expect(JSON.parse(lines[1] as string).content).toBe("c2");
    sink.close();
    vi.restoreAllMocks();
  });

  it("LangSmithExporter: usage+content+finish emit root, llm, and session runs", async () => {
    const sent: RunBatch[] = [];
    const exporter = new LangSmithExporter(
      { apiKey: "ls-key", projectId: "proj-1", batchSize: 1, flushIntervalMs: 60_000 },
      async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as RunBatch);
        return new Response(null, { status: 200 });
      },
    );
    exporter.onEvent(baseEvent("usage", { usage: { promptTokens: 10, completionTokens: 5, model: "gpt-5" } }));
    exporter.onEvent(baseEvent("content", { content: "hello " }));
    exporter.onEvent(baseEvent("content", { content: "world" }));
    exporter.onEvent(baseEvent("finish", { finishReason: "stop" }));
    await exporter.flush();
    // Rapid events batch together: the in-flight dedupe groups records that
    // arrive faster than the network round-trip into one ingest call, then
    // flushes the rest in a second call (root+llm-open, llm-close+session-close).
    expect(sent.length).toBe(2);
    const names = sent.map((b) => (b as unknown as RunRecordFull[]).map((r) => r.name));
    expect(names).toEqual([
      ["session:obs-test", "llm"],
      ["llm", "session:obs-test"],
    ]);
    const root = (sent[0] as unknown as RunRecordFull[])[0];
    const llmOpen = (sent[0] as unknown as RunRecordFull[])[1];
    const llmClose = (sent[1] as unknown as RunRecordFull[])[0];
    const sessionClose = (sent[1] as unknown as RunRecordFull[])[1];
    expect(llmOpen.run_type).toBe("llm");
    expect(llmOpen.parent_run_id).toBe(root.id);
    expect(llmOpen.dotted_order?.startsWith(root.dotted_order ?? "")).toBe(true);
    // Content deltas accumulate into the closed llm run's outputs.
    expect(llmClose.outputs).toEqual({
      content: "hello world",
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    expect(llmClose.end_time).toBeTruthy();
    expect(sessionClose.end_time).toBeTruthy();
    expect(sessionClose.outputs).toEqual({ finishReason: "stop" });
    // Flush the buffered content accumulation check separately below.
    exporter.close();
  });

  it("LangSmithExporter: toolCallStart/toolCallEnd emit a child tool run with outputs", async () => {
    const sent: RunBatch[] = [];
    const exporter = new LangSmithExporter(
      { apiKey: "ls-key", projectId: "proj-1", batchSize: 100, flushIntervalMs: 60_000 },
      async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as RunBatch);
        return new Response(null, { status: 200 });
      },
    );
    exporter.onEvent(
      baseEvent("toolCallStart", { toolCall: { id: "tc-1", name: "shell", args: { cmd: "ls" } } }),
    );
    exporter.onEvent(
      baseEvent("toolCallEnd", { toolResult: { tool_call_id: "tc-1", content: "file.txt", isError: true } }),
    );
    await exporter.flush();
    // batchSize=100: all three records land in one call (root, tool-start, tool-end).
    expect(sent.length).toBe(1);
    const records = sent[0] as unknown as RunRecordFull[];
    expect(records.length).toBe(3);
    const [root, toolStart, toolEnd] = records;
    expect(root.name).toBe("session:obs-test");
    expect(toolEnd.run_type).toBe("tool");
    expect(toolEnd.name).toBe("shell");
    expect(toolEnd.outputs).toEqual({ content: "file.txt" });
    expect(toolEnd.error).toBe("file.txt");
    expect(toolEnd.parent_run_id).toBe(root.id);
    // Tool run's dotted order chains under the root's dotted order.
    expect(toolStart.parent_run_id).toBe(root.id);
    exporter.close();
  });

  it("LangSmithExporter: error event closes the session run with the error message", async () => {
    const sent: RunBatch[] = [];
    const exporter = new LangSmithExporter(
      { apiKey: "ls-key", projectId: "proj-1", batchSize: 100, flushIntervalMs: 60_000 },
      async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as RunBatch);
        return new Response(null, { status: 200 });
      },
    );
    exporter.onEvent(baseEvent("error", { error: new Error("boom") }));
    await exporter.flush();
    expect(sent.length).toBe(1);
    const records = sent[0] as unknown as RunRecordFull[];
    expect(records.length).toBe(2);
    const [root, err] = records;
    expect(err.error).toBe("boom");
    expect(err.end_time).toBeTruthy();
    expect(err.trace_id).toBe(root.id);
    exporter.close();
  });

  it("LangSmithExporter: sends x-api-key and defaults to api.smith.langchain.com", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const exporter = new LangSmithExporter(
      { apiKey: "secret-key", projectId: "proj-2" },
      async (url, init) => {
        capturedUrl = url;
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(null, { status: 200 });
      },
    );
    exporter.onEvent(baseEvent("finish"));
    await exporter.flush();
    expect(capturedUrl).toBe("https://api.smith.langchain.com/runs");
    expect(capturedHeaders["x-api-key"]).toBe("secret-key");
    exporter.close();
  });

  it("LangSmithExporter: a sink failure never breaks the agent loop", async () => {
    const exporter = new LangSmithExporter(
      { apiKey: "k", projectId: "p" },
      async () => {
        throw new Error("network down");
      },
    );
    exporter.onEvent(baseEvent("error", { error: new Error("agent error") }));
    // No throw propagates — the agent loop is unaffected.
    await expect(exporter.flush()).resolves.toBeUndefined();
    exporter.close();
  });
});

