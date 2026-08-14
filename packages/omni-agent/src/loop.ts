import { uuid } from "./env.js";
import { AgentEvents } from "./events.js";
import { HookRegistry } from "./hooks.js";
import { gatherAdvisory } from "./moa.js";
import { PermissionService } from "./permission.js";
import { ProviderClientImpl, truncateResult } from "./providers/client.js";
import { getProfile, parseModelRef } from "./providers/registry.js";
import { buildSubagentConfig, buildSubagentPrompt, type ResolvedSubagent, type SubagentDef } from "./subagent.js";
import { compact, DEFAULT_MAX_CONTEXT_TOKENS, estimateTokens } from "./compaction.js";
import { type TodoStore } from "./todo.js";
import { type CheckpointStore } from "./checkpoint.js";
import { ToolRegistry } from "./tools/registry.js";
import { resolveToolsets } from "./tools/tool.js";
import type { ChatMessage, CompletionChoice, OmniAgentConfig, ToolCall, ToolResult, ToolSpec } from "./types.js";
import { ContextWindowExceededError } from "./types.js";

/**
 * openCode plan mode — the only tool exposed before the host approves a
 * plan. The proposal is intercepted and never executed as a real tool.
 */
const PLAN_TOOL_SPEC: ToolSpec = {
  name: "plan",
  description: "Propose a detailed plan of action for the goal. The plan is reviewed and approved (or rejected) by the user before any real tools become available. Provide `plan` as a concrete numbered outline.",
  parameters: {
    type: "object",
    properties: {
      plan: { type: "string", description: "The proposed plan — a concrete numbered outline with the key steps" },
      reasoning: { type: "string", description: "Brief reasoning for why this plan will work" },
    },
    required: ["plan"],
  },
};

/**
 * The agent loop — fusing:
 *  - codex: stream → tool calls → approval → execute → continue; retry with
 *    model fallback; compaction; guardrail halt.
 *  - openCode: typed event channel; session summarization; per-tool permission
 *    gating; cancellation via AbortController.
 *  - hermes: tool dispatch interception (clarify → elicitation, delegate →
 *    subagent); advisory MoA fan-out; tool guardrails; verification gate.
 */

export interface LoopDeps {
  events: AgentEvents;
  hooks: HookRegistry;
  tools: ToolRegistry;
  permission: PermissionService;
  resolveSubagent: (name: string) => ResolvedSubagent | undefined;
  /** Resolves when the host app answers an outstanding `clarify` question. */
  waitElicitation: (sessionId: string, question: string) => Promise<string>;
  memoryGet?: () => string;
  skillContext?: (recentText: string) => string;
  buildClient: (model: string) => ProviderClientImpl;
  todoStore?: TodoStore;
  checkpointStore?: CheckpointStore;
  /** hermes session_search: cross-session recall over past threads. */
  threadStore?: import("./thread.js").ThreadStore;
}

export class AgentLoop {
  constructor(private config: OmniAgentConfig, private deps: LoopDeps) {}

  async run(userMessage: string, history: ChatMessage[]): Promise<{ messages: ChatMessage[]; final: string }> {
    const sessionId = uuid();
    const abortCtl = new AbortController();
    const parentSignal = this.config.signal;
    if (parentSignal) {
      parentSignal.addEventListener("abort", () => abortCtl.abort(), { once: true });
      if (parentSignal.aborted) abortCtl.abort();
    }
    const signal = abortCtl.signal;

    await this.deps.hooks.runTurn("start", sessionId);

    const toolNames = this.enabledToolNames();
    let messages = [...history, { role: "user" as const, content: userMessage }];
    // openCode plan mode: until the host approves the plan, the model only
    // sees the `plan` tool — no action tools are exposed before approval.
    const planMode = this.config.mode === "plan";
    let planApproved = !planMode;
    let iterations = 0;
    const maxIter = this.config.maxIterations ?? 50;
    let contextRecovered = false; // at most one auto-compaction recovery per turn
    let model = this.config.model;
    let finishReason: "stop" | "tool_use" | "length" | "cancelled" | "error" | "guardrail_halt" = "stop";

    try {
      while (iterations++ < maxIter) {
        if (signal.aborted) {
          finishReason = "cancelled";
          break;
        }

        // ── Pre-call hook + skill context injection ──
        // openCode plan mode: plan-only schema until the host approves.
        let toolsForCall = planApproved ? this.toolSpecsFor(toolNames) : [PLAN_TOOL_SPEC];
        const skillCtx = this.deps.skillContext?.(messages.slice(-3).map((m) => m.content ?? "").join(" ")) ?? "";
        if (skillCtx) messages[messages.length - 1] = { ...messages[messages.length - 1]!, content: (messages[messages.length - 1]?.content ?? "") + skillCtx };
        if (this.deps.memoryGet) {
          const mem = this.deps.memoryGet();
          messages[messages.length - 1] = { ...messages[messages.length - 1]!, content: (messages[messages.length - 1]?.content ?? "") + `\n\n# Long-term Memory\n${mem}` };
        }
        const callCtx = { messages: [...messages], tools: [...toolsForCall], setMessages: (m: ChatMessage[]) => (messages = m) };
        await this.deps.hooks.runPreCall(callCtx);
        messages = callCtx.messages;
        toolsForCall = callCtx.tools;

        // ── Context compaction past budget (openCode summary + codex compact) ──
        if (estimateTokens(messages) > (this.config.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS) && messages.length > 6) {
          const { messages: compacted, summary } = await compact(messages, this.clientFor(model), model);
          messages = compacted;
          if (summary) this.deps.events.emit({ type: "compaction", sessionId, content: "Conversation context was summarized." });
          // hermes TodoStore re-injection: the todo list lives outside the
          // model's context, so after summarization we replay it under a
          // stable header the model re-reads on the very next turn.
          if (this.deps.todoStore) {
            messages.push({ role: "user", content: this.deps.todoStore.buildInjection() });
          }
        }

        // ── LLM call with fallback chain (codex responses_retry) ──
        let choice: CompletionChoice;
        try {
          choice = await this.deps.buildClient(model).complete({
            model: parseModelRef(model).model,
            messages,
            tools: toolsForCall,
            signal,
            maxRetries: this.config.maxRetries,
            onDelta: (d) => this.deps.events.emit({ type: "content", sessionId, content: d }),
          });
          // Per-call token usage event (openCode usage channel) so hosts
          // can track spend without parsing deltas.
          this.deps.events.emit({ type: "usage", sessionId, usage: { promptTokens: choice.usage.promptTokens, completionTokens: choice.usage.completionTokens, model } });
        } catch (err) {
          // Codex `compact_model_fallback`: a context-window-exceeded error
          // isn't fatal — compact once and retry on the SAME model (the
          // error may be model-specific; switching models can hide the bug).
          if (err instanceof ContextWindowExceededError && this.config.recoverContextExceeded !== false && !contextRecovered) {
            contextRecovered = true;
            this.deps.events.emit({ type: "error", sessionId, error: err as Error });
            if (messages.length > 6) {
              const { messages: compacted, summary } = await compact(messages, this.clientFor(model), model);
              messages = compacted;
              if (summary) this.deps.events.emit({ type: "compaction", sessionId, content: "Context window exceeded; conversation summarized and the request retried." });
              continue; // retry the iteration with the compacted context
            }
          }
          // Capacity/server errors after retries: walk the fallback chain.
          const fallback = this.config.fallbackModels?.find((m) => m !== model);
          if (fallback) {
            this.deps.events.emit({ type: "error", sessionId, error: err as Error });
            model = fallback;
            continue;
          }
          throw err;
        }

        // Update messages with the assistant response (with reasoning if any).
        const assistantMsg: ChatMessage = {
          role: "assistant",
          content: choice.content || undefined,
          ...(choice.reasoning ? { reasoning: choice.reasoning } : {}),
          ...(choice.toolCalls.length ? { tool_calls: choice.toolCalls } : {}),
        };
        messages.push(assistantMsg);

        if (!choice.toolCalls.length) {
          finishReason = choice.finishReason === "length" ? "length" : "stop";
          break;
        }

        // ── Tool dispatch (hermes-style interception: clarify / delegate) ──
        const results: ToolResult[] = [];
        for (const call of choice.toolCalls) {
          if (call.name === "clarify") {
            // Human-in-the-loop: pause until the host answers (codex
            // elicitation + hermes clarify).
            const question = String((call.args.question as string) ?? "How should I proceed?");
            this.deps.events.emit({ type: "elicitation", sessionId, question, toolCall: call });
            const answer = await this.deps.waitElicitation(sessionId, question);
            results.push({ tool_call_id: call.id, content: `User answered: ${answer}` });
            continue;
          }

          if (call.name === "delegate_task") {
            const resolved = this.deps.resolveSubagent(String(call.args.subagent ?? ""));
            if (!resolved) {
              results.push({ tool_call_id: call.id, content: `Unknown subagent "${call.args.subagent as string}". Registered: ${this.subagentNames()}.`, isError: true });
              continue;
            }
            const summary = await this.runSubagent(resolved, String(call.args.goal), String(call.args.context ?? ""), signal);
            results.push({ tool_call_id: call.id, content: summary });
            continue;
          }

          // hermes session_search — intercepted at the agent level like
          // todo/memory (it needs cross-session state the tool can't hold).
          if (call.name === "session_search" && this.deps.threadStore) {
            const hits = await this.deps.threadStore.search(String(call.args.query ?? ""), { limit: Number(call.args.limit) || undefined });
            results.push({ tool_call_id: call.id, content: hits.length ? JSON.stringify(hits, null, 1) : "No past sessions match that query." });
            continue;
          }

          // openCode plan mode: intercept the `plan` tool call — emit the
          // proposal and pause until the host approves or rejects it.
          if (call.name === "plan" && planMode && !planApproved) {
            const proposal = String(call.args.plan ?? "").trim();
            this.deps.events.emit({ type: "plan", sessionId, plan: { proposal, sessionId } });
            this.deps.events.emit({ type: "elicitation", sessionId, question: "Approve this plan? (answer yes/no)" });
            const answer = await this.deps.waitElicitation(sessionId, "Approve this plan?");
            if (/^(yes|y|approve|approved|go)$/i.test(String(answer).trim())) {
              planApproved = true;
              results.push({ tool_call_id: call.id, content: "Plan approved. You may now proceed with the full toolset." });
              // Inject a hint message so the model executes the approved plan.
              messages.push({ role: "user", content: `The plan was approved. Execute it now: ${proposal}` });
            } else {
              results.push({ tool_call_id: call.id, content: `Plan not approved — the host responded: ${answer}. Revise the plan.`, isError: true });
            }
            continue;
          }

          // ── Permission gate (openCode) ──
          const tool = this.deps.tools.get(call.name);
          const decision = this.deps.permission.request({
            sessionId,
            toolName: call.name,
            args: call.args,
            description: tool?.spec.description ?? "",
          });
          if (decision.pending && decision.requestId) {
            // hermes dangerous-pattern escalation: tell the host WHY this
            // ask surfaced (a destructive command escaped auto-approve).
            if (decision.escalationReason) this.deps.events.emit({ type: "elicitation", sessionId, question: `Dangerous command — ${decision.escalationReason}. Approve?` });
            const d = await this.deps.permission.awaitDecision(decision.requestId);
            if (!d.granted) {
              results.push({ tool_call_id: call.id, content: d.rationale ?? "Permission denied.", isError: true });
              continue;
            }
          } else if (!decision.decision?.granted) {
            results.push({ tool_call_id: call.id, content: decision.decision?.rationale ?? "Permission denied.", isError: true });
            continue;
          }

          if (!tool) {
            results.push({ tool_call_id: call.id, content: `Unknown tool "${call.name}". Available: ${toolNames.join(", ")}.`, isError: true });
            continue;
          }

          // hermes checkpoint: snapshot affected files before mutating tools.
          if (this.deps.checkpointStore && (tool.spec.sensitivity === "write" || tool.spec.name === "shell" || tool.spec.name === "apply_patch") && typeof call.args.path === "string") {
            try {
              const cp = await this.deps.checkpointStore.snapshot([call.args.path]);
              this.deps.events.emit({ type: "checkpoint", sessionId, checkpoint: { id: cp.id, label: `${call.name}: ${call.args.path}`.slice(0, 80), files: cp.files.length } });
            } catch {
              // Checkpoint failure is never fatal to the tool call.
            }
          }

          this.deps.events.emit({ type: "toolCallStart", sessionId, toolCall: call });
          let content: string;
          let isError = false;
          try {
            const exec = await tool.execute(call.args, {
              sessionId,
              notify: (msg) => this.deps.events.emit({ type: "content", sessionId, content: `\n[${msg}]\n` }),
              signal,
            });
            content = exec.content;
            isError = exec.isError ?? false;
          } catch (err) {
            content = `Tool execution error: ${(err as Error).message}`;
            isError = true;
          }
          const result: ToolResult = { tool_call_id: call.id, content: truncateResult(content), isError };
          results.push(result);
          this.deps.events.emit({ type: "toolCallEnd", sessionId, toolCall: call, toolResult: result });
          await this.deps.hooks.runPostTool({ toolName: call.name, args: call.args, result });
        }

        // ── Guardrail halt check (codex guardian + hermes tool_guardrails) ──
        if (results.some((r) => r.content.startsWith("GUARDRAIL_HALT:"))) {
          const halt = results.find((r) => r.content.startsWith("GUARDRAIL_HALT:"))!;
          finishReason = "guardrail_halt";
          messages.push({ role: "assistant", content: halt.content.slice("GUARDRAIL_HALT:".length) });
          break;
        }

        for (const r of results) messages.push({ role: "tool", tool_call_id: r.tool_call_id, content: r.content });
      }

      if (iterations >= maxIter) {
        finishReason = "length";
        messages.push({ role: "assistant", content: "I have reached the maximum number of reasoning iterations and am stopping here. Share what I produced so far, or ask me to continue in a specific direction." });
      }
    } catch (err) {
      if (signal.aborted) {
        finishReason = "cancelled";
      } else {
        finishReason = "error";
        this.deps.events.emit({ type: "error", sessionId, error: err as Error });
        messages.push({ role: "assistant", content: `I hit an error: ${(err as Error).message}. Please try again.` });
      }
    }

    // Ensure the conversation always ends on an assistant message so the
    // final text passed to the host is never a bare tool result.
    if (messages[messages.length - 1]?.role !== "assistant") {
      messages.push({ role: "assistant", content: finishReason === "cancelled" ? "Task cancelled." : "I stopped mid-step. Ask me to continue if you need more." });
    }

    // ── Final response through the response hook (verification gate) ──
    const rawFinal = messages[messages.length - 1]?.content ?? "";
    const final = await this.deps.hooks.runOnResponse({ content: rawFinal, setContent: (c) => c });
    messages[messages.length - 1] = { ...messages[messages.length - 1]!, content: final };

    this.deps.events.emit({ type: "finish", sessionId, done: true, finishReason, content: final });
    await this.deps.hooks.runTurn("end", sessionId);
    return { messages, final };
  }

  private enabledToolNames(): string[] {
    const names = resolveToolsets(this.config.toolsets ?? ["universal"], this.deps.tools.all());
    return names;
  }

  private toolSpecsFor(names: string[]): ToolSpec[] {
    // hermes check_fn: exclude tools unavailable in the current environment
    // so the model only sees tools it can actually call this turn.
    const specs: ToolSpec[] = [];
    for (const n of names) {
      const t = this.deps.tools.get(n);
      if (!t) continue;
      // hermes check_fn: exclude tools unavailable this turn.
      const check = t.spec.availability;
      if (check) {
        try {
          if (check() !== true) continue;
        } catch {
          continue;
        }
      }
      specs.push(t.spec);
    }
    return specs;
  }

  private subagentNames(): string {
    const all = this.deps.resolveSubagent("list-all"); // sentinel handled below
    void all;
    return "(see agent.subagents)";
  }

  private clientFor(model: string): ProviderClientImpl {
    return this.deps.buildClient(model);
  }

  /** Run a delegated subagent with its own isolated context. */
  private async runSubagent(resolved: ResolvedSubagent, goal: string, context: string, signal: AbortSignal): Promise<string> {
    const { def } = resolved;
    this.deps.events.emit({ type: "delegateStart", sessionId: def.name, content: `Delegating to ${def.name}: ${goal}` });
    try {
      // Build a fresh mini-loop: only tools the subagent is allowed to use.
      const subRegistry = new ToolRegistry();
      for (const name of resolved.allowedTools) {
        const t = this.deps.tools.get(name);
        if (t) subRegistry.register(t);
      }
      const subConfig = buildSubagentConfig(this.config, def);
      subConfig.instructions = buildSubagentPrompt(def, goal, context || undefined);
      subConfig.toolsets = []; // explicit tool list only
      subConfig.moa = undefined;
      const subLoop = new AgentLoop(subConfig, {
        ...this.deps,
        tools: subRegistry,
        resolveSubagent: () => undefined, // no recursive delegation
        skillContext: undefined,
        events: {
          ...this.deps.events,
          emit: (e) => {
            if (e.type === "content" && e.content) this.deps.events.emit({ ...e, type: "content", content: `[${def.name}] ${e.content}` });
            else if (e.type !== "delegateStart" && e.type !== "delegateEnd" && e.type !== "elicitation") this.deps.events.emit(e);
          },
        } as AgentEvents,
      });
      const { final } = await subLoop.run(goal, []);
      void signal;
      return `Subagent "${def.name}" completed: ${final}`;
    } catch (err) {
      return `Subagent "${def.name}" failed: ${(err as Error).message}`;
    } finally {
      this.deps.events.emit({ type: "delegateEnd", sessionId: def.name, content: `Subagent ${def.name} finished.` });
    }
  }
}
