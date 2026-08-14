import { uuid } from "./env.js";
import { AgentEvents } from "./events.js";
import { HookRegistry, type HookName } from "./hooks.js";
import { resolveToolsets } from "./tools/tool.js";
import { MemoryStore } from "./memory/memory.js";
import { gatherAdvisory } from "./moa.js";
import { PermissionService, type ApprovalLevel } from "./permission.js";
import { ProviderClientImpl } from "./providers/client.js";
import { getProfile, parseModelRef } from "./providers/registry.js";
import { CheckpointStore } from "./checkpoint.js";
import { SubagentRegistry } from "./subagent.js";
import { ThreadStore } from "./thread.js";
import { TodoStore } from "./todo.js";
import { ToolRegistry, registerUniversalTools, registerCodeTools, applyPatchTool, webFetchTool, makeVerifyTaskTool, makeCheckpointTool, sessionSearchTool } from "./tools/registry.js";
import { toolset, attachTodoStore, attachShellConfig } from "./tools/tool.js";
import { discoverInstructions } from "./instructions.js";
import { loadPlugins } from "./plugins.js";
import { RecurringRunner } from "./timer.js";
import type { RecurringOptions, RecurringRun } from "./types.js";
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
  private todoStore?: TodoStore;
  private checkpointStore?: CheckpointStore;
  private skills?: import("./skills/skill.js").SkillManager;
  private recur: RecurringRunner;
  /** In-memory last-turn buffer keyed by session id, for undo() on non-thread chats. */
  private lastTurns = new Map<string, { user: string; assistant: string }>();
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
    // Recurring runs (hermes /loop + /heartbeat semantics) emit on the same
    // event stream as everything else.
    this.recur = new RecurringRunner((e) => this.events.emit(e));
  }

  static async create(config: OmniAgentConfig): Promise<OmniAgent> {
    const agent = new OmniAgent(config);
    await agent.bootstrap();
    return agent;
  }

  /** Sync factory when hosts don't need async init (plugins/instructions skipped). */
  static createSync(config: OmniAgentConfig): OmniAgent {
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
      "todo", "clarify", "memory", "session_search", "read_file", "write_file",
      "web_search", "calculate", "delegate_task",
    ], { description: "Universal general-assistant bundle (no coding tools).", compose: ["research", "files"] });
    toolset(this.tools, "research", ["web_search", "todo", "calculate"], { description: "Web research and verification tools." });
    toolset(this.tools, "files", ["read_file", "write_file"], { description: "File reading and writing." });
    toolset(this.tools, "code", ["shell", "execute_code", "read_file", "write_file"], { description: "Opt-in coding tools: shell + code execution. Requires permission policy review." });
    toolset(this.tools, "all", ["universal", "code"], { description: "Universal + coding tools. Only enable when you trust the agent." });

    // v0.3.0 extended tools: surgical patching (Codex), URL fetching
    // (openCode), verification (hermes), and checkpoint inspection.
    this.tools.register(applyPatchTool);
    this.tools.register(webFetchTool);
    this.tools.register(sessionSearchTool);
    if (this.config.verifier) this.tools.register(makeVerifyTaskTool(this.config.verifier));
    if (this.checkpointStore) this.tools.register(makeCheckpointTool(this.checkpointStore));

    // openCode ShellConfig: route the configured shell binary/args into the
    // shell tool on every call.
    if (this.config.shellConfig) {
      const shell = this.tools.get("shell");
      if (shell) attachShellConfig(shell, this.config.shellConfig);
    }
  }

  /** Full async bootstrap: todo store, checkpoints, instructions, plugins. */
  private async bootstrap(): Promise<void> {
    // State stores first: bootstrapTools() registers the checkpoint and todo
    // tool wiring, so the stores must exist before registration runs.
    this.setupCheckpoints();
    this.setupTodoStore();
    this.bootstrapTools();
    await this.loadInstructions();
    await this.loadPlugins();
  }

  private setupTodoStore(): void {
    // Persistent todo store (hermes TodoStore): survives compaction because
    // the loop re-injects the preserved list under a stable header. Independent
    // of the memory tool — a host can disable long-term memory and still keep
    // per-session todo tracking (or disable todos explicitly).
    if (this.config.todo?.enabled === false) return;
    const persistPath =
      this.config.todo?.persistPath ??
      (this.config.memory?.enabled !== false && this.config.memory?.path ? this.config.memory.path.replace(/\.(json|md)$/, "") + ".todos.json" : undefined);
    this.todoStore = new TodoStore({ persistPath });
    const todo = this.tools.get("todo");
    if (todo) attachTodoStore(todo, this.todoStore);
  }

  private setupCheckpoints(): void {
    if (this.config.checkpoints?.enabled) {
      this.checkpointStore = new CheckpointStore({ dir: this.config.checkpoints.dir, maxAgeHours: this.config.checkpoints.maxAgeHours });
    }
  }

  private async loadInstructions(): Promise<void> {
    // Codex AGENTS.md + openCode defaultContextPaths: discover instruction
    // docs near cwd unless the host opts out or overrides with explicit paths.
    if (this.config.discoverInstructions === false) return;
    const paths = this.config.instructionsPaths ?? [process.cwd()];
    let combined = "";
    try {
      combined = await discoverInstructions(process.cwd(), { paths });
    } catch {
      // Never fail startup over missing docs.
    }
    if (combined) {
      this.config.instructions = [this.config.instructions ?? "", "# Discovered Instruction Documents\n\n" + combined].join("\n\n");
    }
  }

  private async loadPlugins(): Promise<void> {
    if (!this.config.pluginsDirs?.length) return;
    try {
      await loadPlugins(this.config.pluginsDirs, this, this.tools);
    } catch (err) {
      this.events.emit({ type: "error", sessionId: "init", error: err as Error });
    }
  }

  /** Access the todo store for the re-injection hook used by the loop. */
  getTodoStore(): TodoStore | undefined {
    return this.todoStore;
  }

  /** Access the checkpoint store for the loop's pre-mutation snapshots. */
  getCheckpointStore(): CheckpointStore | undefined {
    return this.checkpointStore;
  }

  /** Access the thread store used for persistence and cross-session search. */
  getThreadStore(): ThreadStore {
    return this.threads;
  }

  /** Set the approval policy at runtime (Codex approval-mode update). */
  setApprovalPolicy(policy: import("./permission.js").ApprovalPolicy): void {
    this.permission.setPolicy(policy);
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
  /**
   * Emit an event on the agent's typed event stream. Hosts and graph nodes
   * surface progress through this same channel (graph step / interrupt events
   * are emitted via it).
   */
  emit(e: import("./types.js").AgentEvent): void {
    this.events.emit(e);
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
    const reply = messages[messages.length - 1]?.content ?? "";
    this.lastTurns.set(sessionId, { user: message, assistant: reply });
    return reply;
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
      todoStore: this.todoStore,
      checkpointStore: this.checkpointStore,
      threadStore: this.threads,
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

  /* ──────────────────────── Session commands ───────────────────────────
   * Hermes slash-command semantics as first-class SDK methods:
   *   /undo          →  undo(sessionId)
   *   /steer <note>  →  steer(sessionId, note)
   *   /loop [N] <p>  →  startRecurring(prompt, opts)
   */

  /**
   * Remove the last user/assistant exchange from a persisted thread — hermes
   * `/undo`. Non-thread sessions keep their last turn in memory instead.
   */
  async undo(sessionId: string): Promise<boolean> {
    const inMemory = this.lastTurns.get(sessionId);
    if (inMemory) {
      this.lastTurns.delete(sessionId);
      return true;
    }
    const msgs = await this.threads.load(sessionId);
    if (!msgs.length) return false;
    // Strip trailing assistant message and the user message that triggered it.
    let n = 0;
    if (msgs[msgs.length - 1]?.role === "assistant") n++;
    if (msgs[msgs.length - n - 1]?.role === "user") n++;
    if (!n) return false;
    await this.threads.save(sessionId, msgs.slice(0, msgs.length - n));
    return true;
  }

  /**
   * Inject a mid-run note into the next turn of a session — hermes `/steer`.
   * The note arrives as a user message after the next tool call completes,
   * so the agent's current execution is never interrupted.
   */
  async steer(sessionId: string, note: string): Promise<void> {
    const history = await this.threads.load(sessionId);
    await this.threads.save(sessionId, [
      ...history,
      { role: "user", content: `Steering note: ${note}` },
    ]);
  }

  /**
   * Start a recurring run — hermes `/loop 5m <prompt>` and `/loop <prompt>`
   * (self-pacing). Re-runs the prompt in the same thread on every cycle so
   * the agent always sees the results of the previous run.
   *
   *   agent.startRecurring("check the dashboard and report anomalies", {
   *     intervalMs: 5 * 60_000,
   *   });
   *   agent.startRecurring("is there anything new in my inbox?", {
   *     selfPace: true,          // check often, back off while quiet
   *     baseIntervalMs: 5_000,   // start fast
   *     maxIntervalMs: 15 * 60_000,
   *   });
   */
  startRecurring(prompt: string, options: RecurringOptions = {}): RecurringRun {
    return this.recur.start(this, prompt, options);
  }

  /** Stop a recurring run by id. */
  stopRecurring(id: string): boolean {
    return this.recur.stop(id);
  }

  /** List active recurring runs. */
  listRecurring(): RecurringRun[] {
    return this.recur.list();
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
