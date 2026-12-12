import { MAX_SKILL_CATALOG_ENTRIES, skillListPageHint } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import type { SkillOwner } from "./skill-tools.js";
import { listAgentSkillRecords } from "./skill-tools.js";

/** Keeps a catalog page under the runtime's tool-result text limit, hint included. */
const SKILL_CATALOG_PAGE_CHARS = 9_000;

/** The catalog saves a category with its internal whitespace collapsed. */
function normalizeCategory(category: string | null | undefined): string {
  return String(category ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export async function skillsListFromTool(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  category?: string,
  offset?: number,
) {
  const records = await listAgentSkillRecords(prisma, owner);
  const wanted = normalizeCategory(category);
  const matched = records
    .filter((skill) => !wanted || normalizeCategory(skill.category) === wanted)
    .sort(
      (a, b) => (a.category ?? "").localeCompare(b.category ?? "") || a.name.localeCompare(b.name),
    );
  const start = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset!)) : 0;
  const page = matched
    .slice(start, start + MAX_SKILL_CATALOG_ENTRIES)
    .map(({ name, description, category: skillCategoryValue, source, readOnly }) => ({
      name,
      description,
      ...(skillCategoryValue ? { category: skillCategoryValue } : {}),
      source,
      readOnly,
    }));
  // The runtime clips a result over its text limit, which would hide later names and the hint.
  const skills: typeof page = [];
  let chars = 0;
  for (const skill of page) {
    const size = JSON.stringify(skill).length + 1;
    if (skills.length > 0 && chars + size > SKILL_CATALOG_PAGE_CHARS) break;
    skills.push(skill);
    chars += size;
  }
  const next = start + skills.length;
  return {
    skills,
    ...(next < matched.length
      ? {
          hint: skillListPageHint(
            start,
            next,
            matched.length,
            // As matched, so a filter padded with whitespace cannot crowd the hint out.
            category?.replace(/\s+/g, " ").trim() || undefined,
          ),
        }
      : {}),
  };
}
