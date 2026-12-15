import { stripDirectionalControls } from "@rakazo/core";

/** Shared limits for a skill's saved document and the errors that explain them. */
export const MAX_SKILL_CONTENT_CHARS = 100_000;
const MAX_SKILL_NAME_CHARS = 80;
const MAX_SKILL_DESCRIPTION_CHARS = 2000;

export function rejectOversizedContent(content: string): string | undefined {
  if (content.length > MAX_SKILL_CONTENT_CHARS) {
    return `Skill content must be at most ${MAX_SKILL_CONTENT_CHARS} characters.`;
  }
  return undefined;
}

export function rejectInvalidCategory(frontmatter: Record<string, unknown>): string | undefined {
  const category = frontmatter.category;
  if (category === undefined) return undefined;
  if (typeof category !== "string" || category.trim().length > 80 || /[\r\n]/.test(category)) {
    return "Category must be one line of at most 80 characters.";
  }
  return undefined;
}

export function rejectInvalidSkillFields(name: string, description: string): string | undefined {
  if (!name) return "Skill name is required.";
  if (!description) return "Skill description is required.";
  // The name is one line on every card and catalog entry, so a break in it would forge another.
  if (/[\r\n\u0085\u2028\u2029]/.test(name)) return "Skill name must be one line.";
  const marks = rejectDirectionMarks(name);
  if (marks) return marks;
  if (name.length > MAX_SKILL_NAME_CHARS) {
    return `Skill name must be at most ${MAX_SKILL_NAME_CHARS} characters.`;
  }
  if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    return `Skill description must be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters.`;
  }
  return undefined;
}

/** The stored name drops direction marks, so a name with one would not find its own row. */
export function rejectDirectionMarks(name: string): string | undefined {
  return stripDirectionalControls(name) === name
    ? undefined
    : "Skill name cannot contain direction marks.";
}
