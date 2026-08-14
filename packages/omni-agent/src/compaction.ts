import type { ChatMessage, CompletionChoice, ProviderClient, ToolSpec } from "./types.js";

/**
 * Context compaction — codex `compact.ts` + hermes conversation_compression:
 * when the conversation exceeds the token budget, ask the model to
 * summarize older turns and keep only the summary + recent turns.
 *
 * Token estimation is rough (chars/4 ≈ tokens) — sufficient to decide
 * *when* to compact; the provider's own usage stats refine afterwards.
 */

export const DEFAULT_MAX_CONTEXT_TOKENS = 60_000;

/** Rough token estimate for a message list. */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content ?? "").length;
    chars += (m.reasoning ?? "").length;
    if (m.tool_calls) {
      for (const tc of m.tool_calls) chars += JSON.stringify(tc.args).length + tc.name.length + 20;
    }
  }
  return Math.ceil(chars / 4);
}

export interface CompactResult {
  messages: ChatMessage[];
  compacted: boolean;
  summary?: string;
}

const COMPACT_PROMPT = `Summarize the conversation below into a concise context summary the assistant needs to continue the task. Preserve: user goals, decisions made, key facts and values produced, files created, errors encountered, and remaining steps. Omit verbatim tool arguments and intermediate deliberation. Start the summary with "SUMMARY:" on its own line.`;

export async function compact(
  messages: ChatMessage[],
  client: ProviderClient,
  model: string,
  keepRecent = 4,
): Promise<CompactResult> {
  if (messages.length <= keepRecent + 2) return { messages, compacted: false };

  const toSummarize = messages.slice(0, messages.length - keepRecent);
  const toKeep = messages.slice(messages.length - keepRecent);

  let choice: CompletionChoice;
  try {
    choice = await client.complete({ model, messages: [...toSummarize, { role: "user", content: COMPACT_PROMPT }] });
  } catch {
    // Compaction must never break the turn — fall back to dropping old messages.
    return { messages: toKeep, compacted: true, summary: undefined };
  }

  const summary = choice.content.replace(/^SUMMARY:\s*/i, "").trim();
  const compacted: ChatMessage[] = [
    { role: "system", content: `# Conversation Summary (older turns compressed)\n${summary}` },
    ...toKeep,
  ];
  return { messages: compacted, compacted: true, summary };
}
