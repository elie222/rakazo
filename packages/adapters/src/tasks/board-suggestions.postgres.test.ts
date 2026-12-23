import { randomUUID } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sweepBoardSuggestions } from "./board-suggestion-sweep.js";
import {
  configureBoardSuggestions,
  listBoardSuggestions,
  resolveBoardSuggestion,
  saveBoardSuggestion,
  suggestionRunNonce,
} from "./board-suggestions.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("private Board suggestions (PostgreSQL)", () => {
  const id = randomUUID();
  const organizationId = `suggestion-org-${id}`;
  const spaceId = `suggestion-space-${id}`;
  const alice = { spaceId, userId: `suggestion-a-${id}` };
  const bob = { spaceId, userId: `suggestion-b-${id}` };
  const botId = `suggestion-bot-${id}`;
  const accountId = `suggestion-account-${id}`;
  let db: ReturnType<typeof createDb>;
  let system: ReturnType<typeof asSystem<ReturnType<typeof createDb>["prisma"]>>;
  beforeAll(async () => {
    db = createDb(databaseUrl!, { encryptContent: true });
    system = asSystem(db.prisma);
    for (const { userId } of [alice, bob]) {
      await system.user.create({
        data: { id: userId, name: "Tester", email: `${userId}@example.test`, labs: ["board"] },
      });
    }
    await system.organization.create({
      data: { id: organizationId, name: "Test", slug: organizationId, createdAt: new Date() },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: "Test" } });
    for (const { userId } of [alice, bob]) {
      await system.member.create({
        data: {
          id: `${userId}-member`,
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(),
        },
      });
      await system.spaceMember.create({
        data: {
          id: `${userId}-space-member`,
          spaceId,
          organizationId,
          userId,
          createdAt: new Date(),
        },
      });
    }
    await system.bot.create({
      data: {
        id: botId,
        ...alice,
        name: "Private researcher",
        color: "blue",
        conversationMode: "private",
      },
    });
    await system.connection.create({
      data: {
        id: accountId,
        ...alice,
        connectorId: "composio",
        provider: "gmail",
        displayName: "Test mail",
        status: "connected",
      },
    });
  });
  afterAll(async () => {
    if (!db) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: { in: [alice.userId, bob.userId] } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("queues one private scan, deduplicates, isolates, snoozes, dismisses and atomically accepts", async () => {
    const enqueue = vi.fn(async () => {});
    const jobs = { enqueue } as unknown as JobPublisher;
    const deps = { prisma: db.prisma, jobs, onTicketChange: vi.fn(async () => {}) };
    await expect(
      runAsTenant(bob, () =>
        configureBoardSuggestions(db.prisma, bob, {
          botId,
          enabled: true,
          connectionIds: [accountId],
        }),
      ),
    ).rejects.toThrow();
    await runAsTenant(alice, () =>
      configureBoardSuggestions(db.prisma, alice, {
        botId,
        enabled: true,
        connectionIds: [accountId],
      }),
    );
    const now = new Date(Date.now() + 1000);
    await sweepBoardSuggestions({ prisma: system, jobs, billingEnabled: false }, now);
    await sweepBoardSuggestions({ prisma: system, jobs, billingEnabled: false }, now);
    const runs = await system.run.findMany({
      where: { spaceId, clientNonce: { startsWith: "board-suggestions:" } },
      include: { thread: true },
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.thread.memberUserId).toBe(alice.userId);
    const plan = await system.boardSuggestionPlan.findUniqueOrThrow({
      where: { spaceId_userId: alice },
    });
    const nonce = suggestionRunNonce(plan);
    expect(runs[0]?.clientNonce).toBe(nonce);

    const draft = {
      title: "Prepare customer reply",
      description: "Private customer correspondence",
      reason: "Unanswered request",
      kind: "unfinished",
      priority: "normal",
      sourceKey: "gmail:42",
      sourceLabel: "Gmail conversation",
      sourceUrl: "https://example.test/mail/42",
    };
    const save = (data: unknown) =>
      runAsTenant(alice, () => saveBoardSuggestion(deps, { ...alice, botId }, data, nonce, now));
    expect(await save(draft)).toEqual({ saved: true });
    expect(await save({ ...draft, title: "Different title" })).toMatchObject({ saved: false });
    expect(await system.ticket.count({ where: { spaceId } })).toBe(0);
    const [suggestion] = await runAsTenant(alice, () =>
      listBoardSuggestions(db.prisma, alice, now),
    );
    expect(suggestion?.title).toBe(draft.title);
    const raw = await system.$queryRaw<
      Array<{ proposal: string }>
    >`SELECT proposal::text FROM board_suggestions WHERE id = ${suggestion!.id}`;
    expect(raw[0]?.proposal).not.toContain(draft.description);
    expect(await runAsTenant(bob, () => listBoardSuggestions(db.prisma, bob, now))).toEqual([]);
    await expect(
      runAsTenant(bob, () =>
        resolveBoardSuggestion(deps, bob, { id: suggestion!.id, action: "accept" }, now),
      ),
    ).rejects.toThrow();
    await runAsTenant(alice, () =>
      resolveBoardSuggestion(deps, alice, { id: suggestion!.id, action: "snooze", hours: 24 }, now),
    );
    expect(await runAsTenant(alice, () => listBoardSuggestions(db.prisma, alice, now))).toEqual([]);
    const later = new Date(now.getTime() + 24 * 60 * 60 * 1000 + 1);
    expect(
      await runAsTenant(alice, () => listBoardSuggestions(db.prisma, alice, later)),
    ).toHaveLength(1);
    const accepts = await Promise.all(
      [1, 2].map(() =>
        runAsTenant(alice, () =>
          resolveBoardSuggestion(
            deps,
            alice,
            { id: suggestion!.id, action: "accept", title: "Edited task" },
            later,
          ),
        ),
      ),
    );
    expect(accepts[0]?.ticket?.id).toBe(accepts[1]?.ticket?.id);
    expect(accepts[0]?.ticket?.title).toBe("Edited task");
    expect(accepts[0]?.ticket?.assigneeBotId).toBeNull();
    expect(await system.ticket.count({ where: { spaceId } })).toBe(1);
    expect(
      await save({
        ...draft,
        title: "Review deadline",
        sourceKey: "calendar:99",
        kind: "deadline",
      }),
    ).toEqual({ saved: true });
    const [pending] = await runAsTenant(alice, () => listBoardSuggestions(db.prisma, alice, now));
    await runAsTenant(alice, () =>
      resolveBoardSuggestion(deps, alice, { id: pending!.id, action: "dismiss" }, now),
    );
    expect(
      await save({
        ...draft,
        title: "Review deadline",
        sourceKey: "calendar:99",
        kind: "deadline",
      }),
    ).toMatchObject({ saved: false });
    // A bot with no usable shared thread cannot leave an assigned task behind.
    const sharedBotId = `suggestion-shared-${id}`;
    await system.bot.create({
      data: {
        id: sharedBotId,
        ...alice,
        name: "Shared worker",
        color: "blue",
        conversationMode: "shared",
      },
    });
    expect(await save({ ...draft, title: "Follow up", sourceKey: "mail:44" })).toEqual({
      saved: true,
    });
    const [assigned] = await runAsTenant(alice, () => listBoardSuggestions(db.prisma, alice, now));
    const acceptAssigned = () =>
      runAsTenant(alice, () =>
        resolveBoardSuggestion(
          deps,
          alice,
          { id: assigned!.id, action: "accept", assigneeBotId: sharedBotId },
          now,
        ),
      );
    await expect(acceptAssigned()).rejects.toThrow("The selected bot cannot start this task.");
    expect(await system.ticket.count({ where: { spaceId } })).toBe(1);
    expect(await system.boardSuggestion.findUnique({ where: { id: assigned!.id } })).toMatchObject({
      status: "pending",
      ticketId: null,
    });
    const thread = await system.thread.create({
      data: { ...alice, botId: sharedBotId },
    });
    // Losing the after-commit job nudge still leaves a recoverable queued run.
    enqueue.mockRejectedValueOnce(new Error("queue unavailable"));
    const [first, second] = await Promise.all([acceptAssigned(), acceptAssigned()]);
    expect(first.ticket?.id).toBe(second.ticket?.id);
    expect(first.ticket?.assigneeBotId).toBe(sharedBotId);
    const assignedRuns = await system.run.findMany({
      where: { spaceId, botId: sharedBotId, trigger: "tickets" },
    });
    expect(assignedRuns).toHaveLength(1);
    expect(assignedRuns[0]).toMatchObject({ status: "queued", threadId: thread.id });
    expect(await system.ticket.count({ where: { spaceId } })).toBe(2);
    expect(deps.onTicketChange).toHaveBeenCalledWith(
      expect.objectContaining({ ticketId: first.ticket?.id, wakeAssignee: false }),
    );
    await runAsTenant(alice, () =>
      configureBoardSuggestions(db.prisma, alice, {
        botId,
        enabled: false,
        connectionIds: [accountId],
      }),
    );
    expect(await save({ ...draft, sourceKey: "mail:43" })).toHaveProperty("error");
  });
});
