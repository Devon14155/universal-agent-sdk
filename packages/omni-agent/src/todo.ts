/**
 * TodoStore — persistent task-list state (NousResearch hermes-agent TodoStore pattern).
 *
 * The todo list lives on the agent, not inside the model's context. Every tool
 * call returns the full list so the model can re-read it, and after a context
 * compaction event the loop re-injects the preserved list under a stable
 * header so planning survives summarization. A single oversized item (whether
 * authored by the model or replayed from caller-supplied history) can never
 * inflate the re-injection block thanks to the hermes caps.
 */
import { readTextFile, writeTextFile } from "./env.js";
import {
  MAX_TODO_CONTENT_CHARS,
  MAX_TODO_ITEMS,
  TODO_INJECTION_HEADER,
  type TodoEntry,
  type TodoItem,
} from "./types.js";

const _TRUNCATION_MARKER = "… [truncated]";

/** Bound a single todo item's content so no forged history row can bloat the store. */
export function capTodoText(text: string): string {
  if (text.length <= MAX_TODO_CONTENT_CHARS) return text;
  return text.slice(0, MAX_TODO_CONTENT_CHARS - _TRUNCATION_MARKER.length) + _TRUNCATION_MARKER;
}

/** Stable header block re-injected after compaction so the model re-reads the list. */
export function formatTodoInjection(items: TodoEntry[]): string {
  if (items.length === 0) return `${TODO_INJECTION_HEADER}: (empty)`;
  const lines = items.map((t) => `  - ${t.done ? "[done]" : "[open]"} ${t.text}`);
  return `${TODO_INJECTION_HEADER}:\n${lines.join("\n")}`;
}

export class TodoStore {
  private items: TodoEntry[] = [];
  private readonly persistPath?: string;
  private seq = 0;

  constructor(options?: { persistPath?: string }) {
    this.persistPath = options?.persistPath;
    if (this.persistPath) this.load().catch(() => undefined);
  }

  replace(items: TodoItem[]): TodoEntry[] {
    this.items = items
      .slice(0, MAX_TODO_ITEMS)
      .map((t) => ({
        id: String(t.id),
        text: capTodoText(String(t.text ?? "")),
        done: Boolean(t.done),
        updatedAt: Date.now(),
      }));
    this.save().catch(() => undefined);
    return [...this.items];
  }

  read(): TodoEntry[] {
    return [...this.items];
  }

  /** Build the re-injection message placed right after the compaction summary. */
  buildInjection(): string {
    return formatTodoInjection(this.items);
  }

  /* ── persistence (Node only; browsers silently skip) ── */

  private async load(): Promise<void> {
    try {
      const raw = await readTextFile(this.persistPath as string);
      const parsed = JSON.parse(raw) as { items?: TodoEntry[]; seq?: number };
      if (Array.isArray(parsed.items)) {
        this.items = parsed.items;
        this.seq = typeof parsed.seq === "number" ? parsed.seq : this.items.length;
      }
    } catch {
      // First run or unreadable file — start fresh.
    }
  }

  private async save(): Promise<void> {
    if (!this.persistPath) return;
    try {
      await writeTextFile(this.persistPath, JSON.stringify({ items: this.items, seq: this.seq }, null, 2));
    } catch {
      // Non-fatal: the in-memory store still works.
    }
  }
}
