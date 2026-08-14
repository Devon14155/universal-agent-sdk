import { uuid } from "./env.js";
import { AgentEvents } from "./events.js";
import { HookRegistry, type HookName } from "./hooks.js";
import { resolveToolsets } from "./tools/tool.js";
import { MemoryStore } from "./memory/memory.js";
import { gatherAdvisory } from "./moa.js";
import { PermissionService, type ApprovalLevel } from "./permission.js";
import { ProviderClientImpl } from "./providers/client.js";
import { getProfile, parseModelRef } from "./providers/registry.js";
import { SubagentRegistry } from "./subagent.js";
import { ThreadStore } from "./thread.js";
import { ToolRegistry, registerUniversalTools, registerCodeTools } from "./tools/registry.js";
import { toolset } from "./tools/tool.js";
import type {
  ChatMessage,
  OmniAgentConfig,
  SkillPack,
  Tool,
} from "./types.js";

/**
 * OmniAgent — the universal, BYOK agentic SDK.
 *
 * Public surface (embed anywhere: Node, Bun, Deno, browsers via bundler):
 *
 *   const agent = OmniAgent.create({ model: "openai:gpt-5", apiKey });
 *   agent.on("content", d => console.log(d));
 *   const reply = await agent.chat("plan a trip to tokyo");
 *
 * Combines the best of:
 *  - OpenAI Codex CLI  — agentic tool loop, approval policy, subagents, threads
 *  - openCode          — multi-provider registry, typed event streams, permissions
 *  - OpenHermes        — toolsets, provider profiles, delegation, skills, MoA
 */
export class OmniAgent {
  private events = new AgentEvents();
  private hooks = new HookRegistry();
  private tools = new ToolRegistry();
  private permission: PermissionService;
  private subagents = new SubagentRegistry();
  private threads = new ThreadStore();
  private memoryStore?: MemoryStore;
  private skills?: import("./skills/skill.js").SkillManager;
  private elicitationResolvers = new Map<string, { resolve: (a: string) => void; promise: Promise<string> }>();
  private constructor(private config: OmniAgentConfig) {
    this.permission = new PermissionService(
      config.permission?.default ?? "auto",
      config.permission?.grants,
    );
    if (config.memory?.enabled !== false) {
      this.memoryStore = new MemoryStore(config.memory?.path);
      void this.memoryStore.load();
    }
  }

  static create(config: OmniAgentConfig): OmniAgent {
    const agent = new OmniAgent(config);
    agent.bootstrapTools();
    return agent;
  }

  /* ────────────────────────────── Setup ─────────────────────────────── */

  private bootstrapTools(): void {
    // Register every builtin; toolset membership decides exposure.
    registerUniversalTools(this.tools);
    registerCodeTools(this.tools);

    // Toolsets — hermes-style named bundles with composition.
    toolset(this.tools, "universal", [
      "todo", "clarify", "memory", "read_file", "write_file",
      "web_search", "calculate", "delegate_task",
    ], { description: "Universal general-assistant bundle (no coding tools).", compose: ["research", "files"] });
    toolset(this.tools, "research", ["web_search", "todo", "calculate"], { description: "Web research and verification tools." });
    toolset(this.tools, "files", ["read_file", "write_file"], { description: "File reading and writing." });
    toolset(this.tools, "code", ["shell", "execute_code", "read_file", "write_file"], { description: "Opt-in coding tools: shell + code execution. Requires permission policy review." });
    toolset(this.tools, "all", ["universal", "code"], { description: "Universal + coding tools. Only enable when you trust the agent." });
  }

  /* ──────────────────────────── Registration ────────────────────────── */

  registerTool(t: Tool): void {
    this.tools.register(t);
  }

  unregisterTool(name: string): void {
    this.tools.unregister(name);
  }

  registerSubagent(def: import("./subagent.js").SubagentDef): void {
    this.subagents.register(def);
  }

  setPermission(toolName: string, level: ApprovalLevel): void {
    this.permission.grantPersistant(toolName, level);
  }

  autoApprove(toolName: string): void {
    this.setPermission(toolName, "auto");
  }

  /* ──────────────────────────── Host wiring ─────────────────────────── */

  on(type: import("./types.js").AgentEventType, fn: (e: import("./types.js").AgentEvent) => void): () => void {
    return this.events.on(type, fn);
  }

  hook(name: HookName, fn: Parameters<HookRegistry["on"]>[1]): () => void {
    return this.hooks.on(name, fn as never);
  }

  /**
   * Answer an outstanding `clarify` elicitation for a session.
   * Call this from your UI after the user answers the agent's question.
   * The answer is delivered through the permission service as a grant with
   * the user's text as the tool result.
   */
  answerElicitation(sessionId: string, answer: string): void {
    const entry = this.elicitationResolvers.get(sessionId);
    if (entry) {
      this.elicitationResolvers.delete(sessionId);
      entry.resolve(answer);
    }
  }

  private waitForElicitation(sessionId: string, question: string): Promise<string> {
    let entry = this.elicitationResolvers.get(sessionId);
    if (!entry) {
      entry = {
        resolve: () => undefined,
        promise: new Promise<string>((resolve) => (entry!.resolve = resolve)),
      };
      this.elicitationResolvers.set(sessionId, entry);
    }
    void question;
    return entry.promise;
  }

  /* ────────────────────────────── Chat ──────────────────────────────── */

  async chat(message: string, options: { sessionId?: string } = {}): Promise<string> {
    const sessionId = options.sessionId ?? uuid();

    // MoA advisory fan-out (hermes), before the turn.
    let moaContext = "";
    if (this.config.moa?.enabled && this.config.moa.models?.length) {
      moaContext = await gatherAdvisory(
        { userMessage: message, history: [] },
        this.config.moa.models.map((m) => ({ client: this.buildClient(m), model: parseModelRef(m).model })),
        { signal: this.config.signal },
      );
    }

    const { messages } = await this.runLoop(message, [], moaContext);
    void sessionId;
    return messages[messages.length - 1]?.content ?? "";
  }

  /** Persistent thread (codex-style): history is loaded/saved across calls. */
  async chatInThread(threadId: string, message: string): Promise<string> {
    const history = await this.threads.load(threadId);
    const { messages } = await this.runLoop(message, history, "");
    await this.threads.save(threadId, messages);
    return messages[messages.length - 1]?.content ?? "";
  }

  async listThreads(): Promise<{ id: string }[]> {
    return this.threads.list();
  }

  private async runLoop(message: string, history: ChatMessage[], moaContext: string): Promise<{ messages: ChatMessage[]; final: string }> {
    // Lazy-load the skills manager to avoid importing packs at module init.
    const { SkillManager } = await import("./skills/skill.js");
    if (!this.skills) this.skills = new SkillManager();

    const { AgentLoop } = await import("./loop.js");
    const loop = new AgentLoop(this.config, {
      events: this.events,
      hooks: this.hooks,
      tools: this.tools,
      permission: this.permission,
      waitElicitation: (sid, q) => this.waitForElicitation(sid, q),
      resolveSubagent: (name) => this.subagents.resolve(name, this.enabledToolNames()),
      memoryGet: () => this.memoryStore?.all() ?? "",
      skillContext: (t) => this.skills!.buildContext(t) + (moaContext ? `\n\n${moaContext}` : ""),
      buildClient: (model) => this.buildClient(model),
    });
    // Elicitations (from the `clarify` tool) emit an "elicitation" event; the
    // host app answers them via agent.answerElicitation(sessionId, answer).
    return await loop.run(message, history);
  }

  private enabledToolNames(): string[] {
    const enabled = resolveToolsets(this.config.toolsets ?? ["universal"], this.tools.all());
    return enabled.length ? enabled : [...this.tools.all().keys()];
  }

  buildClient(model: string): ProviderClientImpl {
    const { provider, model: _modelName } = parseModelRef(model);
    const profile = getProfile(provider);
    const apiKey = this.config.apiKey ?? process.env?.[apiKeyEnvFor(provider)] ?? undefined;
    const baseUrl = this.config.baseUrl ?? undefined;
    return new ProviderClientImpl(profile, apiKey, baseUrl);
  }

  /** Current retry budget exposed for hosts that build their own client. */
  get maxRetries(): number {
    return this.config.maxRetries ?? 3;
  }
}

function apiKeyEnvFor(provider: string): string {
  switch (provider) {
    case "openai": return "OPENAI_API_KEY";
    case "anthropic": return "ANTHROPIC_API_KEY";
    case "openrouter": return "OPENROUTER_API_KEY";
    case "groq": return "GROQ_API_KEY";
    case "xai": return "XAI_API_KEY";
    case "fireworks": return "FIREWORKS_API_KEY";
    default: return `${provider.toUpperCase()}_API_KEY`;
  }
}
