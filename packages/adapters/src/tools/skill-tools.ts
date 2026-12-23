import { isDeepStrictEqual } from "node:util";
import type { SkillRecord, SkillSource } from "@rakazo/core";
import {
  buildSkillMd,
  ClientError,
  curatedSkillDescription,
  editCuratedSkillFiles,
  findSkillByName,
  isSkillReadOnly,
  mergeBuiltinSkills,
  parseSkillMd,
  renameRoutineSkillMentions,
  routineSkillMentionSequence,
  skillCategory,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  agentListFilters,
  assertNameFreeWhereAvailable,
  availableInSpace,
  availableSkillsIn,
  isUniqueViolation,
  lockOwner,
  personalOrOrganizationItemIn,
  runAsSystemInTransaction,
  spaceAvailability,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { builtinAgentSkillRecords, hiddenBuiltinSkillNames } from "./builtin-skill-records.js";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.prompt.js";
import {
  ambiguousReplacement,
  checkSkillFileLimits,
  replaceInText,
  skillFiles,
  skillFilesForWrite,
  updateSkillFiles,
  validateSkillFile,
} from "./skill-file-operations.js";
import type { SkillManageOperation } from "./skill-operation-parse.js";
import { parseSkillOperation } from "./skill-operation-parse.js";
import {
  MAX_SKILL_CONTENT_CHARS,
  rejectInvalidCategory,
  rejectInvalidSkillFields,
  rejectOversizedContent,
} from "./skill-validation.js";

export { skillFiles } from "./skill-file-operations.js";

export const SKILL_TOOL_NAMES = new Set([
  "skill_read",
  "skills_list",
  "skill_manage",
  "skill_delete",
]);

/** Match CreateAgentSkillInput / UpdateAgentSkillInput / parseSkillMd bounds. */
export const MAX_SKILL_OPERATIONS = 25;

export type SkillOwner = {
  spaceId: string;
  userId: string;
};

type AgentSkillRow = {
  id: string;
  name: string;
  description: string;
  content: string;
  files?: Prisma.JsonValue;
  source: string;
  organizationId?: string | null;
  install?: { source: string } | null;
};

function asSource(value: string): SkillSource {
  if (value === "builtin" || value === "plugin" || value === "user") return value;
  return "user";
}

function toRecord(row: AgentSkillRow): SkillRecord & { id: string } {
  const source = asSource(row.source);
  return {
    id: row.id,
    name: row.name,
    description: curatedSkillDescription(row.install?.source) ?? row.description,
    category: skillCategory(row.content),
    content: row.content,
    source,
    ...(row.organizationId ? { organization: true } : {}),
    readOnly: isSkillReadOnly(source) || Boolean(row.organizationId),
  };
}

/** Repairs references in the same transaction as the skill rename. */
export async function renameSkillInRoutines(
  db: Pick<Prisma.TransactionClient, "agentSkill" | "routine" | "space"> &
    Partial<Pick<Prisma.TransactionClient, "user">>,
  scope: { organizationId: string } | { userId: string; spaceIds: string[] | null },
  skillId: string,
  from: string,
  to: string,
): Promise<string[]> {
  if (from.toLowerCase() === to.toLowerCase()) return [];
  const routines = await db.routine.findMany({
    where: {
      ...("organizationId" in scope
        ? { space: { organizationId: scope.organizationId } }
        : {
            userId: scope.userId,
            ...(scope.spaceIds ? { spaceId: { in: scope.spaceIds } } : {}),
          }),
      prompt: { contains: `@${from.trim()}`, mode: "insensitive" },
    },
    select: { id: true, spaceId: true, userId: true, prompt: true },
  });
  const catalogs = new Map<string, SkillKey[]>();
  const changed = new Set<string>();
  for (const routine of routines) {
    const key = JSON.stringify([routine.userId, routine.spaceId]);
    let rows = catalogs.get(key);
    if (!rows) {
      rows = await db.agentSkill.findMany({
        ...(await visibleSkillListQuery(db, routine)),
        select: { id: true, name: true },
      });
      catalogs.set(key, rows);
    }
    if (!rows.some((row) => row.id === skillId)) continue;

    const hidden = await hiddenBuiltinSkillNames(db, routine.userId);
    const builtins = builtinAgentSkillRecords(hidden);
    const before = mergeBuiltinSkills(
      builtins,
      rows.map((row) => (row.id === skillId ? { ...row, name: from } : row)),
    );
    if (findSkillByName(before, from)?.id !== skillId) continue;

    const names = before.map(({ name }) => name.trim().toLowerCase());
    const renames = new Map(names.map((name) => [name, name]));
    renames.set(from.trim().toLowerCase(), to);
    const prompt = renameRoutineSkillMentions(routine.prompt, renames);
    if (prompt === routine.prompt) continue;

    const after = mergeBuiltinSkills(builtins, rows);
    const mentions = (text: string, skills: SkillKey[]) =>
      routineSkillMentionSequence(
        text,
        skills.map((skill) => skill.name),
      ).map((name) => findSkillByName(skills, name)?.id);
    const previous = mentions(routine.prompt, before);
    const next = mentions(prompt, after);
    if (previous.length !== next.length || previous.some((id, index) => id !== next[index])) {
      throw new ClientError("CONFLICT", "That name would change which skills a routine uses.");
    }

    // A prompt edited since the read is left alone rather than overwritten.
    const { count } = await db.routine.updateMany({
      where: { id: routine.id, prompt: routine.prompt },
      data: { prompt },
    });
    if (count > 0) changed.add(routine.spaceId);
  }
  return [...changed];
}

/** Tells clients showing routines that a rename changed them; call after the commit. */
export async function signalRenamedRoutines(
  events: Pick<ThreadEvents, "publishSpaceChange"> | undefined,
  spaceIds: readonly string[],
): Promise<void> {
  for (const spaceId of spaceIds) await events?.publishSpaceChange?.(spaceId, "routines");
}

/** The order runs look skills up in: of two with one name, the first is the one used. */
export const VISIBLE_SKILL_ORDER = [
  { organizationId: { sort: "asc", nulls: "first" } },
  { name: "asc" },
  { id: "asc" },
] satisfies Prisma.AgentSkillOrderByWithRelationInput[];

async function visibleSkillListQuery(prisma: Pick<PrismaClient, "space">, owner: SkillOwner) {
  return {
    where: await availableSkillsIn(prisma, owner),
    orderBy: VISIBLE_SKILL_ORDER,
  } satisfies Prisma.AgentSkillFindManyArgs;
}

async function listVisibleSkillRecords(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  where?: Awaited<ReturnType<typeof availableSkillsIn>>,
): Promise<Array<SkillRecord & { id: string }>> {
  const [rows, hidden] = await Promise.all([
    prisma.agentSkill.findMany({
      where: where ?? (await availableSkillsIn(prisma, owner)),
      orderBy: VISIBLE_SKILL_ORDER,
      // Reference files are read one at a time through skill_read, never with the catalog.
      omit: { files: true },
      include: { install: { select: { source: true } } },
    }),
    hiddenBuiltinSkillNames(prisma, owner.userId),
  ]);
  return mergeBuiltinSkills(builtinAgentSkillRecords(hidden), rows.map(toRecord));
}

export async function listAgentSkillRecords(prisma: Prisma.TransactionClient, owner: SkillOwner) {
  return uniqueSkills(await listVisibleSkillRecords(prisma, owner));
}

export async function loadRunCatalog(prisma: PrismaClient, owner: SkillOwner) {
  const filters = await agentListFilters(prisma, owner);
  const [storedConnections, records] = await Promise.all([
    prisma.connection.findMany({
      where: filters.connections,
      // This order feeds the system prompt and must survive updates to the same rows.
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        organizationId: true,
        connectorId: true,
        provider: true,
        providerRef: true,
        displayName: true,
        status: true,
        updatedAt: true,
      },
    }),
    listVisibleSkillRecords(prisma, owner, filters.skills),
  ]);
  return { storedConnections, agentSkills: uniqueSkills(records) };
}

function uniqueSkills(records: Awaited<ReturnType<typeof listVisibleSkillRecords>>) {
  const seen = new Set<string>();
  return records.filter((skill) => {
    const name = skill.name.trim().toLowerCase();
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

type SkillKey = Pick<AgentSkillRow, "id" | "name">;
type SkillLookup = { skillId?: string; name?: string };

export function matchSkill<T extends { id?: string; name: string }>(
  skills: readonly T[],
  input: SkillLookup,
) {
  if (input.skillId) return skills.find((skill) => skill.id === input.skillId);
  if (!input.name?.trim()) return undefined;
  const match = findSkillByName(skills, input.name);
  if (match) return match;

  // Older rows can have distinct spellings that normalize to the same name.
  const normalizedName = skillNameInNfc(input.name);
  let normalizedMatch: T | undefined;
  for (const skill of skills) {
    if (skillNameInNfc(skill.name) !== normalizedName) continue;
    if (normalizedMatch) return undefined;
    normalizedMatch = skill;
  }
  return normalizedMatch;
}

function skillNameInNfc(name: string): string {
  return name.trim().normalize("NFC").toLowerCase().normalize("NFC");
}

async function builtinSkillByName(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  name: string,
) {
  const key = name.trim().toLowerCase();
  if (!BUILTIN_AGENT_SKILLS.some((skill) => skill.name.toLowerCase() === key)) return undefined;
  const hidden = await hiddenBuiltinSkillNames(prisma, owner.userId);
  return builtinAgentSkillRecords(hidden).find(
    (candidate) => candidate.name.trim().toLowerCase() === key,
  );
}

async function findOwnedSkill(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  input: SkillLookup,
): Promise<(SkillRecord & { id: string }) | undefined> {
  // One owner-scoped lookup; builtins have no row, so they are matched by name here.
  const row = await findOwnedSkillRow(prisma, owner, input);
  if (row) return toRecord(row);
  return input.name ? builtinSkillByName(prisma, owner, input.name) : undefined;
}

async function findPersonalSkillName(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  name: string,
) {
  const personal = await prisma.agentSkill.findFirst({
    where: {
      name: { equals: name, mode: "insensitive" },
      ...availableInSpace(owner),
      organizationId: null,
    },
    select: { id: true, name: true },
  });
  // `equals` with `insensitive` is ILIKE, where `_` and `%` are wildcards; only an exact name
  // match may stand in for the caller's intent.
  if (personal && findSkillByName([personal], name)) return personal;
  const rows = await prisma.agentSkill.findMany({
    where: { ...availableInSpace(owner), organizationId: null },
    select: { id: true, name: true },
  });
  const builtin = await builtinSkillByName(prisma, owner, name);
  return findSkillByName(rows, name) ?? (builtin ? { id: builtin.id, name: builtin.name } : null);
}

/** What a skill with scripts puts on the bot's computer. */
export type SkillOnComputer = {
  id: string;
  name: string;
  content: string;
  files: Record<string, string>;
};

/** Agent Skills keep runnable code under scripts/; a skill with none needs no computer. */
function hasScripts(files: Record<string, string>): boolean {
  return Object.keys(files).some((file) => file.startsWith("scripts/"));
}

/**
 * Reads a skill, or one of its files. `install` copies a skill with scripts to the run's
 * computer and returns the folder it is in there; without a computer the skill is only read.
 */
export async function skillReadFromTool(
  prisma: PrismaClient,
  owner: SkillOwner,
  input: { name?: string; skillId?: string; file?: string },
  install?: (skill: SkillOnComputer) => Promise<string>,
): Promise<Record<string, unknown>> {
  const [keys, hidden] = await Promise.all([
    prisma.agentSkill.findMany({
      ...(await visibleSkillListQuery(prisma, owner)),
      select: { id: true, name: true },
    }),
    hiddenBuiltinSkillNames(prisma, owner.userId),
  ]);
  // Builtins already have a document. Stored entries have only a name and ID here.
  const catalog = mergeBuiltinSkills<SkillKey | (SkillRecord & { id: string })>(
    builtinAgentSkillRecords(hidden),
    keys,
  );
  const key = matchSkill(catalog, input);
  if (!key) return { error: "Skill not found." };

  const builtin = "readOnly" in key ? key : undefined;
  const row = builtin
    ? null
    : await prisma.agentSkill.findFirst({
        where: {
          id: key.id,
          ...personalOrOrganizationItemIn(owner),
          ...(input.skillId ? {} : { name: key.name }),
        },
        select: {
          id: true,
          name: true,
          description: true,
          source: true,
          organizationId: true,
          content: true,
          files: true,
          install: { select: { source: true } },
        },
      });
  const skill = builtin ?? (row && toRecord(row));
  if (!skill) return { error: "Skill not found." };
  const { files, missed } = editCuratedSkillFiles(
    row?.install?.source,
    skillFiles(row?.files, row?.id),
  );
  if (missed.length)
    getLogger().warn("skill.curated_edit_missed", { skill: skill.name, files: missed });
  const paths = Object.keys(files).sort();
  const wanted = input.file?.trim().replace(/^\.\//, "");
  if (wanted) {
    // Only exact stored paths resolve, so no path can reach outside the skill.
    const text = Object.hasOwn(files, wanted) ? files[wanted] : undefined;
    if (text === undefined) return { error: `No file "${wanted}" in this skill.`, files: paths };
    // The source travels with the file, so a plugin's text still taints the run.
    return { name: skill.name, source: skill.source, file: wanted, content: text };
  }
  const result = {
    name: skill.name,
    description: skill.description,
    ...(skill.category ? { category: skill.category } : {}),
    source: skill.source,
    readOnly: skill.readOnly,
    content: skill.content,
    ...(paths.length ? { files: paths } : {}),
  };
  if (!install || !hasScripts(files)) return result;
  try {
    const folder = await install({ id: skill.id, name: skill.name, content: skill.content, files });
    return { ...result, folder };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    return { ...result, folderError: `Could not copy the skill to your computer: ${reason}` };
  }
}

export async function skillCreateFromTool(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  input: {
    name?: string;
    description?: string;
    body?: string;
    content?: string;
    category?: string;
  },
): Promise<Record<string, unknown>> {
  const category = String(input.category ?? "").trim();
  const invalidCategory = rejectInvalidCategory({ category });
  if (invalidCategory) return { error: invalidCategory };
  let name = "";
  let description = "";
  let content = "";
  // A blank document is not a request to keep the previous recipe; it is an invalid skill.
  if (input.content !== undefined && !input.content.trim())
    return { error: "A skill's SKILL.md cannot be empty." };
  if (input.content?.trim()) {
    // Checked before parsing too: comments the rebuild drops could hide an oversized draft.
    const oversizedDraft = rejectOversizedContent(input.content);
    if (oversizedDraft) return { error: oversizedDraft };
    const parsed = parseSkillMd(input.content);
    if ("error" in parsed) return { error: parsed.error };
    const requested = String(input.name ?? "").trim();
    if (requested && requested.toLowerCase() !== parsed.name.toLowerCase()) {
      return { error: `SKILL.md name "${parsed.name}" does not match "${requested}".` };
    }
    if (!category) {
      const invalidFrontmatterCategory = rejectInvalidCategory(parsed.frontmatter);
      if (invalidFrontmatterCategory) return { error: invalidFrontmatterCategory };
    }
    name = parsed.name;
    description = parsed.description;
    content = buildSkillMd({
      ...parsed,
      frontmatter: category ? { ...parsed.frontmatter, category } : parsed.frontmatter,
    });
  } else {
    name = String(input.name ?? "").trim();
    description = String(input.description ?? "").trim();
    const body = String(input.body ?? "").trim();
    if (!name || !description) {
      return {
        error: "Provide name and description (and optional body), or full SKILL.md content.",
      };
    }
    const invalid = rejectInvalidSkillFields(name, description);
    if (invalid) return { error: invalid };
    content = buildSkillMd({
      name,
      description,
      body,
      ...(category ? { frontmatter: { category } } : {}),
    });
  }

  const oversized = rejectOversizedContent(content);
  if (oversized) return { error: oversized };
  // A name read from SKILL.md frontmatter is checked like one passed as an argument.
  const invalidFields = rejectInvalidSkillFields(name, description);
  if (invalidFields) return { error: invalidFields };
  // The saved document carries the category later reads report, from argument or frontmatter.
  const savedCategory = skillCategory(content);

  const existing = await findPersonalSkillName(prisma, owner, name);
  if (existing) return { error: `A skill named "${existing.name}" already exists.` };

  try {
    const row = await prisma.agentSkill.create({
      data: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        name,
        description,
        content,
        source: "user",
      },
    });
    return {
      ok: true,
      id: row.id,
      name: row.name,
      description: row.description,
      ...(savedCategory ? { category: savedCategory } : {}),
      hint: `Created skill. Mention /${row.name} so the user can open it.`,
    };
  } catch (error) {
    // A race on the name is the one failure here the caller can fix; anything else is ours.
    if (isUniqueViolation(error)) {
      return { error: "Could not create skill (name may already exist)." };
    }
    throw error;
  }
}

async function skillUpdateInTransaction(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  input: {
    name?: string;
    skillId?: string;
    newName?: string;
    description?: string;
    body?: string;
    content?: string;
    /** Save the document as given, so comments and formatting a patch kept survive. */
    verbatim?: boolean;
  },
  changedSpaces?: Set<string>,
  existingOverride?: SkillRecord & { id: string },
): Promise<Record<string, unknown>> {
  // A replace that would overflow returns a placeholder, which is reported as too large before
  // it is parsed as a document.
  if (input.content !== undefined) {
    const oversized = rejectOversizedContent(input.content);
    if (oversized) return { error: oversized };
  }
  const existing =
    existingOverride ??
    (await findOwnedSkill(prisma, owner, {
      skillId: input.skillId,
      name: input.name,
    }));
  if (!existing) return { error: "Skill not found." };
  if (existing.readOnly || existing.source !== "user" || existing.id.startsWith("builtin:")) {
    return { error: "Builtin and plugin skills are read-only." };
  }

  let nextContent = existing.content;
  let nextName = existing.name;
  let nextDescription = existing.description;

  // A blank document is not a request to keep the previous recipe; it is an invalid skill.
  if (input.content !== undefined && !input.content.trim())
    return { error: "A skill's SKILL.md cannot be empty." };
  if (input.content?.trim()) {
    const parsed = parseSkillMd(input.content);
    if ("error" in parsed) return { error: parsed.error };
    const invalidCategory = rejectInvalidCategory(parsed.frontmatter);
    if (invalidCategory) {
      const prior = parseSkillMd(existing.content);
      if (
        "error" in prior ||
        !isDeepStrictEqual(prior.frontmatter.category, parsed.frontmatter.category)
      ) {
        return { error: invalidCategory };
      }
    }
    nextName = parsed.name;
    nextDescription = parsed.description;
    // A patch returns the member's own document; rebuilding it would drop comments.
    nextContent = input.verbatim ? input.content : buildSkillMd(parsed);
  } else {
    const prior = parseSkillMd(existing.content);
    if ("error" in prior) return { error: prior.error };
    // `name` is only a lookup key (see findOwnedSkill above); renames require `newName`.
    nextName = String(input.newName ?? existing.name).trim() || existing.name;
    nextDescription =
      input.description !== undefined ? String(input.description).trim() : existing.description;
    const body = input.body !== undefined ? String(input.body) : prior.body;
    const invalidFields = rejectInvalidSkillFields(nextName, nextDescription);
    if (invalidFields) return { error: invalidFields };
    nextContent = buildSkillMd({
      name: nextName,
      description: nextDescription,
      body,
      frontmatter: prior.frontmatter,
    });
  }

  const invalid = rejectInvalidSkillFields(nextName, nextDescription);
  if (invalid) return { error: invalid };
  const oversized = rejectOversizedContent(nextContent);
  if (oversized) return { error: oversized };

  const renamed = nextName !== existing.name;
  if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
    const clash = await findPersonalSkillName(prisma, owner, nextName);
    if (clash && clash.id !== existing.id) {
      return { error: `A skill named "${clash.name}" already exists.` };
    }
  }

  // Re-scope mutate to owner + user source so a stale id cannot cross tenants.
  const changed = await (async (tx: Prisma.TransactionClient) => {
    // Held before the read, so a change to where the skill is available can't slip in between.
    if (renamed) await lockOwner(tx, owner.userId, "names:skill");
    const row = await tx.agentSkill.findFirst({
      where: { id: existing.id, ...availableInSpace(owner) },
      select: { spaceId: true, allSpaces: true, availableIn: AVAILABILITY_SELECT },
    });
    if (!row) return null;
    const availability = spaceAvailability(row);
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      await assertNameFreeWhereAvailable(tx, "skill", owner, nextName, availability, existing.id);
    }
    const updated = await tx.agentSkill.updateMany({
      where: {
        id: existing.id,
        ...availableInSpace(owner),
        source: "user",
        // A concurrent document edit is a conflict, not a last write wins.
        content: existing.content,
        // A rename that lost a race must not leave routines pointing at a stale name.
        name: existing.name,
      },
      data: {
        name: nextName,
        description: nextDescription,
        content: nextContent,
      },
    });
    if (updated.count !== 1) return null;
    if (!renamed) return [];
    // Routines in other spaces sit outside this run's space, so read them by owner.
    return runAsSystemInTransaction(
      tx,
      "owner's routines in the spaces a renamed skill is available in",
      () =>
        renameSkillInRoutines(
          tx,
          {
            userId: owner.userId,
            spaceIds: availability.allSpaces ? null : availability.spaceIds,
          },
          existing.id,
          existing.name,
          nextName,
        ),
    );
  })(prisma);
  if (!changed)
    return { error: "Could not update skill. It may have changed; read it and try again." };
  for (const spaceId of changed) changedSpaces?.add(spaceId);
  return { ok: true, id: existing.id, name: nextName, description: nextDescription };
}

export async function skillUpdateFromTool(
  prisma: PrismaClient,
  owner: SkillOwner,
  input: {
    name?: string;
    skillId?: string;
    newName?: string;
    description?: string;
    body?: string;
    content?: string;
    /** Save the document as given, so comments and formatting a patch kept survive. */
    verbatim?: boolean;
  },
  events?: Pick<ThreadEvents, "publishSpaceChange">,
): Promise<Record<string, unknown>> {
  const changed = new Set<string>();
  try {
    const result = await prisma.$transaction((tx) =>
      skillUpdateInTransaction(tx, owner, input, changed),
    );
    if (!("error" in result)) {
      await bestEffort(
        "signal routines renamed by a skill",
        signalRenamedRoutines(events, [...changed]),
      );
    }
    return result;
  } catch (error) {
    if (error instanceof ClientError) return { error: error.message };
    throw error;
  }
}

export async function skillDeleteFromTool(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  input: { name?: string; skillId?: string },
): Promise<Record<string, unknown>> {
  const existing = await findOwnedSkill(prisma, owner, input);
  if (!existing) return { error: "Skill not found." };
  if (existing.readOnly || existing.source !== "user" || existing.id.startsWith("builtin:")) {
    return { error: "Builtin and plugin skills are read-only." };
  }
  const deleted = await prisma.agentSkill.deleteMany({
    where: { id: existing.id, ...availableInSpace(owner), source: "user" },
  });
  if (deleted.count !== 1) return { error: "Skill not found." };
  return { ok: true, name: existing.name };
}

class SkillManageError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
}

const SKILL_ROW_SELECT = {
  id: true,
  name: true,
  description: true,
  content: true,
  files: true,
  source: true,
  organizationId: true,
} as const;

/** The same names and order as skill_read, so an edit lands on the skill the bot read. */
export async function visibleSkillNames(
  prisma: Pick<Prisma.TransactionClient, "agentSkill" | "space">,
  owner: SkillOwner,
) {
  return prisma.agentSkill.findMany({
    ...(await visibleSkillListQuery(prisma, owner)),
    select: { id: true, name: true },
  });
}

export async function findOwnedSkillRow(
  prisma: Pick<Prisma.TransactionClient, "agentSkill" | "space">,
  owner: SkillOwner,
  input: SkillLookup,
): Promise<AgentSkillRow | undefined> {
  if (input.skillId) {
    const row = await prisma.agentSkill.findFirst({
      where: { id: input.skillId, ...personalOrOrganizationItemIn(owner) },
      select: SKILL_ROW_SELECT,
    });
    return row ?? undefined;
  }
  if (!input.name?.trim()) return undefined;
  const match = matchSkill(await visibleSkillNames(prisma, owner), input);
  if (!match) return undefined;
  const found = await prisma.agentSkill.findFirst({
    where: { id: match.id, ...personalOrOrganizationItemIn(owner) },
    select: SKILL_ROW_SELECT,
  });
  // A rename between the two reads must not bind the renamed skill under the old name.
  return found && matchSkill([found], input) ? found : undefined;
}

async function applySkillOperation(
  prisma: Prisma.TransactionClient,
  owner: SkillOwner,
  operation: SkillManageOperation,
  changedSpaces: Set<string>,
): Promise<Record<string, unknown>> {
  if (operation.action === "create") {
    return skillCreateFromTool(prisma, owner, {
      name: operation.name,
      content: operation.content,
      ...(operation.category ? { category: operation.category } : {}),
    });
  }

  const row = await findOwnedSkillRow(
    prisma,
    owner,
    operation.skillId ? { skillId: operation.skillId } : { name: operation.name },
  );
  if (!row) return { error: "Skill not found." };
  if (row.source !== "user" || row.id.startsWith("builtin:")) {
    return { error: "Builtin and plugin skills are read-only." };
  }
  if (Object.hasOwn(row, "organizationId") && row.organizationId) {
    return { error: "Organization skills are read-only." };
  }

  if (operation.action === "patch" && operation.content !== undefined) {
    return skillUpdateInTransaction(
      prisma,
      owner,
      { skillId: row.id, content: operation.content, verbatim: true },
      changedSpaces,
      toRecord(row),
    );
  }

  if (operation.action === "patch") {
    const target = operation.file_path ?? "SKILL.md";
    if (target === "SKILL.md") {
      const ambiguous = ambiguousReplacement(
        row.content,
        operation.old_string!,
        operation.replace_all === true,
      );
      if (ambiguous) return { error: ambiguous };
      const next = replaceInText(
        row.content,
        operation.old_string!,
        operation.new_string!,
        operation.replace_all === true,
        { unit: "chars", value: MAX_SKILL_CONTENT_CHARS },
      );
      if (next === undefined) return { error: "old_string was not found in SKILL.md." };
      return skillUpdateInTransaction(
        prisma,
        owner,
        { skillId: row.id, content: next, verbatim: true },
        changedSpaces,
        toRecord(row),
      );
    }
    const parsed = skillFilesForWrite(row.files, row.id);
    if ("error" in parsed) return parsed;
    const files = parsed.files;
    if (!Object.hasOwn(files, target)) return { error: `No file "${target}" in this skill.` };
    const ambiguous = ambiguousReplacement(
      files[target]!,
      operation.old_string!,
      operation.replace_all === true,
    );
    if (ambiguous) return { error: ambiguous };
    const next = replaceInText(
      files[target]!,
      operation.old_string!,
      operation.new_string!,
      operation.replace_all === true,
    );
    if (next === undefined) return { error: `old_string was not found in "${target}".` };
    const validated = validateSkillFile(row.id, target, next, false);
    if ("error" in validated) return validated;
    const nextFiles = { ...files, [target]: validated.file.content };
    const limit = checkSkillFileLimits(nextFiles);
    if (limit) return { error: limit };
    const conflict = await updateSkillFiles(prisma, owner, row, nextFiles);
    if (conflict) return conflict;
    return { ok: true, name: row.name, file: target };
  }

  if (operation.action === "write_file") {
    const parsed = skillFilesForWrite(row.files, row.id);
    if ("error" in parsed) return parsed;
    const existing = parsed.files;
    const validated = validateSkillFile(
      row.id,
      operation.file_path,
      operation.file_content,
      !Object.hasOwn(existing, operation.file_path),
    );
    if ("error" in validated) return validated;
    const files = { ...existing, [validated.file.path]: validated.file.content };
    const limit = checkSkillFileLimits(files);
    if (limit) return { error: limit };
    const conflict = await updateSkillFiles(prisma, owner, row, files);
    if (conflict) return conflict;
    return { ok: true, name: row.name, file: validated.file.path };
  }

  const parsed = skillFilesForWrite(row.files, row.id);
  if ("error" in parsed) return parsed;
  const files = parsed.files;
  if (!Object.hasOwn(files, operation.file_path)) {
    return { error: `No file "${operation.file_path}" in this skill.` };
  }
  delete files[operation.file_path];
  const conflict = await updateSkillFiles(prisma, owner, row, files);
  if (conflict) return conflict;
  return { ok: true, name: row.name, file: operation.file_path };
}

export async function skillManageFromTool(
  prisma: PrismaClient,
  owner: SkillOwner,
  operations: unknown,
  events?: Pick<ThreadEvents, "publishSpaceChange">,
): Promise<Record<string, unknown>> {
  if (!Array.isArray(operations) || operations.length === 0) {
    return { error: "Provide at least one operation." };
  }
  if (operations.length > MAX_SKILL_OPERATIONS) {
    return { error: `Use at most ${MAX_SKILL_OPERATIONS} operations per call.` };
  }
  const parsed: SkillManageOperation[] = [];
  for (const [index, raw] of operations.entries()) {
    const operation = parseSkillOperation(raw);
    if ("error" in operation) return { error: `Operation ${index + 1}: ${operation.error}` };
    parsed.push(operation);
  }

  const changedSpaces = new Set<string>();
  try {
    const result = await prisma.$transaction(async (tx) => {
      // Settings renames take this lock before the row; take it first here too.
      await lockOwner(tx, owner.userId, "names:skill");
      const results: Array<Record<string, unknown>> = [];
      for (const [index, operation] of parsed.entries()) {
        const applied = await applySkillOperation(tx, owner, operation, changedSpaces);
        if ("error" in applied) {
          throw new SkillManageError(`Operation ${index + 1}: ${String(applied.error)}`);
        }
        results.push(applied);
      }
      return { ok: true, results };
    });
    if (changedSpaces.size > 0) {
      await bestEffort(
        "signal routines renamed by a skill",
        signalRenamedRoutines(events, [...changedSpaces]),
      );
    }
    return result;
  } catch (error) {
    if (error instanceof ClientError) return { error: error.message };
    throw error;
  }
}
