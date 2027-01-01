import { randomUUID } from "node:crypto";
import { createDb, createThreadEvents, runAsSystem } from "@rakazo/db";
import { afterAll, describe, expect, it } from "vitest";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { taskTools } from "./run-tools-tasks.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

postgres("skill tools of a bot limited to some skills (PostgreSQL)", () => {
  const { prisma, pool } = createDb(process.env.DATABASE_URL ?? "");
  const id = `limited-bot-${randomUUID()}`;
  const spaceId = `${id}-space`;
  const userId = `${id}-user`;
  const memberId = `${id}-member`;

  afterAll(async () => {
    await runAsSystem("test fixture", async () => {
      await prisma.organization.deleteMany({ where: { id } });
      await prisma.user.deleteMany({ where: { id: { in: [userId, memberId] } } });
    });
    await pool.end();
  });

  it("lets it finish the skill it creates and keeps the person's later choices", async () => {
    await runAsSystem("limited bot skill test", async () => {
      await prisma.user.createMany({
        data: [userId, memberId].map((id) => ({ id, name: "Person", email: `${id}@rakazo.test` })),
      });
      await prisma.organization.create({
        data: { id, name: "Skill tests", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId: id, name: "Skill tests" } });
      const bot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Limited",
          color: "ink",
          allSkills: false,
          allowedSkillIds: ["skill-a"],
          spaceRole: "user",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: true },
      });
      const ctx = {
        deps: { prisma, events: createThreadEvents(prisma, new InMemoryRealtimeFanout()) },
        run: { spaceId, userId },
        bot,
        thread: bot.thread,
      } as unknown as RunContext;
      const manage = (args: Record<string, unknown>) =>
        taskTools.skill_manage!(ctx, {
          args,
          finish: async (result: unknown) => result,
        } as unknown as ToolCall) as Promise<{ id: string }>;
      await prisma.bot.update({
        where: { id: bot.id },
        data: { allowedSkillIds: { push: "skill-b" } },
      });

      const created = await manage({
        action: "create",
        name: "Triage",
        description: "Sort issues",
      });
      const file = { file: "references/labels.md", file_content: "bug" };
      expect(await manage({ action: "write_file", name: "Triage", ...file })).toMatchObject({
        ok: true,
      });

      const allowed = ["skill-a", "skill-b", created.id];
      const saved = () => prisma.bot.findUniqueOrThrow({ where: { id: bot.id } });
      expect(await saved()).toMatchObject({ allowedSkillIds: allowed });

      // A member who may only use the bot gets the skill, but does not change the bot.
      ctx.run.userId = memberId;
      const asked = { action: "create", name: "Summary", description: "Sum up issues" };
      expect(await manage(asked)).toMatchObject({ ok: true });
      expect(await saved()).toMatchObject({ allowedSkillIds: allowed });
    });
  });
});
