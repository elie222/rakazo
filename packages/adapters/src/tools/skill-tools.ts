import type { AgentSkill } from "@rakazo/contracts";
import type { SkillRecord, SkillSource } from "@rakazo/core";
import {
  buildSkillMd,
  ClientError,
  expandSkillReferencesInPrompt,
  extractForcedSkillName,
  extractRoutineSkillMentions,
  findSkillByName,
  isSkillReadOnly,
  mergeBuiltinSkills,
  parseSkillMd,
  renameRoutineSkillMentions,
  routineSkillMentionSequence,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  assertNameFreeWhereAvailable,
  availableInSpace,
  lockOwner,
  personalOrOrganizationItemIn,
  personalOrOrganizationItemListIn,
  runAsSystemInTransaction,
  spaceAvailability,
} from "@rakazo/db";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.prompt.js";

export const SKILL_TOOL_NAMES = new Set([
  "skill_read",
  "skill_create",
  "skill_update",
  "skill_delete",
]);

/** Match CreateAgentSkillInput / UpdateAgentSkillInput / parseSkillMd bounds. */
const MAX_SKILL_CONTENT_CHARS = 100_000;
const MAX_SKILL_NAME_CHARS = 80;
const MAX_SKILL_DESCRIPTION_CHARS = 2000;

type SkillOwner = {
  spaceId: string;
  userId: string;
};

type AgentSkillRow = {
  id: string;
  name: string;
  description: string;
  content: string;
  source: string;
  organizationId?: string | null;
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
    description: row.description,
    content: row.content,
    source,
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

export async function instanceSkills(
  db: Pick<Prisma.TransactionClient, "instanceSkill">,
  includeContent = true,
  where?: Prisma.InstanceSkillWhereInput,
): Promise<AgentSkill[]> {
  const rows = await db.instanceSkill.findMany({
    where,
    select: { id: true, name: true, description: true, content: includeContent, createdAt: true },
    orderBy: { name: "asc" },
  });
  return rows.map(({ id, name, description, content, createdAt }) => ({
    id: `instance:${id}`,
    name,
    description,
    content: content ?? "",
    createdAt: createdAt.toISOString(),
    updatedAt: createdAt.toISOString(),
    source: "instance",
    readOnly: true,
  }));
}

export async function defaultSkillRecords(
  db: Partial<Pick<Prisma.TransactionClient, "instanceSkill" | "user">>,
  userId: string,
  includeContent = true,
  where?: Prisma.InstanceSkillWhereInput,
): Promise<AgentSkill[]> {
  const [hidden, shared] = await Promise.all([
    hiddenBuiltinSkillNames(db, userId),
    db.instanceSkill
      ? instanceSkills({ instanceSkill: db.instanceSkill }, includeContent, where)
      : [],
  ]);
  return mergeBuiltinSkills<AgentSkill>(
    shared,
    builtinAgentSkillRecords(hidden).map((skill) => ({
      ...skill,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    })),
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

/** Repairs references in the same transaction as the skill rename. */
export async function renameSkillInRoutines(
  db: Pick<Prisma.TransactionClient, "agentSkill" | "routine"> &
    Partial<Pick<Prisma.TransactionClient, "user" | "instanceSkill">>,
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
        ...visibleSkillQuery(routine),
        select: { id: true, name: true },
      });
      catalogs.set(key, rows);
    }
    if (!rows.some((row) => row.id === skillId)) continue;

    const builtins = await defaultSkillRecords(db, routine.userId, false);
    const before = mergeBuiltinSkills<SkillKey>(
      builtins,
      rows.map((row) => (row.id === skillId ? { ...row, name: from } : row)),
    );
    if (findSkillByName(before, from)?.id !== skillId) continue;

    const names = before.map(({ name }) => name.trim().toLowerCase());
    const renames = new Map(names.map((name) => [name, name]));
    renames.set(from.trim().toLowerCase(), to);
    const prompt = renameRoutineSkillMentions(routine.prompt, renames);
    if (prompt === routine.prompt) continue;

    const after = mergeBuiltinSkills<SkillKey>(builtins, rows);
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

function visibleSkillQuery(owner: SkillOwner) {
  return {
    where: personalOrOrganizationItemIn(owner),
    orderBy: VISIBLE_SKILL_ORDER,
  } satisfies Prisma.AgentSkillFindManyArgs;
}

async function visibleSkillListQuery(prisma: PrismaClient, owner: SkillOwner) {
  return {
    where: await personalOrOrganizationItemListIn(prisma, owner),
    orderBy: VISIBLE_SKILL_ORDER,
  } satisfies Prisma.AgentSkillFindManyArgs;
}

async function listVisibleSkillRecords(
  prisma: PrismaClient,
  owner: SkillOwner,
  includeSharedContent = true,
): Promise<Array<SkillRecord & { id: string }>> {
  const [rows, defaults] = await Promise.all([
    prisma.agentSkill.findMany({
      ...(await visibleSkillListQuery(prisma, owner)),
      // Reference files are read one at a time through skill_read, never with the catalog.
      omit: { files: true },
    }),
    defaultSkillRecords(prisma, owner.userId, includeSharedContent),
  ]);
  return mergeBuiltinSkills<SkillRecord & { id: string }>(defaults, rows.map(toRecord));
}

export async function listAgentSkillRecords(
  prisma: PrismaClient,
  owner: SkillOwner,
  includeSharedContent: boolean | string[] = true,
) {
  const records = await listVisibleSkillRecords(prisma, owner, includeSharedContent === true);
  const seen = new Set<string>();
  const unique = records.filter((skill) => {
    const name = skill.name.trim().toLowerCase();
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
  return Array.isArray(includeSharedContent)
    ? loadSharedReferences(prisma, includeSharedContent, unique)
    : unique;
}

export async function expandTurnSkills(
  prisma: PrismaClient,
  prompt: string,
  skills: SkillRecord[],
  routine: boolean,
) {
  // Scheduled tasks already carry the documents selected at fire time.
  if (routine) {
    const forced = extractForcedSkillName(prompt);
    if (forced?.rest.startsWith("---")) {
      const embedded = parseSkillMd(forced.rest);
      if (!("error" in embedded) && embedded.name === forced.name) return prompt;
    }
  }
  return expandSkillReferencesInPrompt(prompt, await loadSharedReferences(prisma, prompt, skills));
}

/** Load only shared instructions that will be expanded into this turn. */
export async function loadSharedReferences<T extends SkillRecord>(
  prisma: Pick<Prisma.TransactionClient, "instanceSkill">,
  prompts: string | string[],
  skills: T[],
) {
  const shared = skills.filter((skill) => skill.source === "instance");
  if (!shared.length) return skills;
  const names = skills.map((skill) => skill.name);
  const mentions = new Set<string>();
  for (const prompt of typeof prompts === "string" ? [prompts] : prompts) {
    const forced = extractForcedSkillName(prompt);
    if (forced) mentions.add(forced.name);
    for (const name of extractRoutineSkillMentions(prompt, names)) mentions.add(name);
  }
  const ids = [...mentions].flatMap((name) => {
    const match = findSkillByName(shared, name);
    return match?.id ? [match.id.slice("instance:".length)] : [];
  });
  if (!ids.length) return skills;
  const rows = await prisma.instanceSkill.findMany({
    where: { id: { in: ids } },
    select: { id: true, content: true },
  });
  const contents = new Map(rows.map((row) => [`instance:${row.id}`, row.content]));
  return skills.flatMap((skill) => {
    if (
      !skill.id ||
      !ids.includes(skill.id.slice("instance:".length)) ||
      skill.source !== "instance"
    )
      return [skill];
    const content = contents.get(skill.id);
    return content ? [{ ...skill, content }] : [];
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

export async function skillReadFromTool(
  prisma: PrismaClient,
  owner: SkillOwner,
  input: { name?: string; skillId?: string; file?: string },
): Promise<Record<string, unknown>> {
  const [keys, defaults] = await Promise.all([
    prisma.agentSkill.findMany({
      ...(await visibleSkillListQuery(prisma, owner)),
      select: { id: true, name: true },
    }),
    defaultSkillRecords(prisma, owner.userId, false),
  ]);
  // Builtins already have a document. Stored entries have only a name and ID here.
  const catalog = mergeBuiltinSkills<SkillKey | (SkillRecord & { id: string })>(defaults, keys);
  const key = matchSkill(catalog, input);
  if (!key) return { error: "Skill not found." };

  const builtin = "readOnly" in key ? key : undefined;
  if (builtin?.source === "instance") {
    const row = await prisma.instanceSkill.findUnique({
      where: { id: builtin.id.slice("instance:".length) },
      select: { content: true },
    });
    if (!row) return { error: "Skill not found." };
    builtin.content = row.content;
  }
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
        },
      });
  const skill = builtin ?? (row && toRecord(row));
  if (!skill) return { error: "Skill not found." };
  const files = skillFiles(row?.files);
  const paths = Object.keys(files).sort();
  const wanted = input.file?.trim().replace(/^\.\//, "");
  if (wanted) {
    // Only exact stored paths resolve, so no path can reach outside the skill.
    const text = Object.hasOwn(files, wanted) ? files[wanted] : undefined;
    if (text === undefined) return { error: `No file "${wanted}" in this skill.`, files: paths };
    return { name: skill.name, file: wanted, content: text };
  }
  return {
    name: skill.name,
    description: skill.description,
    source: skill.source,
    readOnly: skill.readOnly,
    content: skill.content,
    ...(paths.length ? { files: paths } : {}),
  };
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
  owner: SkillOwner,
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
      const updated = await tx.agentSkill.updateMany({
        where: {
          id: existing.id,
          ...availableInSpace(owner),
          source: "user",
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
