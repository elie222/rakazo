import { BOT_INSTRUCTIONS_MAX_LENGTH } from "@rakazo/contracts";

/**
 * The name each skill goes by once an import is written, for pointing instructions and routines
 * at it. A skill renamed on a clash keeps its routines: `@garden` follows it to `garden-2`, and
 * one left out because the user has the same skill follows theirs. Every known name is listed,
 * so `@garden tools` is never read as `@garden`.
 */
export function importedSkillNames(
  taken: readonly string[],
  plan: { skills: readonly { id: string; title: string }[] },
  resolved: { skills: readonly { id: string; name: string }[] },
  selected: readonly string[],
  reused: ReadonlyMap<string, string> = new Map(),
): Map<string, string> {
  const originalNames = new Map(plan.skills.map((item) => [item.id, item.title]));
  return new Map<string, string>([
    ...taken.map((name): [string, string] => [name, name]),
    ...resolved.skills.flatMap((item): [string, string][] => {
      const from = originalNames.get(item.id);
      return from ? [[from, selected.includes(item.id) ? item.name : from]] : [];
    }),
    ...reused,
  ]);
}

export const RENAMED_INSTRUCTIONS_TOO_LONG = `Instructions can be at most ${BOT_INSTRUCTIONS_MAX_LENGTH} characters, and renaming a skill that shares a name with one of yours takes these past it. Rename your skill, then try again.`;
