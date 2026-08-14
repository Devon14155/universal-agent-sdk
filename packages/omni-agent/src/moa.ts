import type { ChatMessage, ProviderClient, ToolSpec } from "./types.js";

/**
 * Mixture-of-Agents advisory (hermes-agent moa_loop, light version).
 * Before delivering a final answer, fan out the pending request to one or
 * more cheap reference models and fold their guidance into the aggregator's
 * context. The main agent loop still owns tool calling and termination.
 */

const MOA_ADVISOR_PROMPT = `You are an advisory reviewer. The user's request and the current conversation are below.
Briefly assess: (1) is the likely answer complete and accurate? (2) what risks, omissions, or better angles exist?
Give 2-4 concise bullet points. Do NOT answer the user's request directly.`;

export async function gatherAdvisory(
  request: { userMessage: string; history: ChatMessage[] },
  advisors: { client: ProviderClient; model: string }[],
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  if (advisors.length === 0) return "";

  const recentHistory = request.history.slice(-6);
  const advisorMessages: ChatMessage[] = [
    { role: "system", content: MOA_ADVISOR_PROMPT },
    ...recentHistory,
  ];

  const results = await Promise.allSettled(
    advisors.map((a) =>
      a.client
        .complete({
          model: a.model,
          messages: advisorMessages,
          signal: options.signal,
        })
        .then((c: { content: string }) => c.content.trim()),
    ),
  );

  const lines = results
    .map((r, i) => (r.status === "fulfilled" ? `Advisor ${i + 1}: ${r.value.slice(0, 600)}` : `Advisor ${i + 1}: unavailable`))
    .filter(Boolean);
  return lines.length ? "\n\n# Advisor Feedback\n" + lines.join("\n\n") : "";
}
