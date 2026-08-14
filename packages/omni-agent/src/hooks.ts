import type { ChatMessage, ToolResult } from "./types.js";

/**
 * Plugin hook system — lets a host app observe and modify the agent's
 * lifecycle without forking it (codex `hook_runtime`, hermes plugin hooks).
 *
 * NOTE: a single unified `on` signature (no overloads) so that `HookName` —
 * the public alias from `types`-adjacent code — stays assignable.
 */
export type HookName =
  | "preCall" // before each LLM call; can inspect/modify messages
  | "postTool" // after each tool execution; can inspect result
  | "onResponse" // final assistant response, before delivery
  | "onTurn"; // turn lifecycle: "start" | "end"

export interface PreCallContext {
  messages: ChatMessage[];
  tools: { name: string }[];
  /** Replace the message list for this call. */
  setMessages(messages: ChatMessage[]): void;
}

export interface PostToolContext {
  toolName: string;
  args: Record<string, unknown>;
  result: ToolResult;
}

export interface ResponseContext {
  content: string;
  setContent(content: string): void;
}

type PreCallHook = (ctx: PreCallContext) => void | Promise<void>;
type PostToolHook = (ctx: PostToolContext) => void | Promise<void>;
type ResponseHook = (ctx: ResponseContext) => void | Promise<void>;
type TurnHook = (phase: "start" | "end", sessionId: string) => void | Promise<void>;

export class HookRegistry {
  private hooks = {
    preCall: new Set<PreCallHook>(),
    postTool: new Set<PostToolHook>(),
    onResponse: new Set<ResponseHook>(),
    onTurn: new Set<TurnHook>(),
  };

  on(name: HookName, fn: PreCallHook | PostToolHook | ResponseHook | TurnHook): () => void {
    this.hooks[name].add(fn as never);
    return () => this.hooks[name].delete(fn as never);
  }

  async runPreCall(ctx: PreCallContext): Promise<void> {
    for (const fn of this.hooks.preCall) await fn(ctx);
  }

  async runPostTool(ctx: PostToolContext): Promise<void> {
    for (const fn of this.hooks.postTool) await fn(ctx);
  }

  async runOnResponse(ctx: ResponseContext): Promise<string> {
    let content = ctx.content;
    for (const fn of this.hooks.onResponse) {
      await fn({ content, setContent: (c) => (content = c) });
    }
    return content;
  }

  async runTurn(phase: "start" | "end", sessionId: string): Promise<void> {
    for (const fn of this.hooks.onTurn) await fn(phase, sessionId);
  }
}
