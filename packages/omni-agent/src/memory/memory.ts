import { ensureDir, readTextFile, writeTextFile } from "../env.js";

/**
 * Long-term memory store — hermes-agent MEMORY.md pattern:
 * a small key/value memory persisted to disk, readable/writable by the
 * `memory` tool, surviving across sessions.
 */
export class MemoryStore {
  private data = new Map<string, string>();
  private path: string;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(path?: string) {
    this.path = path ?? ".omni-memory.json";
  }

  async load(): Promise<void> {
    try {
      const raw = await readTextFile(this.path);
      for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, string>)) this.data.set(k, v);
    } catch {
      // First run — start empty.
    }
  }

  set(key: string, value: string): void {
    this.data.set(key, value);
    this.scheduleSave();
  }

  get(key: string): string | undefined {
    return this.data.get(key);
  }

  all(): string {
    if (this.data.size === 0) return "(no memories stored)";
    const lines: string[] = [];
    for (const [k, v] of this.data) lines.push(`- **${k}**: ${v}`);
    return lines.join("\n");
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 500);
  }

  private async save(): Promise<void> {
    try {
      await ensureDir(this.path);
      await writeTextFile(this.path, JSON.stringify(Object.fromEntries(this.data), null, 2));
    } catch {
      // Persist failure must never break the agent loop.
    }
  }
}
