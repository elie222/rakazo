import type { SkillCatalogEntry } from "./agent-skill.js";

export function skillCatalogLine(entry: Pick<SkillCatalogEntry, "name" | "description">): string {
  return `- ${entry.name}: ${entry.description}`;
}

export function formatSkillsCatalogInstruction(entries: SkillCatalogEntry[]): string | undefined {
  if (entries.length === 0) return undefined;
  const lines = entries.map(skillCatalogLine).join("\n");
  return [
    "Available skills (reusable how-to recipes):",
    lines,
    "When a skill matches the user's request, call skill_read for that name and follow it immediately instead of improvising.",
    "Users run a skill with /Name; a routine prompt that mentions @Name loads it at fire time.",
    "Create a skill with skill_create when a verified multi-step task is worth repeating or when asked, then mention /Name. Use skill_update to fix or improve a user-created skill when its steps are outdated (skill_update and skill_delete only change user-created skills).",
  ].join("\n");
}

export function formatForcedSkillPrompt(name: string, content: string, rest?: string): string {
  const parts = [`Use skill: ${name}`, "", content.trim()];
  const trailing = rest?.trim();
  if (trailing) parts.push("", trailing);
  return parts.join("\n");
}
