import { ORPCError } from "@orpc/server";
import {
  builtinAgentSkillRecords,
  hiddenBuiltinSkillNames,
  MAX_SKILL_FILES,
  MAX_SKILL_FILES_BYTES,
  recordSkillEdit,
  renameSkillInRoutines,
  signalRenamedRoutines,
  skillFileAt,
} from "@rakazo/adapters";
import type { Actor, AgentSkill, AgentSkillEdit, AgentSkillSource } from "@rakazo/contracts";
import { UpdateAgentSkillInput } from "@rakazo/contracts";
import type { SkillSource } from "@rakazo/core";
import {
  buildSkillMd,
  ClientError,
  findSkillByName,
  isSkillReadOnly,
  mergeBuiltinSkills,
  parseSkillMd,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  assertNameFreeWhereAvailable,
  availableSkillsIn,
  IsolationError,
  isUniqueViolation,
  JsonObject,
  lockOwner,
  managedOrganizationId,
  Prisma,
  personalOrManagedOrganizationItemIn,
  personalOrOrganizationItemIn,
  readJsonColumn,
  requireManagedOrganizationId,
  runAsSystem,
  runAsSystemInTransaction,
  spaceAvailability,
  TransactionConflictError,
  withTransactionRetry,
} from "@rakazo/db";
import { z } from "zod";
import { userAddedAvailability } from "../spaces/name-claims.js";
import {
  signalCapabilitiesChange,
  signalSpaceCapabilities,
} from "../spaces/organization-capabilities.js";
import { diffSkillLines } from "./skill-diff.js";

type AgentSkillRow = {
  id: string;
  spaceId: string | null;
  organizationId?: string | null;
  installId?: string | null;
  allSpaces: boolean;
  availableIn?: Array<{ spaceId: string }>;
  name: string;
  description: string;
  content: string;
  source: string;
  createdAt: Date;
  updatedAt: Date;
};

/** Putting back one side of a recorded edit, which only the edit's other side may be replaced by. */
type Reapply = { editId: string; undone: boolean; expected: string | null };

function skillChangedSince() {
  return new ClientError("CONFLICT", "This skill changed since. Reload and try again.");
}

function textAt(skill: { content: string; files: unknown }, path: string | null) {
  return path === null ? skill.content : skillFileAt(skill.files, path);
}

/** Marks the edit in the transaction that puts its text back; a second request finds it done. */
async function markReapplied(tx: Prisma.TransactionClient, skillId: string, reapply: Reapply) {
  const { count } = await tx.agentSkillEdit.updateMany({
    where: { id: reapply.editId, skillId, undone: !reapply.undone },
    data: { undone: reapply.undone },
  });
  if (count !== 1) throw skillChangedSince();
}

function asSource(value: string): AgentSkillSource {
  if (value === "builtin" || value === "plugin" || value === "user") return value;
  return "user";
}

function mapAgentSkill(row: AgentSkillRow, managedId?: string | null): AgentSkill {
  const source = asSource(row.source);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    content: row.content,
    source,
    ...(row.installId ? { installId: row.installId } : {}),
    readOnly:
      isSkillReadOnly(source as SkillSource) ||
      Boolean(row.organizationId && row.organizationId !== managedId),
    ...(row.organizationId ? { organization: true } : { availability: spaceAvailability(row) }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function builtinCatalog(hidden?: ReadonlySet<string>): AgentSkill[] {
  return builtinAgentSkillRecords(hidden).map((skill) => ({
    ...skill,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }));
}

export function resolveSkillContent(input: {
  content?: string;
  name?: string;
  description?: string;
  body?: string;
  prior?: { content: string };
}): { name: string; description: string; content: string } {
  const ensureContentLimit = (content: string): string => {
    if (content.length > 100_000) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Skill content must be at most 100000 characters.",
      });
    }
    return content;
  };

  if (input.content?.trim()) {
    const parsed = parseSkillMd(input.content);
    if ("error" in parsed) {
      throw new ORPCError("BAD_REQUEST", { message: parsed.error });
    }
    return {
      name: parsed.name,
      description: parsed.description,
      content: ensureContentLimit(buildSkillMd(parsed)),
    };
  }

  const priorParsed = input.prior ? parseSkillMd(input.prior.content) : null;
  if (priorParsed && "error" in priorParsed) {
    throw new ORPCError("BAD_REQUEST", { message: priorParsed.error });
  }

  const name = (input.name ?? priorParsed?.name ?? "").trim();
  const description = (input.description ?? priorParsed?.description ?? "").trim();
  const body = input.body ?? priorParsed?.body ?? "";
  if (!name || !description) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Provide content (SKILL.md) or name + description (+ optional body)",
    });
  }
  const content = buildSkillMd({
    name,
    description,
    body,
    frontmatter: priorParsed && !("error" in priorParsed) ? priorParsed.frontmatter : undefined,
  });
  const validated = parseSkillMd(content);
  if ("error" in validated) {
    throw new ORPCError("BAD_REQUEST", { message: validated.error });
  }
  return {
    name: validated.name,
    description: validated.description,
    content: ensureContentLimit(buildSkillMd(validated)),
  };
}

// Preserve the original keys. A record parser can silently drop "__proto__".
const StoredSkillFiles = z.custom<Record<string, string>>((value) => {
  const parsed = JsonObject.safeParse(value);
  return (
    parsed.success &&
    !Object.hasOwn(parsed.data, "__proto__") &&
    Object.values(parsed.data).every((content) => typeof content === "string")
  );
});

const LIST_ORDER = [
  { organizationId: { sort: "asc", nulls: "first" } },
  { name: "asc" },
  { id: "asc" },
] satisfies Prisma.AgentSkillOrderByWithRelationInput[];

export function createAgentSkillsService(
  prisma: PrismaClient,
  events?: Pick<ThreadEvents, "publishSpaceChange">,
) {
  function hiddenBuiltinSkills(actor: Actor) {
    return hiddenBuiltinSkillNames(prisma, actor.userId);
  }

  async function visible(actor: Actor, skillId: string, db: Prisma.TransactionClient = prisma) {
    const row = await db.agentSkill.findFirst({
      where: { id: skillId, ...(await availableSkillsIn(db, actor)) },
      omit: { files: true },
      include: { availableIn: AVAILABILITY_SELECT },
    });
    if (!row) throw new IsolationError();
    return row;
  }

  async function listAvailableRows(actor: Actor) {
    return prisma.agentSkill.findMany({
      where: await availableSkillsIn(prisma, actor),
      omit: { files: true },
      include: { availableIn: AVAILABILITY_SELECT },
      orderBy: LIST_ORDER,
    });
  }

  async function listAvailableRowsWithoutContent(actor: Actor) {
    const rows = await prisma.agentSkill.findMany({
      where: await availableSkillsIn(prisma, actor),
      omit: { files: true, content: true },
      include: { availableIn: AVAILABILITY_SELECT },
      orderBy: LIST_ORDER,
    });
    return rows.map((row) => ({ ...row, content: "" }));
  }

  async function view(actor: Actor, row: AgentSkillRow) {
    return mapAgentSkill(
      row,
      row.organizationId ? await managedOrganizationId(prisma, actor) : null,
    );
  }

  async function updateFile(
    actor: Actor,
    skillId: string,
    file: { path: string; content: string | null },
    reapply?: Reapply,
  ): Promise<AgentSkill> {
    const { skill, organizationId } = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        const existing = await tx.agentSkill.findFirst({
          where: { id: skillId, ...personalOrOrganizationItemIn(actor) },
          include: { availableIn: AVAILABILITY_SELECT },
        });
        if (!existing) throw new IsolationError();
        const managedId = existing.organizationId
          ? await requireManagedOrganizationId(tx, actor)
          : null;
        const where = { id: skillId, ...personalOrManagedOrganizationItemIn(actor, managedId) };
        if (existing.source !== "user") {
          throw new ClientError("BAD_REQUEST", "Only custom skills can have files updated.");
        }
        const current =
          existing.files === null
            ? {}
            : readJsonColumn(
                StoredSkillFiles,
                existing.files,
                { table: "agent_skills", column: "files", id: skillId },
                "reject",
              );
        const before = skillFileAt(current, file.path);
        if (reapply && before !== reapply.expected) throw skillChangedSince();
        if (before === file.content) {
          return {
            skill: mapAgentSkill(existing, managedId),
            organizationId: existing.organizationId,
          };
        }

        const { [file.path]: _replaced, ...others } = current;
        const files = file.content === null ? others : { ...current, [file.path]: file.content };
        const contents = Object.values(files);
        if (contents.length > MAX_SKILL_FILES) {
          throw new ClientError(
            "BAD_REQUEST",
            `A skill can have at most ${MAX_SKILL_FILES} files.`,
          );
        }
        if (
          contents.reduce((bytes, text) => bytes + Buffer.byteLength(text), 0) >
          MAX_SKILL_FILES_BYTES
        ) {
          throw new ClientError(
            "BAD_REQUEST",
            `Skill files can use at most ${MAX_SKILL_FILES_BYTES} UTF-8 bytes in total.`,
          );
        }

        // Compare the file map itself. Document edits can commit without invalidating this write.
        const updated = await tx.agentSkill.updateMany({
          where: {
            ...where,
            source: "user",
            files: { equals: existing.files ?? Prisma.AnyNull },
          },
          data: { files },
        });
        if (updated.count !== 1) {
          throw new TransactionConflictError("The skill changed while saving its file. Try again.");
        }
        if (reapply) await markReapplied(tx, skillId, reapply);
        else
          await recordSkillEdit(tx, {
            skillId,
            path: file.path,
            before,
            after: file.content,
            userId: actor.userId,
          });
        return {
          skill: mapAgentSkill(await visible(actor, skillId, tx), managedId),
          organizationId: existing.organizationId,
        };
      }),
    );
    signalCapabilitiesChange(prisma, events, actor.spaceId, organizationId);
    return skill;
  }

  /** A skill the actor may change, with its edits newest first. */
  async function skillEdits(actor: Actor, skillId: string) {
    const skill = await prisma.agentSkill.findFirst({
      where: { id: skillId, ...(await availableSkillsIn(prisma, actor)) },
      select: {
        content: true,
        files: true,
        organizationId: true,
        edits: { orderBy: { revision: "desc" } },
      },
    });
    if (!skill) throw new IsolationError();
    if (skill.organizationId) await requireManagedOrganizationId(prisma, actor);
    return { skill, edits: skill.edits };
  }

  const service = {
    async list(actor: Actor): Promise<Omit<AgentSkill, "content">[]> {
      const [rows, hidden] = await Promise.all([
        listAvailableRowsWithoutContent(actor),
        hiddenBuiltinSkills(actor),
      ]);
      const managedId = rows.some((row) => row.organizationId)
        ? await managedOrganizationId(prisma, actor)
        : null;
      return mergeBuiltinSkills(
        builtinCatalog(hidden),
        rows.map((row) => mapAgentSkill(row, managedId)),
      ).map(({ content: _content, ...entry }) => entry);
    },

    async listWithContent(actor: Actor): Promise<AgentSkill[]> {
      const [rows, hidden] = await Promise.all([
        listAvailableRows(actor),
        hiddenBuiltinSkills(actor),
      ]);
      const managedId = rows.some((row) => row.organizationId)
        ? await managedOrganizationId(prisma, actor)
        : null;
      return mergeBuiltinSkills(
        builtinCatalog(hidden),
        rows.map((row) => mapAgentSkill(row, managedId)),
      );
    },

    async get(actor: Actor, input: { skillId?: string; name?: string }): Promise<AgentSkill> {
      if (input.skillId?.startsWith("builtin:")) {
        const hidden = await hiddenBuiltinSkills(actor);
        const builtin = builtinCatalog(hidden).find((skill) => skill.id === input.skillId);
        if (!builtin) throw new IsolationError();
        return builtin;
      }
      if (input.skillId) {
        return view(actor, await visible(actor, input.skillId));
      }
      const name = input.name?.trim() ?? "";
      const [rows, hidden] = await Promise.all([
        listAvailableRows(actor),
        hiddenBuiltinSkills(actor),
      ]);
      const row = findSkillByName(rows, name);
      if (row) return view(actor, row);
      const builtin = findSkillByName(builtinCatalog(hidden), name);
      if (!builtin) throw new IsolationError();
      return builtin;
    },

    async create(
      actor: Actor,
      input: {
        content?: string;
        name?: string;
        description?: string;
        body?: string;
        organization?: boolean;
      },
    ): Promise<AgentSkill> {
      const resolved = resolveSkillContent(input);
      const hidden = input.organization ? undefined : await hiddenBuiltinSkills(actor);
      if (
        builtinCatalog(hidden).some((s) => s.name.toLowerCase() === resolved.name.toLowerCase())
      ) {
        throw new ORPCError("CONFLICT", { message: "A skill with that name already exists." });
      }
      try {
        const row = await prisma.$transaction(async (tx) => {
          const organizationId = input.organization
            ? await requireManagedOrganizationId(tx, actor)
            : null;
          if (!organizationId)
            await assertNameFreeWhereAvailable(
              tx,
              "skill",
              actor,
              resolved.name,
              userAddedAvailability(actor),
            );
          return tx.agentSkill.create({
            data: {
              organizationId,
              spaceId: organizationId ? null : actor.spaceId,
              userId: organizationId ? null : actor.userId,
              name: resolved.name,
              description: resolved.description,
              content: resolved.content,
              source: "user",
              allSpaces: !organizationId,
            },
          });
        });
        signalCapabilitiesChange(prisma, events, actor.spaceId, row.organizationId);
        return mapAgentSkill(row, row.organizationId);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ClientError("CONFLICT", "A skill with that name already exists.");
        }
        throw error;
      }
    },

    async update(
      actor: Actor,
      input: UpdateAgentSkillInput,
      reapply?: Reapply,
    ): Promise<AgentSkill> {
      if (input.file !== undefined) {
        const validated = UpdateAgentSkillInput.safeParse(input);
        if (!validated.success || !validated.data.file) {
          throw new ClientError(
            "BAD_REQUEST",
            validated.error?.issues[0]?.message ?? "Invalid skill file.",
          );
        }
        return updateFile(actor, validated.data.skillId, validated.data.file);
      }
      const existing = await visible(actor, input.skillId);
      if (isSkillReadOnly(asSource(existing.source) as SkillSource)) {
        throw new ORPCError("BAD_REQUEST", { message: "Builtin and plugin skills are read-only." });
      }
      if (reapply && existing.content !== reapply.expected) throw skillChangedSince();
      const resolved = resolveSkillContent({ ...input, prior: existing });
      // Restored exactly as it was, so the edit still matches the text it left.
      if (reapply && input.content !== undefined) resolved.content = input.content;
      const renamed = !findSkillByName([existing], resolved.name);
      const previousName = existing.name;
      if (
        renamed &&
        builtinCatalog(existing.organizationId ? undefined : await hiddenBuiltinSkills(actor)).some(
          (s) => s.name.toLowerCase() === resolved.name.toLowerCase(),
        )
      ) {
        throw new ORPCError("CONFLICT", { message: "A skill with that name already exists." });
      }
      // Mutate only owner-scoped user rows (never builtin/plugin), even if source was tampered.
      let renamedRoutineSpaces: string[] = [];
      try {
        const updated = await prisma.$transaction(async (tx) => {
          const managedId = existing.organizationId
            ? await requireManagedOrganizationId(tx, actor)
            : null;
          if (renamed && !managedId)
            await assertNameFreeWhereAvailable(
              tx,
              "skill",
              actor,
              resolved.name,
              spaceAvailability(existing),
              existing.id,
            );
          const result = await tx.agentSkill.updateMany({
            where: {
              id: existing.id,
              ...personalOrManagedOrganizationItemIn(actor, managedId),
              source: "user",
              // A rename that lost a race must not leave routines pointing at a stale name.
              name: previousName,
              content: existing.content,
            },
            data: {
              name: resolved.name,
              description: resolved.description,
              content: resolved.content,
            },
          });
          if (result.count === 0) {
            throw new ClientError("CONFLICT", "This skill changed. Reload and try again.");
          }
          if (reapply) await markReapplied(tx, existing.id, reapply);
          else
            await recordSkillEdit(tx, {
              skillId: existing.id,
              path: null,
              before: existing.content,
              after: resolved.content,
              userId: actor.userId,
            });
          if (result.count === 1 && renamed) {
            const { allSpaces, spaceIds } = spaceAvailability(existing);
            renamedRoutineSpaces = await runAsSystemInTransaction(
              tx,
              "routines in the spaces a renamed skill is available in",
              () =>
                renameSkillInRoutines(
                  tx,
                  existing.organizationId
                    ? { organizationId: existing.organizationId }
                    : { userId: actor.userId, spaceIds: allSpaces ? null : spaceIds },
                  existing.id,
                  previousName,
                  resolved.name,
                ),
            );
          }
          return result;
        });
        if (updated.count !== 1) throw new IsolationError();
      } catch (error) {
        if (error instanceof IsolationError) throw error;
        if (isUniqueViolation(error)) {
          throw new ClientError("CONFLICT", "A skill with that name already exists.");
        }
        throw error;
      }
      await signalRenamedRoutines(events, renamedRoutineSpaces);
      signalCapabilitiesChange(prisma, events, actor.spaceId, existing.organizationId);
      return view(actor, await visible(actor, existing.id));
    },

    async remove(actor: Actor, skillId: string): Promise<{ ok: true }> {
      if (skillId.startsWith("builtin:")) {
        const builtin = builtinCatalog().find((skill) => skill.id === skillId);
        if (!builtin) throw new IsolationError();
        const key = builtin.name.toLowerCase();
        const hidden = await prisma.$transaction(async (tx) => {
          await lockOwner(tx, actor.userId, "hidden-builtin-skills");
          const user = await tx.user.findUnique({
            where: { id: actor.userId },
            select: { hiddenBuiltinSkills: true },
          });
          if (!user) throw new IsolationError();
          const next = new Set(user.hiddenBuiltinSkills.map((name) => name.toLowerCase()));
          if (next.has(key)) return false;
          await tx.user.update({
            where: { id: actor.userId },
            data: { hiddenBuiltinSkills: [...user.hiddenBuiltinSkills, key] },
          });
          return true;
        });
        if (hidden) signalSpaceCapabilities(events, actor.spaceId);
        return { ok: true };
      }
      const existing = await visible(actor, skillId);
      if (isSkillReadOnly(asSource(existing.source) as SkillSource)) {
        throw new ORPCError("BAD_REQUEST", { message: "Builtin and plugin skills are read-only." });
      }
      const deleted = await prisma.$transaction(async (tx) => {
        const managedId = existing.organizationId
          ? await requireManagedOrganizationId(tx, actor)
          : null;
        return tx.agentSkill.deleteMany({
          where: {
            id: existing.id,
            ...personalOrManagedOrganizationItemIn(actor, managedId),
            source: "user",
          },
        });
      });
      if (deleted.count !== 1) throw new IsolationError();
      signalCapabilitiesChange(prisma, events, actor.spaceId, existing.organizationId);
      return { ok: true };
    },

    async history(actor: Actor, skillId: string): Promise<AgentSkillEdit[]> {
      const { skill, edits } = await skillEdits(actor, skillId);
      const latestByBot = edits.find((edit) => edit.botId)?.id;
      const ids = (key: "botId" | "userId") => [
        ...new Set(edits.flatMap((edit) => edit[key] ?? [])),
      ];
      const select = { id: true, name: true } as const;
      const [bots, users] = await Promise.all([
        // A skill can be available in several Spaces, where the actor's other bots edit it.
        runAsSystem("name the actor's bots that edited a skill", () =>
          prisma.bot.findMany({
            where: {
              id: { in: ids("botId") },
              OR: [{ spaceId: actor.spaceId }, { userId: actor.userId }],
            },
            select,
          }),
        ),
        prisma.user.findMany({ where: { id: { in: ids("userId") } }, select }),
      ]);
      const names = new Map([...bots, ...users].map(({ id, name }) => [id, name]));
      return edits.map((edit) => ({
        id: edit.id,
        path: edit.path,
        byBot: edit.botId !== null,
        editorName: names.get(edit.botId ?? edit.userId ?? ""),
        createdAt: edit.createdAt.toISOString(),
        undone: edit.undone,
        canToggle:
          edit.id === latestByBot &&
          textAt(skill, edit.path) === (edit.undone ? edit.before : edit.after),
        lines: diffSkillLines(edit.before, edit.after),
      }));
    },

    async setEditUndone(
      actor: Actor,
      input: { skillId: string; editId: string; undone: boolean },
    ): Promise<AgentSkill> {
      const { skillId, editId, undone } = input;
      const edit = (await skillEdits(actor, skillId)).edits.find((row) => row.botId);
      if (edit?.id !== editId) throw skillChangedSince();
      // A retry of a request that got through.
      if (edit.undone === undone) return service.get(actor, { skillId });
      const [content, expected] = undone ? [edit.before, edit.after] : [edit.after, edit.before];
      const reapply = { editId, undone, expected };
      return edit.path === null
        ? service.update(actor, { skillId, content: content ?? undefined }, reapply)
        : updateFile(actor, skillId, { path: edit.path, content }, reapply);
    },
  };
  return service;
}
