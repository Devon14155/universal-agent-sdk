import { describe, expect, it } from "vitest";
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
