import type { JobPublisher } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import {
  createDb,
  createRepos,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  sendUserMessage,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { reconcileStrategicInitiatives } from "./strategic-initiative.js";

const enabled =
  process.env.VERIFY_DATABASE === "1" &&
  Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("persistent strategic initiative Stop (PostgreSQL)", () => {
  it("suppresses check-ins until intentional new user work is admitted", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "sendblue",
        address: `strategic-stop-${crypto.randomUUID()}`,
      }),
    );
    const actor: Actor = {
      ...identity,
      email: "fixture@example.test",
      isDeploymentOwner: false,
    };

    try {
      await runAsTenant(actor, async () => {
        const bot = await createRepos(prisma).createBot(actor, {
          name: "Sample Helper",
          description: "",
          instructions: "",
          notifyOnFinish: true,
        });

        await prisma.bot.update({
          where: { id: bot.id },
          data: {
            dailyCheckIns: true,
            conversationMode: "shared",
          },
        });

        const thread = await prisma.thread.findUniqueOrThrow({
          where: { botId: bot.id },
        });

        const now = new Date();
        const stoppedAt = new Date(now.getTime() - 1000);

        await prisma.scratchpadItem.create({
          data: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId: bot.id,
            title: "Unfinished sample work",
            notes: "Review sample documents",
            status: "open",
            updatedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
          },
        });

        const enqueue = vi.fn().mockResolvedValue(undefined);
        const jobs = { enqueue } as unknown as JobPublisher;

        const sweep = (at: Date) =>
          reconcileStrategicInitiatives({
            prisma,
            jobs,
            now: at,
            pageSize: 10,
            billingEnabled: false,
          });

        const initiatives = () =>
          prisma.run.findMany({
            where: {
              botId: bot.id,
              clientNonce: { startsWith: "strategic-initiative:" },
            },
          });

        const marker = async () =>
          (
            await prisma.thread.findUniqueOrThrow({
              where: { id: thread.id },
              select: { strategicInitiativeStoppedAt: true },
            })
          ).strategicInitiativeStoppedAt;

        const stop = () =>
          prisma.thread.update({
            where: { id: thread.id },
            data: { strategicInitiativeStoppedAt: stoppedAt },
          });

        // The API Stop transaction is tested separately. Start with its
        // persisted state and exercise the real database-backed scheduler.
        await stop();

        expect(await sweep(now)).toBe(0);
        expect(await initiatives()).toHaveLength(0);

        const later = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        expect(await sweep(later)).toBe(0);
        expect(await initiatives()).toHaveLength(0);
        expect(enqueue).not.toHaveBeenCalled();

        const send = (
          clientNonce: string,
          trigger: "user" | "messaging" | "webhook",
          createRun = true,
        ) =>
          sendUserMessage(prisma, {
            spaceId: actor.spaceId,
            userId: actor.userId,
            authorUserId: actor.userId,
            botId: bot.id,
            threadId: thread.id,
            blocks: [{ kind: "text", text: "Sample message" }],
            prompt: "Sample message",
            clientNonce,
            trigger,
            createRun,
          });

        // Delayed attachments may enter history without restarting work.
        await send("delayed-attachment", "messaging", false);
        expect(await marker()).toEqual(stoppedAt);
        expect(await sweep(later)).toBe(0);

        // A genuine new request lifts the Stop marker.
        const fresh = await send("fresh-request", "user");
        expect(fresh.runId).toBeTruthy();
        expect(await marker()).toBeNull();

        await prisma.run.update({
          where: { id: fresh.runId! },
          data: { status: "completed", completedAt: now },
        });

        // A duplicate delivery must not undo a subsequent Stop.
        await stop();
        const replay = await send("fresh-request", "user");
        expect(replay.runId).toBe(fresh.runId);
        expect(await marker()).toEqual(stoppedAt);
        expect(await sweep(later)).toBe(0);

        // Automated webhook work does not lift the marker.
        const webhook = await send("automated-webhook", "webhook");
        expect(await marker()).toEqual(stoppedAt);

        if (webhook.runId) {
          await prisma.run.update({
            where: { id: webhook.runId },
            data: { status: "completed", completedAt: now },
          });
        }

        // Automated messaging deliveries have no authenticated human author.
        const automated = await sendUserMessage(prisma, {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: bot.id,
          threadId: thread.id,
          blocks: [{ kind: "text", text: "Automated channel delivery" }],
          prompt: "Automated channel delivery",
          clientNonce: "automated-messaging",
          trigger: "messaging",
        });

        expect(await marker()).toEqual(stoppedAt);

        if (automated.runId) {
          await prisma.run.update({
            where: { id: automated.runId },
            data: { status: "completed", completedAt: now },
          });
        }

        expect(await sweep(later)).toBe(0);
        expect(await initiatives()).toHaveLength(0);

        // A fresh messaging request restores normal eligibility.
        const resumed = await send("fresh-messaging", "messaging");
        expect(resumed.runId).toBeTruthy();
        expect(await marker()).toBeNull();

        await prisma.run.update({
          where: { id: resumed.runId! },
          data: { status: "completed", completedAt: now },
        });

        expect(await sweep(later)).toBe(1);
        expect(await initiatives()).toHaveLength(1);
        expect(enqueue).toHaveBeenCalledTimes(1);
      });
    } finally {
      await runAsSystem("test fixture cleanup", async () => {
        await prisma.organization.delete({
          where: { id: identity.spaceId },
        });
        await prisma.user.delete({
          where: { id: identity.userId },
        });
      });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
