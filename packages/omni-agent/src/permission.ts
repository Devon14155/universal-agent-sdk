import { uuid } from "./env.js";
import type { ApprovalLevel, PermissionDecision, PermissionRequest } from "./types.js";

/**
 * Permission service — merged best-of-breed from the three references:
 *
 *  - openCode `internal/permission`: per-tool PermissionRequest →
 *    Grant / GrantPersistent / Deny / Request (auto / ask / deny levels).
 *  - hermes-agent `tools/approval.py` DANGEROUS_PATTERNS: shell commands
 *    are scanned against destructive-command regexes; matches auto-escalate
 *    to "ask" even when the tool is configured auto-approve — and are never
 *    silently denied, so an auto mode never executes a destructive command
 *    without human approval.
 *  - Codex CLI `approval_policy`: per-tool deny/allow patterns — a command
 *    matching a tool's deny patterns is refused outright; matching an allow
 *    pattern overrides denial. Tool-specific config (Codex
 *    `approval-mode.per-tool`) is honored.
 */
export type { ApprovalLevel };

/**
 * Dangerous command patterns — hermes DANGEROUS_PATTERNS adapted:
 * (regex, human-readable description) pairs. A shell command matching any of
 * these escalates from auto → ask (or deny → explicit refusal text).
 */
export const DANGEROUS_PATTERNS: [RegExp, string][] = [
  [/rm\s+(-[a-z]*[rf][a-z]*\s+)*(-[a-z]*[rf][a-z]*\s+)*(\/|[a-z\/]*\.\.)?[^-][^\s|;]*\/?/i, "recursive/unforced deletion"],
  [/rm\s+-[a-zA-Z]*i*[a-zA-Z]*\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+/i, "forced deletion with -f"],
  [/>+\s*\/(?:etc|dev\/|proc\/|sys\/|bin\/|sbin\/|usr\/lib|boot)/, "destructive redirect into system directories"],
  [/\b(?:mkfs|dd|blkdiscard|badblocks)\b/, "disk formatting or zeroing (mkfs/dd)"],
  [/\bDROP\s+TABLE\b|\bDROP\s+DATABASE\b/i, "destructive SQL (DROP TABLE/DATABASE)"],
  [/\bDELETE\s+FROM\b(?![^;]{0,40}\bWHERE\b)/i, "SQL DELETE without WHERE clause"],
  [/\b(?:systemctl|service)\s+(?:disable|enable|stop|restart)\b/, "system service manipulation"],
  [/\b(?:chmod|chown)\s+(-R\s+)?777\b/, "overly permissive chmod 777"],
  [/\b(?:crontab|at\s|nohup\s|&\s*$)/, "schedule/background persistence (crontab/at/nohup)"],
  [/\bcurl\s+[^|;]*\|\s*(?:ba)?sh\b|\bwget\s+[^|;]*\|\s*(?:ba)?sh\b/, "remote code execution (curl/wget piped to shell)"],
  [/\bsudo\b/, "privilege escalation (sudo)"],
  [/\binitctl\b|\bupdate-rc\.d\b|\blaunchctl\s+load\b/, "init/launchd manipulation"],
];

/**
 * Codex-style approval policy: per-tool rule sets. A tool-level deny pattern
 * refuses the request outright; an allow pattern re-grants it; combined with
 * the tool-level ApprovalLevel they form the final decision.
 */
export interface ApprovalPolicy {
  /** Default level for tools not listed in `tools`. */
  default?: ApprovalLevel;
  /** Per-tool policy: level plus optional command-pattern rules. */
  tools?: Record<
    string,
    {
      /** Tool-level approval level (overrides the service default). */
      level?: ApprovalLevel;
      /** Regexes: a matching argument value DENIES the request. */
      denyPatterns?: string[];
      /** Regexes: a matching argument value ALLOWS the request outright. */
      allowPatterns?: string[];
    }
  >;
  /** When true, dangerous-pattern matches escalate auto → ask (default true). */
  dangerousPatternEscalation?: boolean;
}

export class PermissionService {
  private grants = new Map<string, ApprovalLevel>();
  private sessionGrants = new Map<string, Map<string, ApprovalLevel>>();
  private pending = new Map<string, (decision: PermissionDecision) => void>();
  private policy: ApprovalPolicy;

  constructor(private defaultLevel: ApprovalLevel = "auto", initialGrants?: Record<string, ApprovalLevel>, policy?: ApprovalPolicy) {
    if (initialGrants) for (const [tool, level] of Object.entries(initialGrants)) this.grants.set(tool, level);
    this.policy = policy ?? {};
  }

  /** Replace or extend the approval policy at runtime (Codex approval-mode update). */
  setPolicy(policy: ApprovalPolicy): void {
    this.policy = policy;
  }

  /** Persistent grant — applies to every session (openCode GrantPersistant). */
  grantPersistant(toolName: string, level: ApprovalLevel): void {
    this.grants.set(toolName, level);
  }

  /** Grant for the current session only. */
  grantSession(sessionId: string, toolName: string, level: ApprovalLevel): void {
    let map = this.sessionGrants.get(sessionId);
    if (!map) {
      map = new Map();
      this.sessionGrants.set(sessionId, map);
    }
    map.set(toolName, level);
  }

  deny(toolName: string, rationale?: string): PermissionDecision {
    return { granted: false, rationale: rationale ?? `Permission denied for tool "${toolName}".` };
  }

  /**
   * Evaluate a permission request. Resolves synchronously for auto/deny;
   * returns a promise only when the level is "ask" — the host app must call
   * `answer()` to unblock the agent.
   */
  request(req: Omit<PermissionRequest, "id">): { decision: PermissionDecision | null; requestId: string | null; pending: boolean; escalationReason?: string } {
    const level = this.resolveLevel(req.sessionId, req.toolName);

    // Codex approval policy: per-tool allow/deny argument patterns.
    const toolPolicy = this.policy.tools?.[req.toolName];
    if (toolPolicy) {
      const argv = this.flattenArgs(req.args);
      for (const p of toolPolicy.allowPatterns ?? []) if (new RegExp(p).test(argv) && argv) return { decision: { granted: true }, requestId: null, pending: false };
      for (const p of toolPolicy.denyPatterns ?? []) if (new RegExp(p).test(argv) && argv) return { decision: this.deny(req.toolName, `Request denied by approval policy pattern "${p}"`), requestId: null, pending: false };
      if (toolPolicy.level) return this.finalize(toolPolicy.level, req);
    }

    // hermes dangerous-pattern escalation: auto-approve never covers
    // destructive commands — they always surface to the human.
    if (this.policy.dangerousPatternEscalation !== false) {
      const match = this.matchDangerous(req);
      if (match) {
        if (level === "deny") return { decision: this.deny(req.toolName, `Dangerous command refused: ${match}`), requestId: null, pending: false };
        // escalate auto → ask; leave ask alone
        if (level === "auto") return this.finalize("ask", req, match);
      }
    }
    return this.finalize(level, req);
  }

  private finalize(level: ApprovalLevel, req: Omit<PermissionRequest, "id">, escalationReason?: string): { decision: PermissionDecision | null; requestId: string | null; pending: boolean; escalationReason?: string } {
    if (level === "auto") return { decision: { granted: true }, requestId: null, pending: false };
    if (level === "deny") return { decision: this.deny(req.toolName), requestId: null, pending: false };
    const id = uuid();
    void new Promise<PermissionDecision>((resolve) => this.pending.set(id, resolve));
    return { decision: null, requestId: id, pending: true, escalationReason };
  }

  /** hermes DANGEROUS_PATTERNS scan over the request's string arguments. */
  private matchDangerous(req: Omit<PermissionRequest, "id">): string | null {
    const argv = this.flattenArgs(req.args);
    for (const [re, desc] of DANGEROUS_PATTERNS) if (re.test(argv)) return desc;
    return null;
  }

  /** Flatten args into one string for pattern matching (order-independent). */
  private flattenArgs(args: Record<string, unknown>): string {
    const parts: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") parts.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") for (const child of Object.values(v as Record<string, unknown>)) walk(child);
    };
    walk(args);
    return parts.join(" ");
  }

  /** Resolve the effective approval level for a tool in a session. */
  private resolveLevel(sessionId: string, toolName: string): ApprovalLevel {
    return this.sessionGrants.get(sessionId)?.get(toolName) ?? this.grants.get(toolName) ?? this.policy.default ?? this.defaultLevel;
  }

  /** Called by the host app / UI to answer an outstanding permission question. */
  answer(requestId: string, decision: PermissionDecision): void {
    const fn = this.pending.get(requestId);
    if (fn) {
      this.pending.delete(requestId);
      fn(decision);
    }
  }

  /** Wait for an outstanding ask-level decision (used internally by the loop). */
  awaitDecision(requestId: string): Promise<PermissionDecision> {
    return new Promise((resolve) => {
      this.pending.set(requestId, resolve);
    });
  }
}
