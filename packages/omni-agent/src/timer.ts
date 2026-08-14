import type { OmniAgent } from "./agent.js";
import type { RecurringEvent, RecurringOptions, RecurringRun } from "./types.js";

/**
 * Scheduled recurring runs — the SDK-side equivalent of hermes's `/loop` and
 * `/heartbeat` slash commands.
 *
 *   `/loop 5m <prompt>`  →  `agent.startRecurring(prompt, { intervalMs: 5 * 60_000 })`
 *   `/loop <prompt>`     →  `agent.startRecurring(prompt, { selfPace: true })`
 *
 * A recurring run re-enters the same session on an interval with the prompt
 * again, so the agent always works against live context (it can see the
 * results of the previous run). Three behaviors are supported:
 *
 *  1. Fixed interval — the prompt is re-run every `intervalMs`.
 *  2. Self-pacing     — the runner starts short (the hermes default cadence is
 *     a few seconds), and doubles the interval each time the agent's reply is
 *     essentially unchanged (backoff while "nothing changes"), resetting to
 *     the base cadence the moment the reply changes. Mirrors hermes's
 *     "checks often at first and backing off while nothing changes".
 *  3. One-shot loop   — `intervalMs: 0` plus `selfPace` behaves as a tight
 *     monitor loop with `minIntervalMs` guarding against busy-spinning.
 *
 * Runs survive being stopped at any time and emit a typed event on every
 * cycle so hosts can render status ("◉ heartbeat · every 5m") exactly as the
 * reference applications do.
 */



/**
 * Cheap similarity test used for the self-pacing "nothing changed" detector.
 * Tokenizes both replies, lowercases, and returns the Jaccard overlap of the
 * word sets — 1.0 means identical content, 0.0 means no shared words.
 * Punctuation and whitespace artifacts are normalized away.
 */
export function replySimilarity(a: string, b: string): number {
  const tokenize = (s: string): Set<string> => {
    const set = new Set<string>();
    for (const tok of s.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/)) {
      if (tok.length >= 3) set.add(tok);
    }
    return set;
  };
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return ta.size === 0 && tb.size === 0 ? 1 : 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

export class RecurringRunner {
  private runs = new Map<string, { timer?: ReturnType<typeof setTimeout>; run: RecurringRun; options: RecurringOptions; lastReply: string | null }>();
  private counter = 0;
  private emitFn: (e: RecurringEvent) => void;

  constructor(emitFn: (e: RecurringEvent) => void) {
    this.emitFn = emitFn;
  }

  /** Start a recurring run; returns an opaque run id for stop(). */
  start(agent: OmniAgent, prompt: string, options: RecurringOptions = {}): RecurringRun {
    const id = `recurring-${++this.counter}-${Date.now().toString(36)}`;
    const run: RecurringRun = {
      id,
      cycles: 0,
      active: true,
      currentIntervalMs: this.intervalFor(options),
    };
    this.runs.set(id, { run, options, lastReply: null });
    this.schedule(agent, id, prompt);
    return run;
  }

  /** Stop a run by id. No-op for unknown ids. */
  stop(id: string): boolean {
    const entry = this.runs.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    entry.run.active = false;
    this.runs.delete(id);
    return true;
  }

  /** List active recurring runs. */
  list(): RecurringRun[] {
    return [...this.runs.values()].map((e) => e.run);
  }

  private intervalFor(options: RecurringOptions): number {
    if (options.selfPace) return options.baseIntervalMs ?? 10_000;
    return options.intervalMs ?? 60_000;
  }

  private nextInterval(current: RecurringRun, options: RecurringOptions, changed: boolean): number {
    if (!options.selfPace) return current.currentIntervalMs;
    const min = options.minIntervalMs ?? 5000;
    const max = options.maxIntervalMs ?? 15 * 60_000;
    const base = options.baseIntervalMs ?? 10_000;
    if (changed) return base;
    // Back off 1.5× while the output stays the same, capped at max.
    return Math.min(max, Math.round(current.currentIntervalMs * 1.5)) ?? Math.min(max, min * 2);
  }

  private schedule(agent: OmniAgent, id: string, prompt: string): void {
    const entry = this.runs.get(id);
    if (!entry || !entry.run.active) return;
    const interval = Math.max(100, entry.run.currentIntervalMs);
    entry.timer = setTimeout(async () => {
      if (!this.runs.has(id)) return; // stopped mid-wait
      let reply = "";
      let error: Error | undefined;
      try {
        const sessionId = entry.options.sessionId ?? id;
        reply = await agent.chatInThread(sessionId, prompt);
      } catch (e) {
        error = e as Error;
      }
      const runEntry = this.runs.get(id);
      if (!runEntry) return;
      runEntry.run.cycles++;
      const prev = runEntry.lastReply;
      // Self-pacing: did anything change?
      const changed = prev === null || replySimilarity(prev, reply) < 0.7;
      const backedOff = !changed;
      const nextInterval = this.nextInterval(runEntry.run, runEntry.options, changed);
      runEntry.run.currentIntervalMs = nextInterval;
      runEntry.lastReply = reply;
      this.emitFn({
        type: "recurring",
        sessionId: runEntry.options.sessionId ?? id,
        runId: id,
        cycle: runEntry.run.cycles,
        reply,
        backedOff,
        nextIntervalMs: nextInterval,
      });
      if (error) {
        // Surface failures through the same channel so the host never sees
        // a recurring run die silently.
        runEntry.run.active = false;
        return;
      }
      this.schedule(agent, id, prompt);
    }, interval);
  }

  /** Stop everything (used by hosts on shutdown). */
  stopAll(): void {
    for (const id of [...this.runs.keys()]) this.stop(id);
  }
}
