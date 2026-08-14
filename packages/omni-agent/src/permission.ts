import { uuid } from "./env.js";
import type { ApprovalLevel, PermissionDecision, PermissionRequest } from "./types.js";

/**
 * Permission service — from openCode's `internal/permission`:
 * per-tool PermissionRequest → Grant / GrantPersistent / Deny / Request.
 *
 * - "auto"  → granted immediately
 * - "ask"   → paused until the host app answers (elicitation-style)
 * - "deny"  → refused; the refusal is surfaced to the model as the tool result
 */
export type { ApprovalLevel };

export class PermissionService {
  private grants = new Map<string, ApprovalLevel>(); // persistent per-tool grants
  private sessionGrants = new Map<string, Map<string, ApprovalLevel>>(); // per-session
  private pending = new Map<string, (decision: PermissionDecision) => void>();

  constructor(private defaultLevel: ApprovalLevel = "auto", initialGrants?: Record<string, ApprovalLevel>) {
    if (initialGrants) for (const [tool, level] of Object.entries(initialGrants)) this.grants.set(tool, level);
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
  request(req: Omit<PermissionRequest, "id">): { decision: PermissionDecision | null; requestId: string | null; pending: boolean } {
    const level = this.resolveLevel(req.sessionId, req.toolName);
    if (level === "auto") return { decision: { granted: true }, requestId: null, pending: false };
    if (level === "deny") return { decision: this.deny(req.toolName), requestId: null, pending: false };
    const id = uuid();
    const pending = new Promise<PermissionDecision>((resolve) => this.pending.set(id, resolve));
    const requestId = id;
    void pending; // host resolves via answer(id, decision)
    return { decision: null, requestId: id, pending: true };
  }

  /** Resolve the effective approval level for a tool in a session. */
  private resolveLevel(sessionId: string, toolName: string): ApprovalLevel {
    return this.sessionGrants.get(sessionId)?.get(toolName) ?? this.grants.get(toolName) ?? this.defaultLevel;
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
