import {
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  MAX_SKILL_FILES_BYTES,
  UpdateAgentSkillInput,
} from "@rakazo/contracts";
import { byteLength } from "@rakazo/core";
import {
  availableInSpace,
  JsonColumnMismatchError,
  Prisma,
  readJsonColumn,
  reportJsonColumnOnce,
} from "@rakazo/db";
import { z } from "zod";

type SkillFileOwner = { spaceId: string; userId: string };
type SkillFileRow = {
  id: string;
  files?: Prisma.JsonValue;
  organizationId?: string | null;
};

// The record parser drops an own `__proto__` key, so a write would silently lose that entry.
const SkillFilesSchema = z
  .unknown()
  .refine((value) => !(value && typeof value === "object" && Object.hasOwn(value, "__proto__")))
  .pipe(z.record(z.string(), z.string()));

/** The text files stored beside a skill's SKILL.md, keyed by relative path. */
export function skillFiles(value: unknown, id?: string): Record<string, string> {
  if (value === null || value === undefined) return {};
  // A read shows the text files it can and reports the row once; it never guesses a file's text.
  const readable =
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {};
  return readJsonColumn(
    SkillFilesSchema,
    value,
    { table: "AgentSkill", column: "files", id: id ?? "unknown" },
    { fallback: readable },
  );
}

/** The stored files a write starts from; a shape this code cannot edit is refused, not guessed. */
export function skillFilesForWrite(
  value: unknown,
  id: string,
): { files: Record<string, string> } | { error: string } {
  if (value === null || value === undefined) return { files: {} };
  try {
    return {
      files: readJsonColumn(
        SkillFilesSchema,
        value,
        { table: "AgentSkill", column: "files", id },
        "reject",
      ),
    };
  } catch (error) {
    if (error instanceof JsonColumnMismatchError) {
      reportJsonColumnOnce("Stored skill files are malformed; refused an edit", error.row);
      return { error: "This skill's files are malformed. Repair them before editing." };
    }
    throw error;
  }
}

export function validateSkillFile(
  rowId: string,
  filePath: string,
  content: string,
  newFile: boolean,
) {
  if (
    newFile &&
    !["references", "templates", "scripts", "assets"].includes(filePath.split("/")[0] ?? "")
  ) {
    return { error: "Use a path under references/, templates/, scripts/ or assets/." };
  }
  const parsed = UpdateAgentSkillInput.safeParse({
    skillId: rowId,
    file: { path: filePath, content },
  });
  const file = parsed.success ? parsed.data.file : undefined;
  if (!file) {
    return {
      error: parsed.success
        ? "Invalid skill file."
        : (parsed.error.issues[0]?.message ?? "Invalid skill file."),
    };
  }
  return { file };
}

export function checkSkillFileLimits(files: Record<string, string>): string | undefined {
  if (Object.keys(files).length > MAX_SKILL_FILES) {
    return `A skill can have at most ${MAX_SKILL_FILES} files.`;
  }
  const bytes = Object.values(files).reduce((total, content) => total + byteLength(content), 0);
  if (bytes > MAX_SKILL_FILES_BYTES) {
    return `Skill files can use at most ${MAX_SKILL_FILES_BYTES} UTF-8 bytes in total.`;
  }
  return undefined;
}

export function ambiguousReplacement(
  text: string,
  oldString: string,
  replaceAll: boolean,
): string | undefined {
  if (replaceAll || !oldString) return undefined;
  const first = text.indexOf(oldString);
  return first >= 0 && text.indexOf(oldString, first + oldString.length) >= 0
    ? "old_string appears more than once; add context or set replace_all."
    : undefined;
}

export function replaceInText(
  text: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  /** SKILL.md is bounded in characters; a supporting file in UTF-8 bytes. */
  limit: { unit: "chars" | "bytes"; value: number } = {
    unit: "bytes",
    value: MAX_SKILL_FILE_BYTES,
  },
): string | undefined {
  if (!oldString) return undefined;
  if (!text.includes(oldString)) return undefined;
  if (replaceAll) {
    const parts = text.split(oldString);
    // Refuse an expansion that cannot fit before building it: a short match can repeat enough
    // times to exhaust the worker long before the size check sees it.
    const size = (value: string) => (limit.unit === "chars" ? value.length : byteLength(value));
    const total = size(text) + (parts.length - 1) * (size(newString) - size(oldString));
    if (total > limit.value) return "x".repeat(limit.value + 1);
    return parts.join(newString);
  }
  const at = text.indexOf(oldString);
  return `${text.slice(0, at)}${newString}${text.slice(at + oldString.length)}`;
}

export async function updateSkillFiles(
  prisma: Prisma.TransactionClient,
  owner: SkillFileOwner,
  row: SkillFileRow,
  files: Record<string, string>,
): Promise<Record<string, unknown> | undefined> {
  const updated = await prisma.agentSkill.updateMany({
    where: {
      id: row.id,
      ...availableInSpace(owner),
      source: "user",
      // The same personal-only scope the caller checked, re-read at the write.
      organizationId: null,
      files: { equals: row.files ?? Prisma.AnyNull },
    },
    data: { files },
  });
  return updated.count === 1
    ? undefined
    : { error: "The skill changed while saving its file. Read it and try again." };
}
