import { ensureDir, listFiles, readTextFile, writeTextFile } from "./env.js";
import type { ChatMessage } from "./types.js";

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

  async save(sessionId: string, messages: ChatMessage[]): Promise<void> {
    await ensureDir(this.pathFor(sessionId));
    // Keep at most 200 raw messages on disk to bound file size.
    const trimmed = messages.length > 200 ? messages.slice(messages.length - 200) : messages;
    await writeTextFile(this.pathFor(sessionId), JSON.stringify(trimmed, null, 1));
  }
}
