import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { listAgentSkillRecords, skillReadFromTool } from "@rakazo/adapters";
import { buildSkillMd } from "@rakazo/core";
import { asSystem, createDb, runAsTenant, withLease } from "@rakazo/db";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { createAgentSkillsService } from "./agent-skills.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

describePostgres("instance skills and personal stores", () => {
  it("shares instructions across accounts while keeping bookmarks and writes private", async () => {
    const db = createDb(runtimeUrl!);
    const fixtures = asSystem(db.prisma);
    const id = randomUUID();
    const admin = {
      spaceId: randomUUID(),
      userId: randomUUID(),
      email: `admin-${id}@example.org`,
      isDeploymentOwner: false,
    };
    const reader = {
      ...admin,
      spaceId: randomUUID(),
      userId: randomUUID(),
      email: `reader-${id}@example.org`,
    };
    const router = createRouter({
      prisma: db.prisma,
      env: { adminEmails: [admin.email] },
      dataDir: "/tmp",
      events: { publishSpaceChange: vi.fn() },
    } as unknown as RouterDeps);
    const owner = createRouterClient(router, { context: { actor: admin } }).agentSkills;
    const member = createRouterClient(router, { context: { actor: reader } }).agentSkills;
    const content = buildSkillMd({ name: id, description: "Review a report", body: "Summarize." });
    try {
      await fixtures.user.createMany({
        data: [admin, reader].map((actor) => ({
          id: actor.userId,
          email: actor.email,
          emailVerified: true,
          name: "Example",
        })),
      });
      await fixtures.organization.create({
        data: { id, slug: id, name: "Test", createdAt: new Date() },
      });
      await fixtures.space.createMany({
        data: [admin, reader].map((actor) => ({
          id: actor.spaceId,
          organizationId: id,
          name: "Example",
        })),
      });
      const url = "https://example.org/catalog.json";
      const handler = new RPCHandler(router);
      const { response } = await handler.handle(
        new Request("http://127.0.0.1/rpc/agentSkills/setStore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { url, saved: true } }),
        }),
        { prefix: "/rpc", context: { actor: admin } },
      );
      expect(response?.status).toBe(200);
      const archive = Buffer.from(zipSync({ "SKILL.md": strToU8(content) })).toString("base64");
      await withLease(db.prisma, `skill-preview:${reader.userId}`, { ttlMs: 30000 }, async () => {
        await expect(member.preview({ archive })).rejects.toMatchObject({
          code: "TOO_MANY_REQUESTS",
        });
        expect(await owner.preview({ archive })).toMatchObject([{ content }]);
      });
      expect(await owner.stores()).toEqual([url]);
      expect(await member.stores()).toEqual([]);
      await expect(member.shared()).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(member.publish({ content })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        owner.publish({ content: content + "\n" + "Ab3dE5gH".repeat(5) }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await owner.publish({ content });
      await expect(owner.publish({ content })).rejects.toMatchObject({ code: "CONFLICT" });
      const row = await fixtures.instanceSkill.findUniqueOrThrow({ where: { nameKey: id } });
      const skillId = `instance:${row.id}`;
      expect(await member.get({ skillId })).toMatchObject({ content, readOnly: true });
      await runAsTenant(reader, async () => {
        expect(await listAgentSkillRecords(db.prisma, reader)).toContainEqual(
          expect.objectContaining({ id: skillId, content }),
        );
        expect(await skillReadFromTool(db.prisma, reader, { name: id })).toMatchObject({
          content,
          readOnly: true,
        });
        expect((await db.prisma.instanceSkill.deleteMany({ where: { id: row.id } })).count).toBe(0);
      });
      const personal = await member.create({
        content: buildSkillMd({ name: id, description: "My brief", body: "Mine." }),
      });
      expect((await member.get({ name: id })).id).toBe(personal.id);
      expect(
        (await member.list()).filter((entry) => entry.name === id).map((entry) => entry.id),
      ).toEqual([personal.id]);
      await expect(member.unpublish({ skillId })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await owner.unpublish({ skillId });
      expect((await member.get({ name: id })).id).toBe(personal.id);
      expect(await owner.shared()).not.toContainEqual(expect.objectContaining({ id: skillId }));
    } finally {
      await fixtures.instanceSkill.deleteMany({ where: { nameKey: id } });
      await fixtures.organization.deleteMany({ where: { id } });
      await fixtures.user.deleteMany({ where: { id: { in: [admin.userId, reader.userId] } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });
});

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
