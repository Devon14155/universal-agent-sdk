import type { SkillPack } from "../types.js";

/**
 * Skills — hermes-agent's skill system: markdown instruction packs that are
 * injected into context when their triggers match the conversation.
 */

const RESEARCH_PACK: SkillPack = {
  name: "research",
  description: "Deep web research methodology",
  triggers: ["research", "investigate", "find out", "look up", "verify"],
  content: `# Research Skill
- Always verify current facts with web_search before asserting them.
- Cross-check at least two independent sources for consequential claims.
- Report source URLs alongside findings so the user can verify.
- Distinguish clearly between established fact, plausible inference, and speculation.
- For time-sensitive topics (prices, news, versions), note the retrieval date.`,
};

const WRITING_PACK: SkillPack = {
  name: "writing",
  description: "High-quality writing and editing",
  triggers: ["write", "draft", "edit", "rewrite", "summarize", "email", "article", "essay"],
  content: `# Writing Skill
- Match the user's requested tone and length; when unspecified, prefer clear and concise.
- Structure longer pieces with headings and short paragraphs.
- For edits: preserve the author's voice; explain significant changes.
- Never fabricate citations, quotes, or statistics.`,
};

const PLANNING_PACK: SkillPack = {
  name: "planning",
  description: "Planning, scheduling and multi-step coordination",
  triggers: ["plan", "schedule", "organize", "itinerary", "prepare", "checklist", "trip"],
  content: `# Planning Skill
- Break every plan into concrete, ordered steps and track them with the todo tool.
- Surface assumptions and constraints explicitly before proposing a plan.
- For time-based plans, state the reference date/timezone you assumed.
- Offer a minimal viable version of the plan before an ambitious one.`,
};

const DEFAULT_PACKS: SkillPack[] = [RESEARCH_PACK, WRITING_PACK, PLANNING_PACK];

export class SkillManager {
  private packs: SkillPack[] = [];

  constructor(packs: SkillPack[] = DEFAULT_PACKS) {
    this.packs = [...packs];
  }

  add(pack: SkillPack): void {
    this.packs.push(pack);
  }

  /** Select packs whose triggers appear in the recent conversation text. */
  select(recentText: string): SkillPack[] {
    const lower = recentText.toLowerCase();
    return this.packs.filter((p) => p.triggers.some((t) => lower.includes(t.toLowerCase())));
  }

  /** Build the injected skill context block. */
  buildContext(recentText: string): string {
    const active = this.select(recentText);
    if (active.length === 0) return "";
    return "\n\n# Active Skills\n" + active.map((p) => p.content).join("\n\n") + "\n";
  }
}
