import type { Actor } from "@rakazo/contracts";
import {
  createDb,
  createRepos,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { listSpaceRuns } from "./runs.js";
import { resolveThreadTarget } from "./thread-target.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("run activity (PostgreSQL)", () => {
  it("applies the chat filter before the recent limit", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "fixture",
        address: `run-activity-${crypto.randomUUID()}`,
      }),
    );
    const actor: Actor = { ...identity, email: "fixture@example.test", isDeploymentOwner: false };
    try {
      await runAsTenant(actor, async () => {
        const repos = createRepos(prisma);
        const saveRun = async (sequence: number) => {
          const bot = await repos.createBot(actor, {
            name: `Sample bot ${sequence}`,
            description: "",
            instructions: "",
            notifyOnFinish: false,
          });
          const { threadId } = await resolveThreadTarget(prisma, actor, { botId: bot.id });
          const scope = { spaceId: actor.spaceId, userId: actor.userId, botId: bot.id, threadId };
          const task = await prisma.task.create({
            data: { ...scope, prompt: "Inspect the sample", status: "completed" },
          });
          const run = await prisma.run.create({
            data: {
              ...scope,
              taskId: task.id,
              status: "completed",
              trigger: "user",
              completedAt: new Date(Date.UTC(2026, 0, 1, 0, sequence)),
            },
          });
          return { runId: run.id, botId: bot.id };
        };
        const eligible = await saveRun(0);
        for (let sequence = 1; sequence <= 20; sequence += 1) await saveRun(sequence);
        const recent = await listSpaceRuns(prisma, actor, "recent", undefined, {
          bots: [eligible.botId],
          groups: [],
        });
        expect(recent.map((run) => run.runId)).toEqual([eligible.runId]);

        // A bot that switched to private chats hides its former shared chat's runs.
        await prisma.bot.update({
          where: { id: eligible.botId },
          data: { conversationMode: "private" },
        });
        const afterSwitch = await listSpaceRuns(prisma, actor, "recent", undefined, {
          bots: [eligible.botId],
          groups: [],
        });
        expect(afterSwitch).toEqual([]);
      });
    } finally {
      await runAsSystem("clean test fixture", async () => {
        await prisma.space.delete({ where: { id: actor.spaceId } });
        await prisma.user.delete({ where: { id: actor.userId } });
      });
      await pool.end();
    }
  });
});
