import { randomUUID } from "node:crypto";
import { signalSkillChange, skillManageFromTool } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { buildSkillMd } from "@rakazo/core";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentSkillsService } from "./agent-skills.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

describePostgres("renaming a skill under PostgreSQL row-level security", () => {
  it("updates the owner's routines in both spaces for an all-spaces skill", async () => {
    const db = createDb(runtimeUrl!);
    const fixtures = asSystem(db.prisma);
    const organizationId = randomUUID();
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const email = `${userId}@rakazo.test`;
    try {
      await fixtures.user.createMany({
        data: [
          { id: userId, name: "Owner", email },
          { id: otherUserId, name: "Other user", email: `${otherUserId}@rakazo.test` },
        ],
      });
      await fixtures.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          name: "Skill rename",
          createdAt: new Date(),
        },
      });
      const first = await fixtures.space.create({
        data: { id: randomUUID(), organizationId, name: "First" },
      });
      const second = await fixtures.space.create({
        data: { id: randomUUID(), organizationId, name: "Second" },
      });

      async function routine(spaceId: string, userId: string) {
        const bot = await fixtures.bot.create({
          data: { spaceId, userId, name: "Review bot", color: "gray" },
        });
        return fixtures.routine.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            name: "Review",
            prompt: "Run @Saved review.",
            crons: [],
          },
        });
      }

      const local = await routine(first.id, userId);
      const remote = await routine(second.id, userId);
      const other = await routine(second.id, otherUserId);
      const actor = { spaceId: first.id, userId, email, isDeploymentOwner: false };
      const publishSpaceChange = vi.fn(async (_spaceId: string, _topic: string) => undefined);
      const service = createAgentSkillsService(db.prisma, { publishSpaceChange });
      const routineIds = [local.id, remote.id, other.id];

      await runAsTenant(actor, async () => {
        const visible = await db.prisma.routine.findMany({
          where: { id: { in: routineIds } },
          select: { id: true },
        });
        expect(visible).toEqual([{ id: local.id }]);

        const skill = await service.create(actor, {
          name: "Saved review",
          description: "Review steps",
          body: "Read the notes",
        });
        expect(skill.availability?.allSpaces).toBe(true);
        await service.update(actor, { skillId: skill.id, name: "Weekly review" });
      });

      const routines = await fixtures.routine.findMany({
        where: { id: { in: routineIds } },
        select: { id: true, prompt: true },
      });
      expect(Object.fromEntries(routines.map(({ id, prompt }) => [id, prompt]))).toEqual({
        [local.id]: "Run @Weekly review.",
        [remote.id]: "Run @Weekly review.",
        [other.id]: "Run @Saved review.",
      });
      expect(publishSpaceChange.mock.calls).toEqual(
        expect.arrayContaining([
          [first.id, "routines"],
          [second.id, "routines"],
        ]),
      );
      expect(
        publishSpaceChange.mock.calls.filter(([, topic]) => topic === "routines"),
      ).toHaveLength(2);
    } finally {
      try {
        await fixtures.organization.deleteMany({ where: { id: organizationId } });
        await fixtures.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
      } finally {
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    }
  });
});

describePostgres("skill history under PostgreSQL row-level security", () => {
  const db = createDb(runtimeUrl ?? "postgres://unused");
  const fixtures = asSystem(db.prisma);
  const service = createAgentSkillsService(db.prisma);
  const organizationId = randomUUID();
  const actorFor = (name: string): Actor => ({
    spaceId: randomUUID(),
    userId: randomUUID(),
    email: `${name}-${organizationId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const actor = actorFor("owner");
  const stranger = actorFor("stranger");
  const colleague = actorFor("colleague");
  const people = [
    { ...actor, name: "Person", role: "admin" },
    { ...stranger, name: "Stranger", role: "member" },
    { ...colleague, name: "Colleague", role: "admin" },
  ];
  let botId = "";

  beforeAll(async () => {
    await fixtures.organization.create({
      data: { id: organizationId, slug: organizationId, name: "History", createdAt: new Date() },
    });
    for (const { userId, spaceId, email, name, role } of people) {
      await fixtures.user.create({ data: { id: userId, name, email } });
      await fixtures.space.create({
        data: { id: spaceId, organizationId, name: "Space", isDefault: spaceId === actor.spaceId },
      });
      await fixtures.member.create({
        data: { id: randomUUID(), organizationId, userId, role, createdAt: new Date() },
      });
    }
    const bot = await fixtures.bot.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, name: "Review bot", color: "gray" },
    });
    botId = bot.id;
  });

  afterAll(async () => {
    await fixtures.organization.deleteMany({ where: { id: organizationId } });
    await fixtures.user.deleteMany({ where: { id: { in: people.map(({ userId }) => userId) } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  const document = (name: string, body: string) =>
    buildSkillMd({ name, description: "Review steps", body });

  async function setup(name: string) {
    const { id: skillId } = await service.create(actor, { content: document(name, "One") });
    const bot = async (input: Parameters<typeof skillManageFromTool>[2]) =>
      expect(
        await skillManageFromTool(
          db.prisma,
          { ...actor, botId, botName: "Review bot" },
          { skillId, ...input },
        ),
      ).toMatchObject({ ok: true });
    const content = async () => (await service.get(actor, { skillId })).content;
    const files = async () =>
      (await db.prisma.agentSkill.findUniqueOrThrow({ where: { id: skillId } })).files;
    const history = () => service.history(actor, skillId);
    const undo = async (undone = true) =>
      service.setEditUndone(actor, { skillId, editId: (await history())[0]!.id, undone });
    return { skillId, bot, content, files, history, undo };
  }
  const asActor = (run: () => Promise<void>) => () => runAsTenant(actor, run);

  it(
    "rolls back and redoes the bot's text change, and a retry changes nothing more",
    asActor(async () => {
      const skill = await setup("text");
      const lastEdit = () => service.lastEdit(actor, skill.skillId);
      expect(await lastEdit()).toBeNull();
      await skill.bot({ action: "patch", old_string: "One", new_string: "Two" });
      expect(await lastEdit()).toEqual({ editorName: "Review bot" });
      const [edit] = await skill.history();
      expect(edit).toMatchObject({ editorName: "Review bot", canToggle: true });
      expect(
        await db.prisma.agentSkill.findUniqueOrThrow({
          where: { id: skill.skillId },
          include: { availableIn: true },
        }),
      ).not.toHaveProperty("edits");
      expect(
        edit!.lines.filter((line) => line.kind === "added" || line.kind === "removed"),
      ).toEqual([
        { kind: "removed", text: "One" },
        { kind: "added", text: "Two" },
      ]);
      await skill.undo();
      expect(await lastEdit()).toBeNull();
      expect(await skill.undo()).toMatchObject({ content: document("text", "One") });
      expect(await skill.content()).toBe(document("text", "One"));
      await skill.undo(false);
      expect(await lastEdit()).toEqual({ editorName: "Review bot" });
      expect(await skill.undo(false)).toMatchObject({ content: document("text", "Two") });
      expect(await skill.content()).toBe(document("text", "Two"));
      expect(await skill.history()).toHaveLength(1);
    }),
  );

  it(
    "rolls back a file the bot added, patched or removed",
    asActor(async () => {
      const skill = await setup("files");
      const file = "references/a.md";
      await skill.bot({ action: "write_file", file, file_content: "- a\n- c" });
      expect((await skill.history())[0]!.lines).toEqual([
        { kind: "added", text: "- a" },
        { kind: "added", text: "- c" },
      ]);
      await skill.undo();
      expect(await skill.files()).toEqual({});
      await skill.undo(false);
      await skill.bot({ action: "patch", file, old_string: "a", new_string: "b" });
      await skill.undo();
      expect(await skill.files()).toEqual({ [file]: "- a\n- c" });
      await skill.bot({ action: "remove_file", file });
      expect((await skill.history())[0]).toMatchObject({ path: file, canToggle: true });
      await skill.undo();
      expect(await skill.files()).toEqual({ [file]: "- a\n- c" });
    }),
  );

  it(
    "never overwrites a newer edit by a person, even one made by a release without history",
    asActor(async () => {
      const skill = await setup("newer");
      await skill.bot({ action: "update", body: "Two" });
      const [botEdit] = await skill.history();
      const refused = () =>
        expect(
          service.setEditUndone(actor, {
            skillId: skill.skillId,
            editId: botEdit!.id,
            undone: true,
          }),
        ).rejects.toMatchObject({ kind: "CONFLICT" });

      await service.update(actor, { skillId: skill.skillId, body: "Mine" });
      expect(await skill.history()).toMatchObject([
        { editorName: "Person", canToggle: false },
        { editorName: "Review bot", canToggle: false },
      ]);
      await refused();
      expect(await skill.content()).toBe(document("newer", "Mine"));

      await db.prisma.agentSkill.update({
        where: { id: skill.skillId },
        data: { content: document("newer", "Unrecorded") },
      });
      await refused();
      expect(await skill.content()).toBe(document("newer", "Unrecorded"));
    }),
  );

  it(
    "keeps a person's file edit when the bot's text change is rolled back",
    asActor(async () => {
      const skill = await setup("beside");
      await skill.bot({ action: "update", body: "Two" });
      const [botEdit] = await skill.history();
      await service.update(actor, {
        skillId: skill.skillId,
        file: { path: "references/mine.md", content: "mine" },
      });
      await service.setEditUndone(actor, {
        skillId: skill.skillId,
        editId: botEdit!.id,
        undone: true,
      });
      expect(await skill.content()).toBe(document("beside", "One"));
      expect(await skill.files()).toEqual({ "references/mine.md": "mine" });
    }),
  );

  it(
    "undoes a rename together with the routines that name the skill",
    asActor(async () => {
      const skill = await setup("old name");
      const routine = await db.prisma.routine.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId,
          name: "Review",
          prompt: "Run @old name.",
          crons: [],
        },
      });
      const prompt = async () =>
        (await db.prisma.routine.findUniqueOrThrow({ where: { id: routine.id } })).prompt;
      await skill.bot({ action: "update", newName: "new name" });
      expect(await prompt()).toBe("Run @new name.");
      expect(await skill.undo()).toMatchObject({ name: "old name" });
      expect(await prompt()).toBe("Run @old name.");
    }),
  );

  it(
    "rolls back once when two requests arrive together",
    asActor(async () => {
      const skill = await setup("twice");
      await skill.bot({ action: "update", body: "Two" });
      await Promise.allSettled([skill.undo(), skill.undo()]);
      expect(await skill.content()).toBe(document("twice", "One"));
      expect(await skill.history()).toMatchObject([{ undone: true, canToggle: true }]);
    }),
  );

  it(
    "keeps both entries when a text and a file change arrive together",
    asActor(async () => {
      const skill = await setup("together");
      await Promise.all([
        service.update(actor, { skillId: skill.skillId, body: "Mine" }),
        skill.bot({ action: "write_file", file: "references/a.md", file_content: "a" }),
      ]);
      const paths = (await skill.history()).map((edit) => edit.path);
      expect(new Set(paths)).toEqual(new Set([null, "references/a.md"]));
    }),
  );

  it(
    "keeps the latest 20 edits",
    asActor(async () => {
      const skill = await setup("many");
      for (let n = 0; n < 22; n++) await skill.bot({ action: "update", body: `Body ${n}` });
      const history = await skill.history();
      expect(history).toHaveLength(20);
      expect(history[0]!.lines).toContainEqual({ kind: "added", text: "Body 21" });
    }),
  );

  it(
    "refuses a save that started from an older text, and still takes one that does not say",
    asActor(async () => {
      const skill = await setup("stale");
      const { skillId } = skill;
      const expectedContent = await skill.content();
      await skill.bot({ action: "update", body: "Two" });
      await expect(
        service.update(actor, { skillId, content: document("stale", "Mine"), expectedContent }),
      ).rejects.toMatchObject({ kind: "CONFLICT" });
      expect(await skill.content()).toBe(document("stale", "Two"));
      await service.update(actor, {
        skillId,
        content: document("stale", "Mine"),
        expectedContent: await skill.content(),
      });
      // The answer to the first save was lost, so it is sent again.
      expect(
        await service.update(actor, {
          skillId,
          content: document("stale", "Mine"),
          expectedContent,
        }),
      ).toMatchObject({ content: document("stale", "Mine") });
      expect(await skill.history()).toHaveLength(2);
      await service.update(actor, { skillId, content: document("stale", "Older app") });
      expect(await skill.content()).toBe(document("stale", "Older app"));
    }),
  );

  it("names the owner's bot that edited from another Space, as it is called now or was called then", async () => {
    const other = await fixtures.space.create({
      data: {
        id: randomUUID(),
        organizationId,
        name: "Other",
        memberships: {
          create: {
            id: randomUUID(),
            role: "owner",
            createdAt: new Date(),
            member: {
              connect: { organizationId_userId: { organizationId, userId: actor.userId } },
            },
          },
        },
      },
    });
    const bot = await fixtures.bot.create({
      data: { spaceId: other.id, userId: actor.userId, name: "Other bot", color: "gray" },
    });
    await runAsTenant(actor, async () => {
      const skill = await setup("elsewhere");
      const { skillId } = skill;
      await fixtures.agentSkill.update({ where: { id: skillId }, data: { allSpaces: true } });
      await runAsTenant({ ...actor, spaceId: other.id }, async () => {
        expect(
          await skillManageFromTool(
            db.prisma,
            { spaceId: other.id, userId: actor.userId, botId: bot.id, botName: bot.name },
            { action: "update", skillId, body: "Two" },
          ),
        ).toMatchObject({ ok: true });
      });
      const named = async (editorName: string) => {
        expect(await skill.history()).toMatchObject([{ editorName, canToggle: true }]);
        expect(await service.lastEdit(actor, skillId)).toEqual({ editorName });
      };
      await named("Other bot");
      await fixtures.bot.update({ where: { id: bot.id }, data: { name: "Renamed bot" } });
      await named("Renamed bot");
      await fixtures.bot.delete({ where: { id: bot.id } });
      await named("Other bot");

      const publishSpaceChange = vi.fn(async () => undefined);
      await signalSkillChange(db.prisma, { publishSpaceChange }, skillId);
      expect(publishSpaceChange.mock.calls).toContainEqual([other.id, "capabilities"]);
    });
  });

  it("shows an organization skill's history to its admins only, naming each editor", async () => {
    const edit = {
      path: null,
      before: document("shared", "Before"),
      after: document("shared", "Edited"),
      undone: false,
      createdAt: new Date(0).toISOString(),
    };
    let skillId = "";
    await runAsTenant(actor, async () => {
      const skill = await service.create(actor, {
        content: document("shared", "One"),
        organization: true,
      });
      skillId = skill.id;
    });
    await runAsTenant(colleague, async () => {
      await service.update(colleague, { skillId, body: "Edited" });
    });
    await runAsTenant(actor, async () => {
      expect(await service.history(actor, skillId)).toMatchObject([{ editorName: "Colleague" }]);
      expect(await service.lastEdit(actor, skillId)).toEqual({ editorName: "Colleague" });
      await fixtures.agentSkill.update({
        where: { id: skillId },
        data: {
          edits: [
            { ...edit, id: "bot-edit", botName: "Review bot" },
            { ...edit, id: "unnamed" },
          ],
        },
      });
      expect(await service.history(actor, skillId)).toMatchObject([
        { id: "bot-edit", editorName: "Review bot", canToggle: true },
        { id: "unnamed", editorName: undefined, canToggle: false },
      ]);
      const toggle = (undone: boolean) =>
        service.setEditUndone(actor, { skillId, editId: "bot-edit", undone });
      expect(await toggle(true)).toMatchObject({ content: edit.before });
      expect(await service.lastEdit(actor, skillId)).toEqual({ editorName: undefined });
      expect(await toggle(false)).toMatchObject({ content: edit.after });
    });
    await runAsTenant(stranger, async () => {
      expect(await service.get(stranger, { skillId })).toMatchObject({ readOnly: true });
      const forbidden = { kind: "FORBIDDEN" };
      await expect(service.history(stranger, skillId)).rejects.toMatchObject(forbidden);
      await expect(service.lastEdit(stranger, skillId)).rejects.toMatchObject(forbidden);
      await expect(
        service.setEditUndone(stranger, { skillId, editId: "bot-edit", undone: true }),
      ).rejects.toMatchObject(forbidden);
    });
  });

  it("hides a skill's history from everyone else", async () => {
    let skillId = "";
    let editId = "";
    await runAsTenant(actor, async () => {
      const skill = await setup("private");
      await skill.bot({ action: "update", body: "Two" });
      skillId = skill.skillId;
      editId = (await skill.history())[0]!.id;
    });
    await runAsTenant(stranger, async () => {
      await expect(service.history(stranger, skillId)).rejects.toThrow();
      await expect(
        service.setEditUndone(stranger, { skillId, editId, undone: true }),
      ).rejects.toThrow();
    });
  });
});
