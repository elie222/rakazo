import { randomUUID } from "node:crypto";
import { skillManageFromTool } from "@rakazo/adapters";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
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

  it("tracks unlimited skill revisions in content_revisions, rolls back bot edits, and cleans up on delete", async () => {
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
          { id: otherUserId, name: "Other", email: `${otherUserId}@rakazo.test` },
        ],
      });
      await fixtures.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          name: "Skill revisions",
          createdAt: new Date(),
        },
      });
      const space = await fixtures.space.create({
        data: { id: randomUUID(), organizationId, name: "Main" },
      });
      const bot = await fixtures.bot.create({
        data: { spaceId: space.id, userId, name: "Helper bot", color: "blue" },
      });
      const actor = { spaceId: space.id, userId, email, isDeploymentOwner: false };
      const otherActor = {
        spaceId: space.id,
        userId: otherUserId,
        email: `${otherUserId}@rakazo.test`,
        isDeploymentOwner: false,
      };
      const service = createAgentSkillsService(db.prisma);

      await runAsTenant(actor, async () => {
        const skill = await service.create(actor, {
          name: "Release notes",
          description: "Write notes",
          body: "Step 0",
        });

        // More than 20 edits all stay in content_revisions (no 20-entry cap).
        for (let i = 1; i <= 22; i++) {
          await service.update(actor, { skillId: skill.id, body: `Step ${i}` });
        }

        const botEdit = await skillManageFromTool(
          db.prisma,
          { spaceId: space.id, userId, botId: bot.id, botName: bot.name },
          { action: "update", skillId: skill.id, body: "Step 23 by bot" },
        );
        expect(botEdit).toMatchObject({ ok: true });

        const history = await service.history(actor, skill.id);
        expect(history).toHaveLength(23);
        expect(history[0]).toMatchObject({
          editorName: "Helper bot",
          undone: false,
          canToggle: true,
        });
        expect(await service.lastEdit(actor, skill.id)).toEqual({ editorName: "Helper bot" });

        // Roll back the bot's edit and verify lastEdit falls back to the human owner.
        const rolledBack = await service.setEditUndone(actor, {
          skillId: skill.id,
          editId: history[0]!.id,
          undone: true,
        });
        expect(rolledBack.content).toContain("Step 22");
        expect(await service.lastEdit(actor, skill.id)).toEqual({ editorName: "Owner" });

        // Redo brings the bot's edit back.
        const redone = await service.setEditUndone(actor, {
          skillId: skill.id,
          editId: history[0]!.id,
          undone: false,
        });
        expect(redone.content).toContain("Step 23 by bot");

        // Stale expectedContent is rejected with CONFLICT.
        await expect(
          service.update(actor, {
            skillId: skill.id,
            body: "Stale edit",
            expectedContent: "outdated",
          }),
        ).rejects.toThrow(/changed/);

        // Another user in the same space cannot view this personal skill's history.
        await expect(service.history(otherActor, skill.id)).rejects.toThrow();

        // Deleting the skill cleans up its content_revisions rows.
        await service.remove(actor, skill.id);
        expect(
          await fixtures.contentRevision.count({
            where: { targetKind: "skill", targetId: skill.id },
          }),
        ).toBe(0);
      });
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
