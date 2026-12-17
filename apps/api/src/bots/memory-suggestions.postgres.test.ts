import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { notifyMemorySuggestion } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createMemorySuggestion,
  createThreadEvents,
  runAsTenant,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("team learnings suggested from private chats (API, PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `suggest-org-${suffix}`;
  const spaceId = `suggest-space-${suffix}`;
  // Alice owns the Space, Bob made the bot, Carol and Dan are members.
  const alice = `suggest-alice-${suffix}`;
  const bob = `suggest-bob-${suffix}`;
  const carol = `suggest-carol-${suffix}`;
  const dan = `suggest-dan-${suffix}`;
  const botId = `suggest-bot-${suffix}`;
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let db: PrismaClient;

  const actor = (userId: string): Actor => ({
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const as = (userId: string) =>
    createRouterClient(
      createRouter({
        prisma: db,
        env: {},
        events: createThreadEvents(db),
        memory: new MarkdownMemoryStore(db),
        jobs: { cancel: vi.fn(), enqueue: vi.fn(), enqueueIn: vi.fn(), close: vi.fn() },
        memoryProviders: { resolve: vi.fn(async () => null) },
      } as unknown as RouterDeps),
      { context: { actor: actor(userId) } },
    );
  /** What the bot's suggest_team_learning tool records, as the member's own private-chat run. */
  const suggestFrom = (userId: string, content: string) =>
    runAsTenant({ spaceId, userId }, () =>
      createMemorySuggestion(db, { spaceId, botId, proposerUserId: userId, content }),
    ).then((result) => ("suggestion" in result ? result.suggestion.id : ""));
  const pendingFor = async (userId: string) =>
    (await as(userId).memory.suggestions({ botId })).suggestions.map((s) => s.content);
  const rawRowsFor = (userId: string) =>
    runAsTenant({ spaceId, userId }, () =>
      db.memorySuggestion.findMany({ where: { spaceId }, select: { content: true } }),
    );
  const botMemoryFor = async (userId: string) =>
    (await as(userId).memory.list({ botId, scope: "bot" })).map((doc) => doc.content).join("\n");

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    db = app.prisma;
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    const people = [
      [alice, "owner"],
      [bob, "member"],
      [carol, "member"],
      [dan, "member"],
    ] as const;
    for (const [userId, role] of people) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
      });
      await system.member.create({
        data: { id: `${userId}-member`, organizationId, userId, role, createdAt },
      });
    }
    await system.space.create({ data: { id: spaceId, organizationId, name: "Team" } });
    for (const [userId, role] of people) {
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId, userId } },
        create: { id: `${userId}-space`, spaceId, organizationId, userId, role, createdAt },
        update: { role },
      });
    }
    await system.bot.create({
      data: {
        id: botId,
        spaceId,
        userId: bob,
        name: "Scout",
        color: "#000",
        conversationMode: "private",
      },
    });
    await system.thread.create({ data: { spaceId, botId, userId: bob } });
  });

  afterAll(async () => {
    if (!owner) return;
    await system.space.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: { in: [alice, bob, carol, dan] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("shows a suggestion only to its proposer and the bot's reviewers", async () => {
    await suggestFrom(carol, "Deploys go out on Tuesdays.");
    await suggestFrom(dan, "The staging password rotates monthly.");

    expect(await as(carol).memory.suggestions({ botId })).toEqual({
      canReview: false,
      suggestions: [
        expect.objectContaining({ content: "Deploys go out on Tuesdays.", mine: true }),
      ],
    });
    expect(await pendingFor(dan)).toEqual(["The staging password rotates monthly."]);
    for (const reviewer of [alice, bob]) {
      const list = await as(reviewer).memory.suggestions({ botId });
      expect(list.canReview).toBe(true);
      expect(list.suggestions.map((s) => s.content).sort()).toEqual([
        "Deploys go out on Tuesdays.",
        "The staging password rotates monthly.",
      ]);
    }
    // Row security holds even for a query that forgets to filter by proposer.
    expect(await rawRowsFor(dan)).toEqual([{ content: "The staging password rotates monthly." }]);
    expect(await rawRowsFor(carol)).toEqual([{ content: "Deploys go out on Tuesdays." }]);
    expect(await rawRowsFor(alice)).toHaveLength(2);
  });

  it("refuses a review from anyone but the bot's creator or a Space owner", async () => {
    const id = await suggestFrom(carol, "Invoices are due on the 5th.");
    for (const member of [carol, dan])
      await expect(
        as(member).memory.reviewSuggestion({ suggestionId: id, decision: "approve" }),
      ).rejects.toThrow();
    expect(await botMemoryFor(dan)).not.toContain("Invoices are due");
    expect(await pendingFor(carol)).toContain("Invoices are due on the 5th.");
  });

  it("writes only an approved suggestion, as the reviewer edited it, into the bot's memory", async () => {
    const approved = await suggestFrom(carol, "QA signs off before deploys.");
    const rejected = await suggestFrom(carol, "Carol's sister is visiting.");
    expect(await botMemoryFor(dan)).not.toContain("QA signs off");

    await as(bob).memory.reviewSuggestion({
      suggestionId: approved,
      decision: "approve",
      content: "QA signs off before every deploy.",
    });
    await as(alice).memory.reviewSuggestion({ suggestionId: rejected, decision: "reject" });

    const memory = await botMemoryFor(dan);
    expect(memory).toContain("QA signs off before every deploy.");
    expect(memory).not.toContain("QA signs off before deploys.");
    expect(memory).not.toContain("sister");
    expect(await pendingFor(carol)).not.toContain("QA signs off before deploys.");
    expect(await pendingFor(carol)).not.toContain("Carol's sister is visiting.");
    await expect(
      as(alice).memory.reviewSuggestion({ suggestionId: rejected, decision: "approve" }),
    ).rejects.toThrow("This suggestion was already reviewed.");
    expect(await botMemoryFor(dan)).not.toContain("sister");
  });

  it("lets only one of two reviewers acting at once settle a suggestion", async () => {
    const id = await suggestFrom(carol, "Releases freeze on Fridays.");
    const results = await Promise.allSettled([
      as(alice).memory.reviewSuggestion({ suggestionId: id, decision: "reject" }),
      as(bob).memory.reviewSuggestion({ suggestionId: id, decision: "approve" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const approved = results[1].status === "fulfilled";
    expect((await botMemoryFor(dan)).includes("Releases freeze on Fridays.")).toBe(approved);
  });

  it("records one learning when a member's chat suggests it twice at once", async () => {
    await Promise.all([1, 2].map(() => suggestFrom(dan, "Support answers within a day.")));
    expect(
      (await pendingFor(dan)).filter((content) => content === "Support answers within a day."),
    ).toHaveLength(1);
  });

  it("notifies the bot's reviewers alone, never the proposer or other members", async () => {
    const send = vi.fn(async () => undefined);
    const publishChatAlert = vi.fn(async () => undefined);
    await notifyMemorySuggestion(
      {
        prisma: db,
        events: { publishChatAlert } as never,
        notifications: { send } as never,
        jobs: { enqueue: vi.fn() } as never,
      },
      { spaceId, botId, proposerUserId: carol, content: "Deploys go out on Tuesdays." },
    );
    const recipients = send.mock.calls.map((call) => (call as unknown[])[1]) as Array<{
      userId: string;
    }>;
    expect(recipients.map((context) => context.userId).sort()).toEqual([alice, bob].sort());
    const alerted = publishChatAlert.mock.calls.map((call) => (call as unknown[])[0]);
    expect(alerted.sort()).toEqual([alice, bob].sort());
    // Each reviewer hears in their own private chat with the bot.
    const threads = await system.thread.findMany({
      where: { memberBotId: botId, memberUserId: { in: [alice, bob] } },
      select: { id: true },
    });
    const notified = send.mock.calls.map(
      (call) => ((call as unknown[])[0] as { threadId: string }).threadId,
    );
    expect(notified.sort()).toEqual(threads.map((thread) => thread.id).sort());
  });
});
