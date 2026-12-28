import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createGroupRepos,
  createRepos,
  createThreadMessage,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listDashboardCards } from "./dashboard.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("dashboard list (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "test",
        address: `dashboard-list-${randomUUID()}`,
      }),
    );
  });

  afterEach(async () => {
    const { spaceId, userId } = identity;
    await system.messagingIdentity.deleteMany({ where: { userId } });
    await system.organization.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: userId } });
  });

  it("lists cards whose messages have a runId and keeps run owner answer rules", async () => {
    const actor: Actor = {
      ...identity,
      email: "fixture@example.test",
      isDeploymentOwner: false,
    };
    const botInput = { description: "", instructions: "", notifyOnFinish: false };

    await runAsTenant(actor, async () => {
      const repos = createRepos(prisma);
      const speaker = await repos.createBot(actor, { ...botInput, name: "Speaker" });
      const peer = await repos.createBot(actor, { ...botInput, name: "Peer" });
      const group = await createGroupRepos(prisma).createGroup(actor, {
        name: "Dash team",
        botIds: [speaker.id, peer.id],
      });
      const groupThreadId = group.threadId!;
      const speakerBot = await prisma.bot.findUniqueOrThrow({
        where: { id: speaker.id },
        select: { id: true, name: true, color: true },
      });

      const ownerRun = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: speaker.id,
          threadId: groupThreadId,
          prompt: "Ask the owner",
          status: "waiting_input",
          trigger: "user",
        },
      });
      const otherRun = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: "other-user",
          botId: speaker.id,
          threadId: groupThreadId,
          prompt: "Ask someone else",
          status: "waiting_input",
          trigger: "routine",
        },
      });
      const busyRun = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: speaker.id,
          threadId: groupThreadId,
          prompt: "Still running",
          status: "running",
          trigger: "user",
        },
      });

      const ownerAsk = await createThreadMessage(prisma, {
        threadId: groupThreadId,
        role: "bot",
        botId: speaker.id,
        runId: ownerRun.id,
        blocks: [{ kind: "ask", text: "Send the draft?", status: "pending" }],
      });
      const otherAsk = await createThreadMessage(prisma, {
        threadId: groupThreadId,
        role: "bot",
        botId: speaker.id,
        runId: otherRun.id,
        blocks: [{ kind: "ask", text: "Approve the peer plan?", status: "pending" }],
      });
      const busyAsk = await createThreadMessage(prisma, {
        threadId: groupThreadId,
        role: "bot",
        botId: speaker.id,
        runId: busyRun.id,
        blocks: [{ kind: "ask", text: "Need a region?", status: "pending" }],
      });
      const choice = await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        blocks: [
          {
            kind: "choice",
            question: "Pick a plan",
            options: [{ id: "a", letter: "A", label: "Basic" }],
          },
        ],
      });

      const pending = await listDashboardCards(prisma, actor, { status: "pending", limit: 50 });
      expect(pending.pendingCount).toBe(4);
      expect(pending.items).toHaveLength(4);
      expect(pending.bots.map((bot) => bot.id).sort()).toEqual([identity.botId, speaker.id].sort());

      const ownerCard = pending.items.find((item) => item.messageId === ownerAsk.id);
      expect(ownerCard).toMatchObject({
        kind: "ask",
        status: "pending",
        botId: speakerBot.id,
        botName: speakerBot.name,
        botAvatarColor: speakerBot.color,
        runId: ownerRun.id,
        runStatus: "waiting_input",
        trigger: "user",
        canAnswer: true,
      });

      const otherCard = pending.items.find((item) => item.messageId === otherAsk.id);
      expect(otherCard).toMatchObject({
        runId: otherRun.id,
        runStatus: "waiting_input",
        trigger: "routine",
        canAnswer: false,
      });

      const busyCard = pending.items.find((item) => item.messageId === busyAsk.id);
      expect(busyCard).toMatchObject({
        runId: busyRun.id,
        runStatus: "running",
        canAnswer: false,
      });

      const choiceCard = pending.items.find((item) => item.messageId === choice.id);
      expect(choiceCard).toMatchObject({
        kind: "choice",
        botId: identity.botId,
        runId: null,
        runStatus: null,
        trigger: null,
        canAnswer: true,
      });

      const resolved = await listDashboardCards(prisma, actor, { status: "resolved", limit: 50 });
      expect(resolved.pendingCount).toBe(4);
      expect(resolved.items).toEqual([]);
    });
  });
});
