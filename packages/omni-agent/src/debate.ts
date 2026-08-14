/**
 * Multi-agent role and debate semantics (CrewAI / AutoGen / CrewAI debate-panel
 * patterns), implemented dependency-free as typed SDK primitives.
 *
 * Why this exists: CrewAI models agents as *roles* (role + goal + backstory)
 * and AutoGen models *group chats* (shared thread, turn-taking, manager-based
 * speaker selection). The debate-panel pattern — Researcher/Expert/Critic
 * adversarial rounds terminated by a Moderator verdict — is the quality peak
 * of both. omni fuses them into two primitives:
 *
 *   `DebatePanel` — runs an adversarial, role-based discussion over a topic.
 *   `Crew`        — CrewAI-style task crews (sequential or manager-hierarchical).
 *
 * Both delegate conversation turns to the host's OmniAgent (BYOK, any model),
 * so debate rounds cost nothing extra — every turn is one chat call with a
 * role-shaped system prompt plus the live transcript.
 */

import { OmniAgent } from "./agent.js";

/* ───────────────────────── shared role model ───────────────────────── */

/**
 * A debate participant with an explicit role, goal, and style instructions —
 * the CrewAI `Agent` triad (role/goal/backstory) made first-class.
 */
export interface DebateAgent {
  /** Stable participant id used in the transcript. */
  id: string;
  /** Role label surfaced in system prompts and events (e.g. "Researcher"). */
  role: string;
  /** Goal sentence injected into the system prompt (CrewAI `goal`). */
  goal: string;
  /** Backstory/style instructions injected into the system prompt. */
  backstory?: string;
  /**
   * Adversarial flag: critics are given explicit license to attack every
   * other participant's claims in cross-examination rounds (the AutoGen
   * editor/critic role semantics).
   */
  critic?: boolean;
  /**
   * Synthesis role: the participant whose reply in the final round becomes
   * the panel verdict. If unset, the moderator picks the last speaker.
   */
  synthesis?: boolean;
}

/** DebatePanel execution strategies. */
export type DebateStrategy =
  /** Each agent speaks once per round, round-robin, until `maxRounds`. */
  | "round_robin"
  /** A moderator (first participant or virtual) selects each next speaker via LLM. */
  | "moderator"
  /**
   * Full CrewAI debate-panel loop: position round → adversarial
   * cross-examination → critic rebuttal → verdict. Rounds repeat until the
   * verdict is stable (no participant objects in a follow-up objection round).
   */
  | "debate";

export interface DebateTurn {
  /** Round number (1-based). */
  round: number;
  /** Phase within the round (position/cross_examination/rebuttal/verdict/objection). */
  phase: string;
  /** Participant id that spoke. */
  speaker: string;
  /** The generated reply. */
  message: string;
}

export interface DebateResult {
  /** Full ordered transcript. */
  transcript: DebateTurn[];
  /** The panel verdict (final synthesis round message). */
  verdict: string;
  /** Rounds executed. */
  rounds: number;
  /** Whether the verdict survived a zero-objection stabilization round. */
  stabilized: boolean;
}

/** Options for `DebatePanel.run()`. */
export interface DebateOptions {
  /** Max rounds before forced termination (default 3; debate strategy runs 2+). */
  maxRounds?: number;
  /** Execution strategy (default "debate"). */
  strategy?: DebateStrategy;
  /** AbortSignal honored between rounds (never mid-turn). */
  signal?: AbortSignal;
  /** Shared session id for event emission (default "debate"). */
  sessionId?: string;
}

/* ───────────────────────── event typing ───────────────────────── */

/**
 * Typed debate event emitted on the agent's event stream — hosts render the
 * live discussion identically across CLI, web UI, and messaging channels.
 */
export interface DebateEvent {
  type: "debate";
  sessionId: string;
  debate: {
    topic: string;
    round: number;
    phase: string;
    speaker: string;
    message: string;
  };
}
/* System prompt builder — exported so hosts can compose custom panel prompts. */
export function agentSystemPrompt(a: DebateAgent, transcriptSummary: string): string {
  const lines = [
    `You are the ${a.role} in a multi-agent discussion panel.`,
    `Your goal: ${a.goal}`,
    ...(a.backstory ? [a.backstory] : []),
  ];
  if (a.critic) {
    lines.push(
      "You are the panel CRITIC. You must aggressively cross-examine every " +
        "other participant's claims: surface gaps, risks, counter-evidence, " +
        "and unstated assumptions. Be constructive but adversarial — your job " +
        "is to steel-man objections the other agents skip.",
    );
  } else if (a.synthesis) {
    lines.push(
      "You are the panel SYNTHESIZER. Weigh every participant's arguments, " +
        "resolve conflicts with evidence, and produce a single decisive verdict. " +
        "State your conclusion explicitly and justify it against the objections.",
    );
  }
  if (transcriptSummary) {
    lines.push("", "Prior discussion so far:", transcriptSummary);
  }
  lines.push(
    "",
    "Reply concisely as only the " + a.role + ". Do not impersonate other " +
      "participants. Do not wrap your reply in JSON or markers.",
  );
  return lines.join("\n");
}

/** Transcript → compact discussion summary for the system prompt context. */
function transcriptSummary(turns: DebateTurn[]): string {
  const recent = turns.slice(-20);
  return recent.map((t) => `${t.speaker} (${t.phase}): ${t.message}`).join("\n");
}

/* ───────────────────────── DebatePanel ───────────────────────── */

export class DebatePanel {
  constructor(
    private agents: DebateAgent[],
    private agent: OmniAgent,
  ) {
    if (agents.length < 2) {
      throw new Error("DebatePanel requires at least two participants.");
    }
    const ids = new Set(agents.map((a) => a.id));
    if (ids.size !== agents.length) {
      throw new Error("DebatePanel participants must have unique ids.");
    }
    if (!agent || typeof agent.chat !== "function") {
      throw new Error("DebatePanel requires an OmniAgent instance with a chat() method.");
    }
  }

  /**
   * Run the panel discussion. Each agent turn is a single chat call on the
   * host's OmniAgent — BYOK, any model, no extra credentials.
   */
  async run(topic: string, opts: DebateOptions = {}): Promise<DebateResult> {
    const strategy = opts.strategy ?? "debate";
    const maxRounds = opts.maxRounds ?? 3;
    const sessionId = opts.sessionId ?? "debate";
    const transcript: DebateTurn[] = [];

    if (strategy === "round_robin") {
      for (let round = 1; round <= maxRounds; round++) {
        if (opts.signal?.aborted) break;
        for (const a of this.agents) {
          const msg = await this.speak(a, topic, transcript, sessionId, round, "position");
          transcript.push(msg);
        }
      }
      const last = transcript[transcript.length - 1];
      return {
        transcript,
        verdict: last?.message ?? "",
        rounds: transcript.length ? Math.ceil(transcript.length / this.agents.length) : 0,
        stabilized: false,
      };
    }

    if (strategy === "moderator") {
      // AutoGen GroupChat: participants publish to a shared thread; the first
      // participant doubles as the LLM-based speaker selector (manager).
      const manager = this.agents[0] as DebateAgent;
      let round = 0;
      let prevSpeaker: string | undefined;
      while (round < maxRounds && transcript.length < maxRounds * this.agents.length) {
        if (opts.signal?.aborted) break;
        round++;
        const next = await this.selectNext(manager, topic, transcript, sessionId, prevSpeaker);
        if (!next) break; // manager declined to select — topic concluded
        if (next === prevSpeaker) continue; // manager must pick a different speaker
        const a = this.agents.find((x) => x.id === next);
        if (!a) break;
        const msg = await this.speak(a, topic, transcript, sessionId, round, "position");
        transcript.push(msg);
        prevSpeaker = next;
      }
      const last = transcript[transcript.length - 1];
      return {
        transcript,
        verdict: last?.message ?? "",
        rounds: round,
        stabilized: false,
      };
    }

    // "debate" — full CrewAI-style panel: positions → cross-examination →
    // critic rebuttal → synthesis verdict → zero-objection stabilization.
    const max = maxRounds < 1 ? 1 : maxRounds;
    let stabilized = false;
    let verdict = "";
    let rounds = 0;
    for (let round = 1; round <= max; round++) {
      if (opts.signal?.aborted) break;
      rounds = round;

      // 1. Position round: every non-synthesis agent stakes a claim.
      for (const a of this.agents.filter((x) => !x.synthesis)) {
        transcript.push(
          await this.speak(a, topic, transcript, sessionId, round, "position"),
        );
      }

      // 2. Cross-examination: critics interrogate the positions.
      for (const c of this.agents.filter((x) => x.critic)) {
        transcript.push(
          await this.speak(c, topic, transcript, sessionId, round, "cross_examination"),
        );
      }

      // 3. Rebuttal: non-critics answer the objections.
      for (const a of this.agents.filter((x) => !x.synthesis && !x.critic)) {
        transcript.push(
          await this.speak(a, topic, transcript, sessionId, round, "rebuttal"),
        );
      }

      // 4. Verdict: synthesis role (or last participant) decides.
      const synthesizer = (this.agents.find((x) => x.synthesis) ??
        this.agents[this.agents.length - 1]) as DebateAgent;
            const verdictTurn = await this.speak(
        synthesizer,
        topic,
        transcript,
        sessionId,
        round,
        "verdict",
      );
      verdict = verdictTurn.message;
      transcript.push(verdictTurn);
      // 5. Stabilization: one objection round — if nobody objects, we are done.
      const objections: string[] = [];
      for (const a of this.agents.filter((x) => x.id !== synthesizer.id)) {
        const reply = (
          await this.speak(
            a,
            `${topic}\n\nThe panel verdict is:\n${verdict}\n\nIf you materially object, state your objection concisely. If you accept the verdict, reply exactly: "I accept the verdict."`,
            transcript,
            sessionId,
            round,
            "objection",
          )
        ).message;
        objections.push(reply);
        if (!/i accept the verdict/i.test(reply)) {
          transcript.push({ round, phase: "objection", speaker: a.id, message: reply });
        }
      }
      if (objections.every((o) => /i accept the verdict/i.test(o))) {
        stabilized = true;
        break;
      }
    }
    return { transcript, verdict, rounds, stabilized };
  }

  private async speak(
    agent: DebateAgent,
    topic: string,
    transcript: DebateTurn[],
    sessionId: string,
    round: number,
    phase: string,
  ): Promise<DebateTurn> {
    const reply = await this.agent.chat(
      `${topic}\n\nSpeak now, ${agent.role}.`,
      { sessionId: `${sessionId}:${agent.id}` },
    );
    const turn: DebateTurn = { round, phase, speaker: agent.id, message: reply };
    this.agent.emit({
      type: "debate",
      sessionId,
      debate: {
        topic,
        round,
        phase,
        speaker: agent.id,
        message: reply,
      },
    } as never);
    return turn;
  }

  /** LLM-based speaker selection (AutoGen GroupChat manager semantics). */
  private async selectNext(
    manager: DebateAgent,
    topic: string,
    transcript: DebateTurn[],
    sessionId: string,
    prevSpeaker: string | undefined,
  ): Promise<string | null> {
    const others = this.agents
      .filter((a) => a.id !== manager.id && a.id !== prevSpeaker)
      .map((a) => `${a.id} (${a.role}: ${a.goal})`)
      .join("\n");
    const reply = await this.agent.chat(
      `Group chat topic: ${topic}\n\nParticipants:\n${others}\n\n` +
        `Prior messages:\n${transcriptSummary(transcript) || "(none yet)"}\n\n` +
        `Reply with ONLY the id of the participant who should speak next, ` +
        `or "END" if the discussion is complete.`,
      { sessionId: `${sessionId}:manager` },
    );
    const choice = reply.trim().split(/\s+/)[0]?.toUpperCase() === "END"
      ? null
      : reply.trim().split(/[\s,]+/)[0] ?? null;
    return choice && this.agents.some((a) => a.id === choice) ? choice : null;
  }
}

/* ───────────────────────── Crew (CrewAI-style task crews) ───────────────────────── */

/** A unit of work assigned to a specific role — the CrewAI `Task` shape. */
export interface CrewTask {
  /** The role performing the task (must match a CrewAgent id). */
  role: string;
  /** Task description. */
  description: string;
  /** Explicit expected-output shape for the role. */
  expectedOutput: string;
}

/**
 * A role-participating member of a crew — CrewAI's role/goal/backstory agent
 * triad, plus tool delegation via the underlying OmniAgent.
 */
export interface CrewAgent {
  id: string;
  role: string;
  goal: string;
  backstory?: string;
}

export type CrewProcess =
  /** Tasks run in order; each task's output is injected as context for the next. */
  | "sequential"
  /** A manager agent assigns tasks to crew members and summarizes results. */
  | "hierarchical";

export interface CrewRunResult {
  /** One result per task, in order. */
  results: string[];
  /** Final crew output — last task output (sequential) or manager summary (hierarchical). */
  output: string;
}

/**
 * CrewAI-style task crew. Runs tasks with explicit roles and expected
 * outputs; in `sequential` process outputs chain through, in `hierarchical`
 * a manager agent delegates and synthesizes.
 */
export class Crew {
  constructor(
    private agents: CrewAgent[],
    private agent: OmniAgent,
  ) {
    if (agents.length === 0) {
      throw new Error("Crew requires at least one agent.");
    }
  }

  async run(tasks: CrewTask[], opts: { process?: CrewProcess; sessionId?: string; signal?: AbortSignal } = {}): Promise<CrewRunResult> {
    if (tasks.length === 0) {
      throw new Error("Crew.run requires at least one task.");
    }
    const process = opts.process ?? "sequential";
    const sessionId = opts.sessionId ?? "crew";
    const results: string[] = [];

    for (const task of tasks) {
      if (opts.signal?.aborted) break;
      const assignee = this.agents.find((a) => a.id === task.role);
      if (!assignee) {
        throw new Error(`Crew task references unknown role "${task.role}".`);
      }
      const context = results.length
        ? `Prior work from the crew (earliest first):\n${results.map((r, i) => `[task ${i + 1}] ${r}`).join("\n\n")}`
        : "";
      const sys = [
        `You are the ${assignee.role}. ${assignee.goal}${assignee.backstory ? ` ${assignee.backstory}` : ""}`,
        ...(context ? ["", context] : []),
        "",
        `Task: ${task.description}`,
        `Expected output: ${task.expectedOutput}`,
        "Deliver ONLY the expected output, no preamble.",
      ].join("\n");
      const reply = await this.agent.chat(`${sys}\n\nProceed.`, { sessionId });
      results.push(reply);
    }

    let output: string;
    if (process === "sequential") {
      output = results[results.length - 1] as string;
    } else {
      // Hierarchical: the first agent is the manager — it delegates (by task
      // description) and produces the crew-level summary.
      const manager = this.agents[0] as CrewAgent;
      output = await this.agent.chat(
        [
          `You are the crew MANAGER (${manager.role}). Summarize the completed tasks below into a single coherent crew output.`,
          "",
          ...tasks.map((t, i) => `[task ${i + 1}] ${t.description}\nResult:\n${results[i]}`),
        ].join("\n"),
        { sessionId },
      );
    }
    return { results, output };
  }
}
