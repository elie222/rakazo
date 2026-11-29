import type { SkillCatalogEntry } from "./agent-skill.js";

/** The prompt carries a short index; skills_list is the full list. */
export const MAX_SKILL_CATALOG_ENTRIES = 50;

export function skillCatalogLine(
  entry: Pick<SkillCatalogEntry, "name" | "description" | "category">,
): string {
  const category = entry.category?.replace(/[\r\n]+/g, " ").trim();
  return `- ${category ? `[${category}] ` : ""}${entry.name}: ${entry.description}`;
}

export function formatSkillsCatalogInstruction(entries: SkillCatalogEntry[]): string | undefined {
  if (entries.length === 0) return undefined;
  const shown = entries.slice(0, MAX_SKILL_CATALOG_ENTRIES);
  const lines = shown.map(skillCatalogLine).join("\n");
  return [
    "Available skills (reusable how-to recipes, not account-specific routines):",
    lines,
    ...(entries.length > shown.length ? ["More skills exist; call skills_list to see them."] : []),
    "When a skill matches the user's request, call skill_read for that name and follow it immediately. Prefer matching skills over improvising multi-step recipes.",
    "Call skills_list when the catalog above is not enough, or to filter by category.",
    "Users can force a skill with /Name in the composer. Routines may mention a skill as @Name — that loads the skill at fire time.",
    "Create or maintain user-created skills with skill_manage: create, patch, write_file, remove_file. Use skill_delete to delete one. Builtin and plugin skills are read-only.",
    "After creating a skill, mention /Name so the user can open it.",
  ].join("\n");
}

export function formatForcedSkillPrompt(name: string, content: string, rest?: string): string {
  const parts = [`Use skill: ${name}`, "", content.trim()];
  const trailing = rest?.trim();
  if (trailing) parts.push("", trailing);
  return parts.join("\n");
}
