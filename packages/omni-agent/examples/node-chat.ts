/**
 * Interactive Node.js chat demo for @omni/agent.
 *
 * Shows the full plugin experience: a universal assistant that can
 * search the web, plan tasks, read/write files, run shell commands,
 * delegate to subagents, and ask clarifying questions — with your
 * own model and API key (BYOK).
 *
 * Usage:
 *   export OMNI_API_KEY="sk-..."          # or any provider key
 *   npx tsx examples/node-chat.ts
 *   npx tsx examples/node-chat.ts openrouter:nousresearch/hermes-3.5:free
 */

import { createInterface } from "node:readline";
import { OmniAgent, AgentEvents } from "../src/index.js";

function envOrErr(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable: ${name}`);
  return v;
}

const model = process.argv[2] ?? envOrErr("OMNI_MODEL") ?? "openai:gpt-5";
const apiKey = envOrErr("OMNI_API_KEY");

// ── Create the agent ──────────────────────────────────────────────────────
const agent = OmniAgent.create({
  model,
  apiKey,
  // Toolsets: "universal" (default) is research + planning + files.
  // Add "code" for shell/exec when you trust the agent, or "all" for both.
  toolsets: ["universal", "code"],
  permission: {
    default: "ask", // "auto" | "ask" | "deny" — like codex's --approval-mode
    grants: { calculate: "auto", todo: "auto", memory: "auto" },
  },
});

// Register specialist subagents (hermes-style delegation).
agent.registerSubagent({
  name: "researcher",
  instructions: "You research thoroughly. Use web_search to verify every claim, then summarize findings concisely.",
});
agent.registerSubagent({
  name: "writer",
  instructions: "You write clear, engaging prose. Draft, revise once, then deliver the final version.",
});

// ── Subscribe to lifecycle events (openCode-style event stream) ───────────
agent.on("thinking", (e) => console.log(`\n  [thinking] ${e.content}`));
agent.on("toolCallStart", (e) => e.toolCall && console.log(`\n  [tool ▶] ${e.toolCall.name}(${JSON.stringify(e.toolCall.args)})`));
agent.on("toolCallEnd", (e) => e.toolCall && e.toolResult && console.log(`  [tool ✓] ${e.toolCall.name} → ${e.toolResult.content.slice(0, 120)}`));
agent.on("compaction", () => console.log("\n  [context summarized to stay under budget]"));
agent.on("delegateStart", (e) => console.log(`\n  [delegate ▶ ${e.sessionId}] ${e.content}`));
agent.on("delegateEnd", (e) => console.log(`\n  [delegate ✓ ${e.sessionId}] ${e.content}`));

// Human-in-the-loop: when the agent is unsure it fires `clarify`.
agent.on("elicitation", (e) => {
  console.log(`\n  [question] ${e.question}`);
  rl.question("  ↳ answer: ", (answer) => {
    agent.answerElicitation(e.sessionId, answer);
  });
});

// Persistent conversation threads (codex-style) stored on disk.
const defaultThread = "main";

// ── Readline loop ─────────────────────────────────────────────────────────
const rl = createInterface({ input: process.stdin, output: process.stdout });

console.log(`@omni/agent chat demo — model ${model} (BYOK, key from OMNI_API_KEY)`);
console.log("Commands: /thread <id>, /memory, /exit\n");

const ask = (): void => {
  rl.question("> ", async (line) => {
    const input = line.trim();
    if (!input) return ask();
    if (input === "/exit") return rl.close();
    if (input.startsWith("/thread ")) { console.log(`Now using thread: ${input.slice(8)}`); return ask(); }
    if (input === "/threads") return console.log(await agent.listThreads());

    try {
      const reply = await agent.chat(input, { sessionId: defaultThread });
      console.log(`\n🤖 ${reply}\n`);
    } catch (err) {
      console.error(`\n❌ ${(err as Error).message}\n`);
    }
    ask();
  });
};

ask();
