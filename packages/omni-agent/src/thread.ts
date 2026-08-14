import { ensureDir, listFiles, readTextFile, writeTextFile } from "./env.js";
import type { ChatMessage } from "./types.js";

export interface ThreadSearchResult {
  /** Session id the match belongs to. */
  id: string;
  /** Title of the thread, if any. */
  title?: string;
  /** Snippet of the matching message content. */
  snippet: string;
  /** Match count across all messages in this thread. */
  matches: number;
}

/**
 * Threads — codex-style persisted conversations (sessions under ~/.codex).
 * Each thread keeps its message history on disk (trimmed to the last 200
 * messages on save to bound file size) and is reloaded verbatim on restore;
 * long-turn summarization happens in the loop's context compaction instead.
 * Node-only; skipped in browsers.
 */

export class ThreadStore {
  private baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? ".omni-threads";
  }

  private pathFor(sessionId: string): string {
    return `${this.baseDir}/${sessionId}.json`;
  }

  async list(): Promise<{ id: string; title?: string; updatedAt?: string }[]> {
    try {
      const entries = await listFiles(this.baseDir);
      return entries
        .filter((f: string) => f.endsWith(".json"))
        .map((f: string) => ({ id: f.slice(0, -5) }));
    } catch {
      return [];
    }
  }

  async load(sessionId: string): Promise<ChatMessage[]> {
    try {
      return JSON.parse(await readTextFile(this.pathFor(sessionId))) as ChatMessage[];
    } catch {
      return [];
    }
  }

  /**
   * hermes session_search (FTS5) — search the content of past threads.
   * Lightweight grep/FTS-lite: multi-word queries must ALL appear
   * (case-insensitive) in a message. Returns the best snippet per thread,
   * ordered by match count. No external dependency — the SDK stays portable.
   */
  async search(query: string, options: { limit?: number } = {}): Promise<ThreadSearchResult[]> {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (!terms.length) return [];
    const limit = options.limit ?? 20;
    const results: ThreadSearchResult[] = [];
    let sessions: string[];
    try {
      sessions = await listFiles(this.baseDir);
    } catch {
      return [];
    }
    for (const f of sessions) {
      if (!f.endsWith(".json")) continue;
      const sessionId = f.slice(0, -5);
      let msgs: ChatMessage[];
      try {
        msgs = await this.load(sessionId);
      } catch {
        continue;
      }
      let matches = 0;
      let snippet = "";
      for (const m of msgs) {
        if (!m.content) continue;
        const lower = m.content.toLowerCase();
        if (terms.every((t) => lower.includes(t))) {
          matches++;
          if (!snippet) snippet = m.content;
        }
      }
      if (matches) {
        // Keep a readable head snippet at most 200 chars.
        const s = snippet.length > 200 ? `${snippet.slice(0, 200)}…` : snippet;
        results.push({ id: sessionId, snippet: s, matches });
      }
    }
    return results.sort((a, b) => b.matches - a.matches).slice(0, limit);
  }

  async save(sessionId: string, messages: ChatMessage[]): Promise<void> {
    await ensureDir(this.pathFor(sessionId));
    // Keep at most 200 raw messages on disk to bound file size.
    const trimmed = messages.length > 200 ? messages.slice(messages.length - 200) : messages;
    await writeTextFile(this.pathFor(sessionId), JSON.stringify(trimmed, null, 1));
  }

  /** Directory used for persistence (read-only accessor, for search wiring). */
  get baseDirectory(): string {
    return this.baseDir;
  }
}
