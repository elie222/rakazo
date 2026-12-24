import { randomUUID } from "node:crypto";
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
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  agentListFilters,
  assertNameFreeWhereAvailable,
  availableInSpace,
  availableSkillsIn,
  lockOwner,
  Prisma,
  personalOrOrganizationItemIn,
  readJsonColumn,
  runAsSystemInTransaction,
  spaceAvailability,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import * as z from "zod";
import { MAX_SKILL_FILES, MAX_SKILL_FILES_BYTES } from "../integrations/plugin-connectors.js";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.prompt.js";

export const SKILL_TOOL_NAMES = new Set(["skill_read", "skill_manage", "skill_delete"]);

/** Match CreateAgentSkillInput / UpdateAgentSkillInput / parseSkillMd bounds. */
const MAX_SKILL_CONTENT_CHARS = 100_000;
const MAX_SKILL_NAME_CHARS = 80;
const MAX_SKILL_DESCRIPTION_CHARS = 2000;

type SkillOwner = {
  spaceId: string;
  userId: string;
};

type SkillEditor = SkillOwner & { botId: string };

const MAX_SKILL_EDITS = 20;

type AgentSkillRow = {
  id: string;
  name: string;
  description: string;
  content: string;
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
    content: row.content,
    source,
    ...(row.organizationId ? { organization: true } : {}),
    readOnly: isSkillReadOnly(source) || Boolean(row.organizationId),
  };
}

export function builtinAgentSkillRecords(
  hidden?: ReadonlySet<string>,
): Array<SkillRecord & { id: string }> {
  return BUILTIN_AGENT_SKILLS.filter((skill) => !hidden?.has(skill.name.toLowerCase())).map(
    (skill) => ({
      id: `builtin:${skill.name}`,
      name: skill.name,
      description: skill.description,
      content: skill.content,
      source: "builtin" as const,
      readOnly: true,
    }),
  );
}

export async function hiddenBuiltinSkillNames(
  prisma: Partial<Pick<PrismaClient, "user">>,
  userId: string,
): Promise<Set<string>> {
  const row = await prisma.user?.findUnique({
    where: { id: userId },
    select: { hiddenBuiltinSkills: true },
  });
  return new Set((row?.hiddenBuiltinSkills ?? []).map((name) => name.toLowerCase()));
}

function rejectOversizedContent(content: string): string | undefined {
  if (content.length > MAX_SKILL_CONTENT_CHARS) {
    return `Skill content must be at most ${MAX_SKILL_CONTENT_CHARS} characters.`;
  }
  return undefined;
}

function rejectInvalidSkillFields(name: string, description: string): string | undefined {
  if (!name) return "Skill name is required.";
  if (!description) return "Skill description is required.";
  if (name.length > MAX_SKILL_NAME_CHARS) {
    return `Skill name must be at most ${MAX_SKILL_NAME_CHARS} characters.`;
  }
  if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    return `Skill description must be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters.`;
  }
  return undefined;
}

/** One change to one text of a skill, as kept in `agent_skills.edits`, newest first. */
const StoredSkillEdit = z.object({
  id: z.string(),
  /** The file's path; null for SKILL.md. */
  path: z.string().nullable(),
  /** Null before a file was added, and after it was removed. */
  before: z.string().nullable(),
  after: z.string().nullable(),
  /** Set when a bot made the edit, else `userId` is. */
  botId: z.string().optional(),
  userId: z.string().optional(),
  undone: z.boolean(),
  createdAt: z.string(),
});
type StoredSkillEdit = z.infer<typeof StoredSkillEdit>;

export function readSkillEdits(skillId: string, value: unknown): StoredSkillEdit[] {
  const row = { table: "agent_skills", column: "edits", id: skillId };
  return readJsonColumn(StoredSkillEdit.array(), value, row, "reject");
}

/** Every writer of a skill's text or files holds this row lock, so no edit drops another's entry. */
export async function lockSkillEdits(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  skillId: string,
): Promise<StoredSkillEdit[]> {
  const [row] = await tx.$queryRaw<{ edits: unknown }[]>`
    SELECT edits FROM agent_skills WHERE id = ${skillId} FOR UPDATE`;
  return row ? readSkillEdits(skillId, row.edits) : [];
}

export function addSkillEdit(
  edits: StoredSkillEdit[],
  edit: Pick<StoredSkillEdit, "path" | "before" | "after" | "botId" | "userId">,
): StoredSkillEdit[] {
  if (edit.before === edit.after) return edits;
  const added = { ...edit, id: randomUUID(), undone: false, createdAt: new Date().toISOString() };
  return [added, ...edits].slice(0, MAX_SKILL_EDITS);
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
  prisma: PrismaClient,
  owner: SkillOwner,
  where?: Awaited<ReturnType<typeof availableSkillsIn>>,
): Promise<Array<SkillRecord & { id: string }>> {
  const [rows, hidden] = await Promise.all([
    prisma.agentSkill.findMany({
      where: where ?? (await availableSkillsIn(prisma, owner)),
      orderBy: VISIBLE_SKILL_ORDER,
      // Reference files are read one at a time through skill_read, never with the catalog.
      omit: { files: true },
    }),
    hiddenBuiltinSkillNames(prisma, owner.userId),
  ]);
  const installIds = [
    ...new Set(
      rows
        .filter((row) => !("install" in row && row.install !== undefined))
        .map((row) => row.installId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const installsById =
    installIds.length > 0
      ? new Map(
          (
            await prisma.capabilityInstall.findMany({
              where: { id: { in: installIds } },
              select: { id: true, source: true },
            })
          ).map((row) => [row.id, { source: row.source }]),
        )
      : undefined;
  const rowsWithInstall = rows.map((row) => ({
    ...row,
    install:
      "install" in row && row.install !== undefined
        ? (row as { install?: { source: string } | null }).install
        : row.installId
          ? (installsById?.get(row.installId) ?? null)
          : null,
  }));
  return mergeBuiltinSkills(builtinAgentSkillRecords(hidden), rowsWithInstall.map(toRecord));
}

export async function listAgentSkillRecords(prisma: PrismaClient, owner: SkillOwner) {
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

function matchSkill<T extends SkillKey>(skills: readonly T[], input: SkillLookup) {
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

async function findOwnedSkill(prisma: PrismaClient, owner: SkillOwner, input: SkillLookup) {
  return matchSkill(await listVisibleSkillRecords(prisma, owner), input);
}

async function findPersonalSkillName(prisma: PrismaClient, owner: SkillOwner, name: string) {
  const [rows, hidden] = await Promise.all([
    prisma.agentSkill.findMany({
      where: { ...availableInSpace(owner), organizationId: null },
      select: { id: true, name: true },
    }),
    hiddenBuiltinSkillNames(prisma, owner.userId),
  ]);
  return findSkillByName(
    mergeBuiltinSkills<SkillKey>(builtinAgentSkillRecords(hidden), rows),
    name,
  );
}

/** The text files stored beside a skill's SKILL.md, keyed by relative path. */
export function skillFiles(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export function skillFileAt(value: unknown, path: string): string | null {
  const files = skillFiles(value);
  return Object.hasOwn(files, path) ? files[path]! : null;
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
  const { files, missed } = editCuratedSkillFiles(row?.install?.source, skillFiles(row?.files));
  if (missed.length)
    getLogger().warn("skill.curated_edit_missed", { skill: skill.name, files: missed });
  const paths = Object.keys(files).sort();
  const wanted = input.file?.trim().replace(/^\.\//, "");
  if (wanted) {
    // Only exact stored paths resolve, so no path can reach outside the skill.
    const text = Object.hasOwn(files, wanted) ? files[wanted] : undefined;
    if (text === undefined) return { error: `No file "${wanted}" in this skill.`, files: paths };
    return { name: skill.name, file: wanted, content: text };
  }
  const result = {
    name: skill.name,
    description: skill.description,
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
  prisma: PrismaClient,
  owner: SkillOwner,
  input: { name?: string; description?: string; body?: string; content?: string },
): Promise<Record<string, unknown>> {
  let name = "";
  let description = "";
  let content = "";
  if (input.content?.trim()) {
    const parsed = parseSkillMd(input.content);
    if ("error" in parsed) return { error: parsed.error };
    name = parsed.name;
    description = parsed.description;
    content = buildSkillMd(parsed);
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
    content = buildSkillMd({ name, description, body });
  }

  const oversized = rejectOversizedContent(content);
  if (oversized) return { error: oversized };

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
      hint: `Created skill. Mention /${row.name} so the user can open it.`,
    };
  } catch {
    return { error: "Could not create skill (name may already exist)." };
  }
}

export async function skillUpdateFromTool(
  prisma: PrismaClient,
  owner: SkillEditor,
  input: {
    name?: string;
    skillId?: string;
    newName?: string;
    description?: string;
    body?: string;
    content?: string;
  },
  events?: Pick<ThreadEvents, "publishSpaceChange">,
): Promise<Record<string, unknown>> {
  const existing = await findOwnedSkill(prisma, owner, {
    skillId: input.skillId,
    name: input.name,
  });
  if (!existing) return { error: "Skill not found." };
  if (existing.readOnly || existing.source !== "user" || existing.id.startsWith("builtin:")) {
    return { error: "Builtin and plugin skills are read-only." };
  }

  let nextContent = existing.content;
  let nextName = existing.name;
  let nextDescription = existing.description;

  if (input.content?.trim()) {
    const parsed = parseSkillMd(input.content);
    if ("error" in parsed) return { error: parsed.error };
    nextName = parsed.name;
    nextDescription = parsed.description;
    nextContent = buildSkillMd(parsed);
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

  try {
    // Re-scope mutate to owner + user source so a stale id cannot cross tenants.
    const changed = await prisma.$transaction(async (tx) => {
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
      const edits = await lockSkillEdits(tx, existing.id);
      const updated = await tx.agentSkill.updateMany({
        where: {
          id: existing.id,
          ...availableInSpace(owner),
          source: "user",
          // A rename that lost a race must not leave routines pointing at a stale name.
          name: existing.name,
          content: existing.content,
        },
        data: {
          name: nextName,
          description: nextDescription,
          content: nextContent,
          edits: addSkillEdit(edits, {
            path: null,
            before: existing.content,
            after: nextContent,
            botId: owner.botId,
          }),
        },
      });
      if (updated.count !== 1) return null;
      if (!renamed) return [];
      // The owner's routines in the other spaces the skill is available in sit outside this run's
      // space, so read them by owner as the settings screen does.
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
    });
    if (!changed)
      return { error: "Could not update skill. It may have changed; read it and try again." };
    await signalRenamedRoutines(events, changed);
    return { ok: true, id: existing.id, name: nextName, description: nextDescription };
  } catch (error) {
    if (error instanceof ClientError) return { error: error.message };
    return { error: "Could not update skill." };
  }
}

export async function skillDeleteFromTool(
  prisma: PrismaClient,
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

const ALLOWED_SKILL_FILE_PREFIXES = ["references/", "templates/", "scripts/", "assets/"] as const;
const MAX_SKILL_FILE_BYTES = 100_000;

function validateSupportingFiles(
  files: Record<string, string>,
  writtenContent?: string,
): string | undefined {
  if (writtenContent !== undefined && Buffer.byteLength(writtenContent) > MAX_SKILL_FILE_BYTES) {
    return `Skill files must be at most ${MAX_SKILL_FILE_BYTES} UTF-8 bytes each.`;
  }
  const contents = Object.values(files);
  if (contents.length > MAX_SKILL_FILES) {
    return `A skill can have at most ${MAX_SKILL_FILES} files.`;
  }
  if (
    contents.reduce((bytes, text) => bytes + Buffer.byteLength(text), 0) > MAX_SKILL_FILES_BYTES
  ) {
    return `Skill files can use at most ${MAX_SKILL_FILES_BYTES} UTF-8 bytes in total.`;
  }
  return undefined;
}

async function saveSupportingFiles(
  prisma: PrismaClient,
  owner: SkillEditor,
  row: { id: string; files: unknown },
  path: string,
  nextFiles: Record<string, string>,
  writtenContent?: string,
): Promise<{ error: string } | undefined> {
  const invalid = validateSupportingFiles(nextFiles, writtenContent);
  if (invalid) return { error: invalid };
  const updated = await prisma.$transaction(async (tx) => {
    const edits = await lockSkillEdits(tx, row.id);
    return tx.agentSkill.updateMany({
      where: {
        id: row.id,
        ...availableInSpace(owner),
        source: "user",
        files: { equals: (row.files ?? Prisma.AnyNull) as Prisma.InputJsonValue },
      },
      data: {
        files: nextFiles,
        edits: addSkillEdit(edits, {
          path,
          before: skillFileAt(row.files, path),
          after: writtenContent ?? null,
          botId: owner.botId,
        }),
      },
    });
  });
  if (updated.count !== 1) {
    return { error: "The skill changed while saving its file. Read it and try again." };
  }
  return undefined;
}

function normalizeSupportingFilePath(
  raw: string | undefined,
): { path: string } | { error: string } {
  const normalized = (raw ?? "").trim().replace(/^\.\//, "");
  if (!normalized || normalized.length > 200) {
    return { error: "Supporting file path is required (at most 200 characters)." };
  }
  if (normalized.includes("\\") || normalized.includes("\0") || normalized.startsWith("/")) {
    return { error: "Invalid supporting file path." };
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { error: "Invalid supporting file path." };
  }
  if (!ALLOWED_SKILL_FILE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return {
      error: "Supporting file path must be under references/, templates/, scripts/, or assets/.",
    };
  }
  return { path: normalized };
}

function applyExactPatch(
  source: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): { text: string; replacements: number } | { error: string } {
  if (!oldString) return { error: "old_string must be non-empty." };
  const parts = source.split(oldString);
  const count = parts.length - 1;
  if (count === 0) return { error: "old_string was not found in the target file." };
  if (count > 1 && !replaceAll) {
    return {
      error: `old_string matched ${count} times; provide more surrounding context or set replace_all: true.`,
    };
  }
  const text = replaceAll
    ? parts.join(newString)
    : `${parts[0]}${newString}${parts.slice(1).join(oldString)}`;
  return { text, replacements: replaceAll ? count : 1 };
}

async function findEditableSkillWithFiles(
  prisma: PrismaClient,
  owner: SkillOwner,
  input: SkillLookup,
) {
  const existing = await findOwnedSkill(prisma, owner, input);
  if (!existing) return { error: "Skill not found." } as const;
  if (existing.readOnly || existing.source !== "user" || existing.id.startsWith("builtin:")) {
    return { error: "Builtin and plugin skills are read-only." } as const;
  }
  const row = await prisma.agentSkill.findFirst({
    where: { id: existing.id, ...availableInSpace(owner), source: "user" },
    select: { id: true, name: true, description: true, content: true, files: true },
  });
  if (!row) return { error: "Skill not found." } as const;
  return { row } as const;
}

export async function skillManageFromTool(
  prisma: PrismaClient,
  owner: SkillEditor,
  input: Parameters<typeof manageSkill>[2],
  events?: Pick<ThreadEvents, "publishSpaceChange">,
): Promise<Record<string, unknown>> {
  const result = await manageSkill(prisma, owner, input, events);
  if (!("error" in result) && events?.publishSpaceChange)
    void bestEffort(
      "publish skill change",
      events.publishSpaceChange(owner.spaceId, "capabilities"),
    );
  return result;
}

async function manageSkill(
  prisma: PrismaClient,
  owner: SkillEditor,
  input: {
    action?: string;
    name?: string;
    skillId?: string;
    newName?: string;
    description?: string;
    body?: string;
    content?: string;
    old_string?: string;
    new_string?: string;
    replace_all?: boolean;
    file?: string;
    file_content?: string;
  },
  events?: Pick<ThreadEvents, "publishSpaceChange">,
): Promise<Record<string, unknown>> {
  switch (input.action) {
    case "create":
      return skillCreateFromTool(prisma, owner, {
        name: input.name,
        description: input.description,
        body: input.body,
        content: input.content,
      });
    case "update":
      return skillUpdateFromTool(
        prisma,
        owner,
        {
          name: input.name,
          skillId: input.skillId,
          newName: input.newName,
          description: input.description,
          body: input.body,
          content: input.content,
        },
        events,
      );
    case "patch": {
      const found = await findEditableSkillWithFiles(prisma, owner, {
        name: input.name,
        skillId: input.skillId,
      });
      if ("error" in found) return found;
      const { row } = found;
      if (input.old_string === undefined || input.new_string === undefined) {
        return { error: "patch requires old_string and new_string." };
      }
      if (input.file?.trim()) {
        const checked = normalizeSupportingFilePath(input.file);
        if ("error" in checked) return checked;
        const files = skillFiles(row.files);
        const current = Object.hasOwn(files, checked.path) ? files[checked.path] : undefined;
        if (current === undefined) {
          return {
            error: `No file "${checked.path}" in this skill.`,
            files: Object.keys(files).sort(),
          };
        }
        const patched = applyExactPatch(
          current,
          input.old_string,
          input.new_string,
          Boolean(input.replace_all),
        );
        if ("error" in patched) return patched;
        const nextFiles = { ...files, [checked.path]: patched.text };
        const failed = await saveSupportingFiles(
          prisma,
          owner,
          row,
          checked.path,
          nextFiles,
          patched.text,
        );
        if (failed) return failed;
        return {
          ok: true,
          id: row.id,
          name: row.name,
          file: checked.path,
          replacements: patched.replacements,
        };
      }
      const patched = applyExactPatch(
        row.content,
        input.old_string,
        input.new_string,
        Boolean(input.replace_all),
      );
      if ("error" in patched) return patched;
      const updated = await skillUpdateFromTool(
        prisma,
        owner,
        { skillId: row.id, content: patched.text },
        events,
      );
      return "error" in updated ? updated : { ...updated, replacements: patched.replacements };
    }
    case "write_file": {
      const found = await findEditableSkillWithFiles(prisma, owner, {
        name: input.name,
        skillId: input.skillId,
      });
      if ("error" in found) return found;
      const { row } = found;
      const checked = normalizeSupportingFilePath(input.file);
      if ("error" in checked) return checked;
      if (input.file_content === undefined) return { error: "write_file requires file_content." };
      const files = skillFiles(row.files);
      const nextFiles = { ...files, [checked.path]: input.file_content };
      const failed = await saveSupportingFiles(
        prisma,
        owner,
        row,
        checked.path,
        nextFiles,
        input.file_content,
      );
      if (failed) return failed;
      return { ok: true, id: row.id, name: row.name, file: checked.path };
    }
    case "remove_file": {
      const found = await findEditableSkillWithFiles(prisma, owner, {
        name: input.name,
        skillId: input.skillId,
      });
      if ("error" in found) return found;
      const { row } = found;
      const checked = normalizeSupportingFilePath(input.file);
      if ("error" in checked) return checked;
      const files = skillFiles(row.files);
      if (!Object.hasOwn(files, checked.path)) {
        return {
          error: `No file "${checked.path}" in this skill.`,
          files: Object.keys(files).sort(),
        };
      }
      const nextFiles = { ...files };
      delete nextFiles[checked.path];
      const failed = await saveSupportingFiles(prisma, owner, row, checked.path, nextFiles);
      if (failed) return failed;
      return { ok: true, id: row.id, name: row.name, removed: checked.path };
    }
    default:
      return { error: "Unknown action. Use create, update, patch, write_file, or remove_file." };
  }
}
