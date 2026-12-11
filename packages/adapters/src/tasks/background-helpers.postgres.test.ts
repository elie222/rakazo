import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MessageBlock } from "@rakazo/contracts";
import { MCP_APP_MIME_TYPE } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  TASK_REPLY_STEERING_ORIGIN,
  taskReplyCopyNonce,
} from "@rakazo/core";
import {
  asSystem,
  claimSteering,
  createDb,
  createPendingSteeringRun,
  createThreadMessage,
  expireStuckRun,
  finalizeRun,
  provisionMessagingIdentity,
  runAsSystem,
  storedMessageBlocks,
} from "@rakazo/db";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createArtifactStore } from "../storage/artifact-store-factory.js";
import { storeMcpAppHtml } from "../storage/thread-artifacts.js";
import { returnHelperOutcome } from "./background-helpers.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("a helper's widgets and cards in its parent chat (PostgreSQL)", () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-helper-widgets-"));
  const db = createDb(databaseUrl!);
  const system = asSystem(db.prisma);
  const artifacts = createArtifactStore(dataDir, db.prisma, {});
  afterAll(async () => {
    await db.pool.end();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const provision = (name: string) =>
    runAsSystem("helper widgets fixture", () =>
      provisionMessagingIdentity(db.prisma, {
        provider: "email",
        address: `${name}-${randomUUID()}@example.test`,
      }),
    );
  type Identity = Awaited<ReturnType<typeof provision>>;

  /** A helper the bot started from `parentThreadId`, its card there and its own thread. */
  async function helper(me: Identity, parentThreadId: string) {
    return runAsSystem("helper widgets fixture", async () => {
      const card = await createThreadMessage(db.prisma, {
        threadId: parentThreadId,
        botId: me.botId,
        role: "bot",
        blocks: [
          { kind: "subagent", agentId: randomUUID(), name: "scout", task: "t", status: "running" },
        ],
      });
      const thread = await system.thread.create({
        data: { spaceId: me.spaceId, userId: me.userId, helperBotId: me.botId },
      });
      const task = await system.task.create({
        data: {
          spaceId: me.spaceId,
          botId: me.botId,
          userId: me.userId,
          threadId: thread.id,
          prompt: "t",
          status: "running",
        },
      });
      const run = await system.run.create({
        data: {
          spaceId: me.spaceId,
          botId: me.botId,
          userId: me.userId,
          threadId: thread.id,
          taskId: task.id,
          status: "running",
          trigger: BACKGROUND_HELPER_TRIGGER,
          sourceMessageId: card.id,
        },
      });
      return { run, threadId: thread.id };
    });
  }

  const post = (me: Identity, h: Awaited<ReturnType<typeof helper>>, blocks: MessageBlock[]) =>
    runAsSystem("helper widgets fixture", () =>
      createThreadMessage(db.prisma, {
        threadId: h.threadId,
        botId: me.botId,
        role: "bot",
        runId: h.run.id,
        blocks,
      }),
    );

  /** Ends the helper and returns what its parent chat was shown. */
  async function finish(
    h: Awaited<ReturnType<typeof helper>>,
    status: "completed" | "stopped" = "completed",
  ) {
    return runAsSystem("helper widgets fixture", async () => {
      await system.run.update({
        where: { id: h.run.id },
        data: { status: status === "stopped" ? "cancelled" : "completed" },
      });
      await returnHelperOutcome(
        { prisma: db.prisma, events: { notify: vi.fn(async () => undefined) } } as never,
        { ...h.run, sourceMessageId: h.run.sourceMessageId },
        { status, text: "done" },
      );
      const wake = await system.run.findFirst({ where: { delegatedFromRunId: h.run.id } });
      if (!wake) return null;
      const messages = await system.message.findMany({
        where: { runId: wake.id },
        orderBy: { seq: "asc" },
        select: { id: true, blocks: true },
      });
      return messages.flatMap((message) => storedMessageBlocks(message));
    });
  }

  const widget = (me: Identity, runId: string, html: string, groupId?: string) =>
    runAsSystem("helper widgets fixture", () =>
      storeMcpAppHtml(
        { prisma: db.prisma, artifacts },
        {
          spaceId: me.spaceId,
          userId: me.userId,
          botId: me.botId,
          groupId,
          runId,
          server: "CRM",
          html,
          operationId: randomUUID(),
        },
      ),
    );
  const app = (artifactId: string): MessageBlock => ({
    kind: "app",
    artifactId,
    server: "CRM",
    tool: "account",
    toolArguments: {},
    toolResult: {},
  });
  const page = (
    me: Identity,
    data: { groupId?: string; botId?: string; memberUserId?: string } = {},
  ) =>
    system.page.create({
      data: {
        spaceId: me.spaceId,
        userId: me.userId,
        botId: data.botId ?? me.botId,
        groupId: data.groupId,
        memberUserId: data.memberUserId,
        title: "Plan",
      },
    });
  const products: MessageBlock = {
    kind: "products",
    items: [{ title: "Kettle", images: ["https://images.example.test/kettle.png"] }],
  };
  const chart: MessageBlock = { kind: "chart", name: "Results", spec: {}, data: [] };

  it("shows the parent chat its widgets, cards and latest page, never its private text", async () => {
    const me = await provision("helper-widgets");
    const first = await helper(me, me.threadId);
    const html = "<html>Account</html>";
    const artifactId = await widget(me, first.run.id, html);
    const plan = await page(me);
    const v1: MessageBlock = { kind: "page", pageId: plan.id, version: 1, title: "Plan" };
    const v2: MessageBlock = { kind: "page", pageId: plan.id, version: 2, title: "Plan" };
    await post(me, first, [{ kind: "text", text: "private notes" }, app(artifactId)]);
    await post(me, first, [
      v1,
      products,
      { kind: "steps", steps: [{ label: "Searched", count: 1 }] },
    ]);
    await post(me, first, [chart, v2]);

    expect(await finish(first)).toEqual([app(artifactId), products, chart, v2]);

    // Identical widget HTML is stored once, so a later helper shows the earlier run's artifact.
    const second = await helper(me, me.threadId);
    expect(await widget(me, second.run.id, html)).toBe(artifactId);
    await post(me, second, [app(artifactId)]);
    expect(await finish(second)).toEqual([app(artifactId)]);
  });

  it("shows a page's newest version even when an older card came after it", async () => {
    const me = await provision("helper-widgets-versions");
    const h = await helper(me, me.threadId);
    const plan = await page(me);
    const v1: MessageBlock = { kind: "page", pageId: plan.id, version: 1, title: "Plan" };
    const v2: MessageBlock = { kind: "page", pageId: plan.id, version: 2, title: "Plan" };
    await post(me, h, [v2]);
    await post(me, h, [v1]);

    expect(await finish(h)).toEqual([v2]);
  });

  it("shows a group chat the widget a helper filed under that group", async () => {
    const me = await provision("helper-widgets-group");
    const thread = await runAsSystem("helper widgets fixture", async () => {
      const group = await system.chatGroup.create({
        data: { spaceId: me.spaceId, userId: me.userId, name: "Team" },
      });
      await system.chatGroupMember.create({ data: { groupId: group.id, botId: me.botId } });
      return system.thread.create({
        data: { spaceId: me.spaceId, userId: me.userId, groupId: group.id },
      });
    });
    const h = await helper(me, thread.id);
    const artifactId = await widget(me, h.run.id, "<html>Group</html>", thread.groupId!);
    await post(me, h, [app(artifactId)]);

    expect(await finish(h)).toEqual([app(artifactId)]);
    await expect(
      system.artifact.findFirst({
        where: { id: artifactId, spaceId: me.spaceId, groupId: thread.groupId },
      }),
    ).resolves.not.toBeNull();
  });

  it("forwards no widget or page this bot did not make for this chat", async () => {
    const me = await provision("helper-widgets-reject");
    const stranger = await provision("helper-widgets-stranger");
    const h = await helper(me, me.threadId);
    const other = await system.bot.create({
      data: { userId: me.userId, spaceId: me.spaceId, color: "ink", name: "Other" },
    });
    const group = await system.chatGroup.create({
      data: { spaceId: me.spaceId, userId: me.userId, name: "Elsewhere" },
    });
    const file = (owner: Identity, data: { groupId?: string; botId?: string; mimeType?: string }) =>
      system.artifact.create({
        data: {
          spaceId: owner.spaceId,
          userId: owner.userId,
          botId: data.botId ?? owner.botId,
          groupId: data.groupId,
          name: "app.html",
          mimeType: data.mimeType ?? MCP_APP_MIME_TYPE,
          size: 1,
          hash: randomUUID(),
          storageKey: randomUUID(),
        },
      });
    const wrong = await Promise.all([
      file(me, { groupId: group.id }),
      file(stranger, {}),
      file(me, { botId: other.id }),
      file(me, { mimeType: "image/png" }),
    ]);
    const foreignPage = await page(stranger);
    await post(me, h, [
      ...wrong.map(({ id }) => app(id)),
      { kind: "page", pageId: foreignPage.id, version: 1, title: "Plan" },
      products,
    ]);

    expect(await finish(h)).toEqual([products]);
  });

  it("keeps a page made in a member's private chat out of the shared chat", async () => {
    const me = await provision("helper-widgets-private-page");
    const h = await helper(me, me.threadId);
    const privatePage = await page(me, { memberUserId: me.userId });
    await post(me, h, [
      { kind: "page", pageId: privatePage.id, version: 1, title: "Plan" },
      products,
    ]);

    expect(await finish(h)).toEqual([products]);
  });

  it("shows a page made in a member's private chat in that private chat", async () => {
    const me = await provision("helper-widgets-own-private-page");
    const privateChat = await system.thread.create({
      data: {
        spaceId: me.spaceId,
        userId: me.userId,
        memberBotId: me.botId,
        memberUserId: me.userId,
      },
    });
    const h = await helper(me, privateChat.id);
    const privatePage = await page(me, { memberUserId: me.userId });
    const card: MessageBlock = { kind: "page", pageId: privatePage.id, version: 1, title: "Plan" };
    await post(me, h, [card]);

    expect(await finish(h)).toEqual([card]);
  });

  it("forwards a member's widget only into its private parent chat", async () => {
    const me = await provision("helper-private-widget");
    const chat = await system.thread.create({
      data: {
        spaceId: me.spaceId,
        userId: me.userId,
        memberBotId: me.botId,
        memberUserId: me.userId,
      },
    });
    const privateHelper = await helper(me, chat.id);
    const block = app(await widget(me, privateHelper.run.id, "<html>Personal</html>"));
    await post(me, privateHelper, [block]);
    expect(await finish(privateHelper)).toEqual([block]);
    const shared = await helper(me, me.threadId);
    await post(me, shared, [block]);
    expect(await finish(shared)).toEqual([]);
  });

  it("shows nothing for a helper that was stopped", async () => {
    const me = await provision("helper-widgets-stopped");
    const h = await helper(me, me.threadId);
    await post(me, h, [app(await widget(me, h.run.id, "<html>Stopped</html>")), products]);

    expect(await finish(h, "stopped")).toBeNull();
  });

  it("records completedAt and filesMessageId on settled helper cards", async () => {
    const me = await provision("helper-card-fields");
    const h = await helper(me, me.threadId);
    await post(me, h, [products]);
    await finish(h);

    const card = await system.message.findUniqueOrThrow({ where: { id: h.run.sourceMessageId! } });
    const block = storedMessageBlocks(card).find((b) => b.kind === "subagent");
    expect(block?.kind === "subagent" && block.completedAt).toBeTruthy();
    expect(block?.kind === "subagent" && block.filesMessageId).toBeTruthy();
  });

  it("forwards late unconsumed task replies as detached task_reply steering preserving model pins and isolating from private steering", async () => {
    const me = await provision("helper-late-reply");
    const h = await helper(me, me.threadId);
    const parentReply = await createThreadMessage(system, {
      threadId: me.threadId,
      role: "user",
      authorUserId: me.userId,
      replyToMessageId: h.run.sourceMessageId!,
      blocks: [{ kind: "text", text: "Also check Tuesday" }],
    });
    const copy = await createThreadMessage(system, {
      threadId: h.threadId,
      role: "user",
      authorUserId: me.userId,
      botId: me.botId,
      clientNonce: taskReplyCopyNonce(parentReply.id),
      blocks: [{ kind: "text", text: "Also check Tuesday" }],
    });
    await system.steeringMessage.create({
      data: {
        messageId: copy.id,
        botId: me.botId,
        userId: me.userId,
        runId: h.run.id,
        originTrigger: TASK_REPLY_STEERING_ORIGIN,
        modelProvider: "openai",
        modelId: "gpt-4o",
        thinkingLevel: "medium",
      },
    });
    // Also queue an unrelated private message in the parent chat.
    const ordinary = await createThreadMessage(system, {
      threadId: me.threadId,
      role: "user",
      authorUserId: me.userId,
      blocks: [{ kind: "text", text: "Unrelated chat note" }],
    });
    await system.steeringMessage.create({
      data: {
        messageId: ordinary.id,
        botId: me.botId,
        userId: me.userId,
        runId: null,
        originTrigger: null,
      },
    });

    await finish(h);

    // Late task reply is detached (runId: null) — never attached to the helper-result wake.
    const forwarded = await system.steeringMessage.findFirst({
      where: { messageId: parentReply.id },
    });
    expect(forwarded).toMatchObject({
      runId: null,
      originTrigger: TASK_REPLY_STEERING_ORIGIN,
      modelProvider: "openai",
      modelId: "gpt-4o",
      thinkingLevel: "medium",
    });

    // Complete the wake run, then verify createPendingSteeringRun schedules ordinary and task_reply separately.
    await system.run.updateMany({
      where: { delegatedFromRunId: h.run.id },
      data: { status: "completed", completedAt: new Date() },
    });
    const firstContId = await system.$transaction((tx) =>
      createPendingSteeringRun(tx, { spaceId: me.spaceId, threadId: me.threadId, botId: me.botId }),
    );
    expect(firstContId).toBeTruthy();
    const firstCont = await system.run.findUniqueOrThrow({ where: { id: firstContId! } });
    const firstBatch = await system.steeringMessage.findMany({ where: { runId: firstCont.id } });
    // Never mixes the task reply and ordinary private message in one batch.
    expect(firstBatch).toHaveLength(1);
    if (firstBatch[0]?.messageId === parentReply.id) {
      expect(firstCont).toMatchObject({
        trigger: "follow_up",
        modelProvider: "openai",
        modelId: "gpt-4o",
        modelPinned: true,
      });
    } else {
      await system.run.update({
        where: { id: firstCont.id },
        data: { status: "completed", completedAt: new Date() },
      });
      const secondContId = await system.$transaction((tx) =>
        createPendingSteeringRun(tx, {
          spaceId: me.spaceId,
          threadId: me.threadId,
          botId: me.botId,
        }),
      );
      const secondCont = await system.run.findUniqueOrThrow({ where: { id: secondContId! } });
      expect(secondCont).toMatchObject({
        trigger: "follow_up",
        modelProvider: "openai",
        modelId: "gpt-4o",
        modelPinned: true,
      });
    }
  });

  it("recovers claimed-but-unanswered replies on failed helpers and detached replies on expired helpers", async () => {
    const me = await provision("helper-failed-expired-reply");
    // A failed helper saved its truncated stream after it claimed the reply.
    const failedHelper = await helper(me, me.threadId);
    const failedParent = await createThreadMessage(system, {
      threadId: me.threadId,
      role: "user",
      authorUserId: me.userId,
      replyToMessageId: failedHelper.run.sourceMessageId!,
      blocks: [{ kind: "text", text: "Retry with budget" }],
    });
    const failedCopy = await createThreadMessage(system, {
      threadId: failedHelper.threadId,
      role: "user",
      authorUserId: me.userId,
      botId: me.botId,
      clientNonce: taskReplyCopyNonce(failedParent.id),
      blocks: [{ kind: "text", text: "Retry with budget" }],
    });
    await system.steeringMessage.create({
      data: {
        messageId: failedCopy.id,
        botId: me.botId,
        userId: me.userId,
        runId: failedHelper.run.id,
        originTrigger: TASK_REPLY_STEERING_ORIGIN,
      },
    });
    await system.run.update({
      where: { id: failedHelper.run.id },
      data: { leaseFence: 1, leaseOwner: "worker" },
    });
    const claim = await claimSteering(system, {
      threadId: failedHelper.threadId,
      botId: me.botId,
      runId: failedHelper.run.id,
      leaseFence: 1,
      leaseOwner: "worker",
      seenIds: [],
    });
    expect(claim.map((row) => row.messageId)).toEqual([failedCopy.id]);
    const attempt = await system.attempt.create({
      data: { runId: failedHelper.run.id, fence: 1, status: "running" },
    });
    await finalizeRun(system, {
      spaceId: me.spaceId,
      botId: me.botId,
      threadId: failedHelper.threadId,
      runId: failedHelper.run.id,
      taskId: failedHelper.run.taskId,
      attemptId: attempt.id,
      leaseOwner: "worker",
      leaseFence: 1,
      outcome: "failed",
      error: "boom",
      partialReply: [{ kind: "text", text: "I was checking the" }],
    });
    await returnHelperOutcome(
      { prisma: system, events: { notify: vi.fn(async () => undefined) } } as never,
      { ...failedHelper.run, sourceMessageId: failedHelper.run.sourceMessageId },
      { status: "failed", text: "boom" },
    );
    expect(
      await system.steeringMessage.findFirst({
        where: {
          messageId: failedParent.id,
          originTrigger: TASK_REPLY_STEERING_ORIGIN,
          runId: null,
        },
      }),
    ).not.toBeNull();

    // Case 2: waiting_input helper expired by expireStuckRun before returnHelperOutcome.
    const expiredHelper = await helper(me, me.threadId);
    const updatedAt = new Date();
    await system.run.update({
      where: { id: expiredHelper.run.id },
      data: { status: "waiting_input", updatedAt },
    });
    const refreshed = await system.run.findUniqueOrThrow({
      where: { id: expiredHelper.run.id },
      select: { updatedAt: true },
    });
    const expiredParent = await createThreadMessage(system, {
      threadId: me.threadId,
      role: "user",
      authorUserId: me.userId,
      replyToMessageId: expiredHelper.run.sourceMessageId!,
      blocks: [{ kind: "text", text: "Queued before expiry" }],
    });
    const expiredCopy = await createThreadMessage(system, {
      threadId: expiredHelper.threadId,
      role: "user",
      authorUserId: me.userId,
      botId: me.botId,
      clientNonce: taskReplyCopyNonce(expiredParent.id),
      blocks: [{ kind: "text", text: "Queued before expiry" }],
    });
    await system.steeringMessage.create({
      data: {
        messageId: expiredCopy.id,
        botId: me.botId,
        userId: me.userId,
        runId: expiredHelper.run.id,
        originTrigger: TASK_REPLY_STEERING_ORIGIN,
      },
    });
    await system.$transaction((tx) =>
      expireStuckRun(tx, {
        runId: expiredHelper.run.id,
        threadId: expiredHelper.threadId,
        status: "waiting_input",
        updatedAt: refreshed.updatedAt,
        now: new Date(),
      }),
    );
    // No hidden continuation created on the helper thread.
    expect(
      await system.run.count({
        where: { threadId: expiredHelper.threadId, id: { not: expiredHelper.run.id } },
      }),
    ).toBe(0);
    await returnHelperOutcome(
      { prisma: system, events: { notify: vi.fn(async () => undefined) } } as never,
      { ...expiredHelper.run, sourceMessageId: expiredHelper.run.sourceMessageId },
      { status: "failed", text: "Timed out waiting for input" },
    );
    expect(
      await system.steeringMessage.findFirst({
        where: {
          messageId: expiredParent.id,
          originTrigger: TASK_REPLY_STEERING_ORIGIN,
          runId: null,
        },
      }),
    ).not.toBeNull();
  });
});
