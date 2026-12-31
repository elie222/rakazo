import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  cancelRunsInTransaction,
  createDb,
  createGroupRepos,
  createRepos,
  createThreadEvents,
  createThreadMessage,
  expireStuckRun,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  storedMessageBlocks,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dismissDashboardCard, listDashboardCards } from "./dashboard.js";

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
      expect(pending.pendingCount).toBe(2);
      expect(pending.items).toHaveLength(2);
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

      expect(pending.items.find((item) => item.messageId === otherAsk.id)).toBeUndefined();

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
      expect(resolved.pendingCount).toBe(2);
      expect(resolved.items.map((item) => item.messageId)).toEqual([busyAsk.id]);
      expect(resolved.items[0]).toMatchObject({
        runId: busyRun.id,
        runStatus: "running",
        status: "resolved",
        canAnswer: false,
      });
    });
  });

  it("drops timed-out, cancelled, and ended run cards from pending and settles stored ask blocks", async () => {
    const actor: Actor = {
      ...identity,
      email: "fixture@example.test",
      isDeploymentOwner: false,
    };

    await runAsTenant(actor, async () => {
      const expiringRun = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: identity.botId,
          threadId: identity.threadId,
          prompt: "Wait and expire",
          status: "waiting_input",
          trigger: "routine",
        },
      });
      const cancellingRun = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: identity.botId,
          threadId: identity.threadId,
          prompt: "Wait and cancel",
          status: "waiting_input",
          trigger: "user",
        },
      });
      const completedRun = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: identity.botId,
          threadId: identity.threadId,
          prompt: "Already completed",
          status: "completed",
          trigger: "user",
        },
      });
      const runningForToolQ = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: identity.botId,
          threadId: identity.threadId,
          prompt: "Expired tool question",
          status: "running",
          trigger: "user",
        },
      });

      const expiringMsg = await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        runId: expiringRun.id,
        blocks: [{ kind: "ask", text: "Expire me?", status: "pending" }],
      });
      const cancellingMsg = await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        runId: cancellingRun.id,
        blocks: [{ kind: "ask", text: "Cancel me?", status: "pending" }],
      });
      await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        runId: completedRun.id,
        blocks: [{ kind: "ask", text: "Already done?", status: "pending" }],
      });
      await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        runId: runningForToolQ.id,
        blocks: [
          {
            kind: "tool_question",
            question: { source: "mcp", message: "Expired prompt", fields: [] },
            status: "pending",
            expiresAt: new Date(Date.now() - 60_000).toISOString(),
            publicKey: "pk",
          },
        ],
      });

      const before = await listDashboardCards(prisma, actor, { status: "pending", limit: 50 });
      expect(before.pendingCount).toBe(2);
      expect(before.items.map((item) => item.messageId).sort()).toEqual(
        [expiringMsg.id, cancellingMsg.id].sort(),
      );

      await prisma.$transaction((tx) =>
        expireStuckRun(tx, {
          runId: expiringRun.id,
          threadId: identity.threadId,
          status: "waiting_input",
          updatedAt: expiringRun.updatedAt,
          now: new Date(),
        }),
      );
      await prisma.$transaction((tx) =>
        cancelRunsInTransaction(tx, [{ id: cancellingRun.id }], new Date()),
      );

      const after = await listDashboardCards(prisma, actor, { status: "pending", limit: 50 });
      expect(after.pendingCount).toBe(0);
      expect(after.items).toEqual([]);

      const [storedExpiring, storedCancelling] = await Promise.all([
        prisma.message.findUniqueOrThrow({
          where: { id: expiringMsg.id },
          select: { id: true, blocks: true },
        }),
        prisma.message.findUniqueOrThrow({
          where: { id: cancellingMsg.id },
          select: { id: true, blocks: true },
        }),
      ]);
      expect(storedMessageBlocks(storedExpiring)[0]).toMatchObject({
        kind: "ask",
        status: "answered",
        expired: true,
      });
      expect(storedMessageBlocks(storedCancelling)[0]).toMatchObject({
        kind: "ask",
        status: "answered",
        expired: true,
      });
    });
  });

  it("lists a finished run's connection card only to the member who started it", async () => {
    const actor: Actor = {
      ...identity,
      email: "fixture@example.test",
      isDeploymentOwner: false,
    };

    await runAsTenant(actor, async () => {
      const postCard = async (userId: string) => {
        const run = await prisma.run.create({
          data: {
            spaceId: actor.spaceId,
            userId,
            botId: identity.botId,
            threadId: identity.threadId,
            prompt: "Add a server",
            status: "completed",
            trigger: "user",
          },
        });
        return createThreadMessage(prisma, {
          threadId: identity.threadId,
          role: "bot",
          botId: identity.botId,
          runId: run.id,
          blocks: [
            {
              kind: "mcp_approval",
              name: "CRM Server",
              serverId: "srv-1",
              transport: "streamable_http",
              endpoint: "https://example.com/mcp",
              needsOAuth: true,
              status: "pending",
            },
          ],
        });
      };
      const own = await postCard(actor.userId);
      await postCard("other-user");

      const pending = await listDashboardCards(prisma, actor, { status: "pending", limit: 50 });
      expect(pending.pendingCount).toBe(1);
      expect(pending.items.map((item) => item.messageId)).toEqual([own.id]);
    });
  });

  it("dismisses pending ask, app_connect, mcp_approval, and choice cards idempotently", async () => {
    const actor: Actor = {
      ...identity,
      email: "fixture@example.test",
      isDeploymentOwner: false,
    };
    const events = createThreadEvents(prisma);

    await runAsTenant(actor, async () => {
      const waitingRun = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: identity.botId,
          threadId: identity.threadId,
          prompt: "Wait for dismiss",
          status: "waiting_input",
          trigger: "user",
        },
      });
      const otherUserRun = await prisma.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: "other-user",
          botId: identity.botId,
          threadId: identity.threadId,
          prompt: "Other member run",
          status: "waiting_input",
          trigger: "user",
        },
      });

      const askMsg = await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        runId: waitingRun.id,
        blocks: [
          {
            kind: "ask",
            approvalEffectId: "eff-dismiss-1",
            text: "Allow shell?",
            status: "pending",
            actions: [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ],
          },
        ],
      });
      const otherAskMsg = await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        runId: otherUserRun.id,
        blocks: [{ kind: "ask", text: "Other user ask?", status: "pending" }],
      });
      const appConnectMsg = await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        blocks: [
          {
            kind: "app_connect",
            provider: "google",
            name: "Google Drive",
            description: "Read files",
            logo: null,
            status: "pending",
          },
        ],
      });
      const mcpMsg = await createThreadMessage(prisma, {
        threadId: identity.threadId,
        role: "bot",
        botId: identity.botId,
        blocks: [
          {
            kind: "mcp_approval",
            name: "Deleted Server",
            serverId: "srv-deleted",
            transport: "streamable_http",
            endpoint: "https://example.com/mcp",
            needsOAuth: false,
            status: "pending",
          },
        ],
      });

      const before = await listDashboardCards(prisma, actor, { status: "pending", limit: 50 });
      expect(before.pendingCount).toBe(3);

      await expect(
        dismissDashboardCard({ prisma, events }, actor, {
          messageId: otherAskMsg.id,
          blockIndex: 0,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(
        await dismissDashboardCard({ prisma, events }, actor, {
          messageId: askMsg.id,
          blockIndex: 0,
        }),
      ).toEqual({ ok: true, status: "dismissed" });
      expect(
        await dismissDashboardCard({ prisma, events }, actor, {
          messageId: askMsg.id,
          blockIndex: 0,
        }),
      ).toEqual({ ok: true, status: "already_resolved" });

      expect(
        await dismissDashboardCard({ prisma, events }, actor, {
          messageId: appConnectMsg.id,
          blockIndex: 0,
        }),
      ).toEqual({ ok: true, status: "dismissed" });

      expect(
        await dismissDashboardCard({ prisma, events }, actor, {
          messageId: mcpMsg.id,
          blockIndex: 0,
        }),
      ).toEqual({ ok: true, status: "dismissed" });

      const after = await listDashboardCards(prisma, actor, { status: "pending", limit: 50 });
      expect(after.pendingCount).toBe(0);
      expect(after.items).toEqual([]);

      const [updatedRun, updatedAsk, updatedApp, updatedMcp] = await Promise.all([
        prisma.run.findUniqueOrThrow({
          where: { id: waitingRun.id },
          select: { status: true },
        }),
        prisma.message.findUniqueOrThrow({
          where: { id: askMsg.id },
          select: { id: true, blocks: true },
        }),
        prisma.message.findUniqueOrThrow({
          where: { id: appConnectMsg.id },
          select: { id: true, blocks: true },
        }),
        prisma.message.findUniqueOrThrow({
          where: { id: mcpMsg.id },
          select: { id: true, blocks: true },
        }),
      ]);
      expect(updatedRun.status).toBe("cancelled");
      expect(storedMessageBlocks(updatedAsk)[0]).toMatchObject({
        kind: "ask",
        status: "answered",
        dismissed: true,
        answer: "deny",
      });
      expect(storedMessageBlocks(updatedApp)[0]).toMatchObject({
        kind: "app_connect",
        status: "dismissed",
      });
      expect(storedMessageBlocks(updatedMcp)[0]).toMatchObject({
        kind: "mcp_approval",
        status: "dismissed",
      });
    });
  });

  it("tells open chats a dismissed ask cancelled its run, except for a helper's own thread", async () => {
    const actor: Actor = {
      ...identity,
      email: "fixture@example.test",
      isDeploymentOwner: false,
    };
    const events = createThreadEvents(prisma);

    await runAsTenant(actor, async () => {
      const helperThread = await prisma.thread.create({
        data: { spaceId: actor.spaceId, userId: actor.userId, helperBotId: identity.botId },
      });
      const dismissAsk = async (threadId: string, trigger: string) => {
        const run = await prisma.run.create({
          data: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId: identity.botId,
            threadId,
            prompt: "Wait for dismiss",
            status: "waiting_input",
            trigger,
          },
        });
        const card = await createThreadMessage(prisma, {
          threadId: identity.threadId,
          role: "bot",
          botId: identity.botId,
          runId: run.id,
          blocks: [{ kind: "ask", text: "Send the draft?", status: "pending" }],
        });
        await dismissDashboardCard({ prisma, events }, actor, {
          messageId: card.id,
          blockIndex: 0,
        });
        return run.id;
      };
      const chatRunId = await dismissAsk(identity.threadId, "user");
      const helperRunId = await dismissAsk(helperThread.id, "helper");

      const appended = await prisma.event.findMany({
        where: { runId: { in: [chatRunId, helperRunId] } },
        orderBy: { seq: "asc" },
        select: { type: true, threadId: true, runId: true },
      });
      expect(appended).toEqual([
        { type: "thread.message.updated", threadId: identity.threadId, runId: chatRunId },
        { type: "run.cancelled", threadId: identity.threadId, runId: chatRunId },
        { type: "thread.message.updated", threadId: identity.threadId, runId: helperRunId },
      ]);
    });
  });
});
