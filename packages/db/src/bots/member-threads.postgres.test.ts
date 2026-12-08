import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAccountExport } from "../account/account-export.js";
import { withResolvedArtifactVersion } from "../artifacts/artifact-versions.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsTenant } from "../database/row-security.js";
import { isSpaceOwner } from "../spaces/space-members.js";
import { appendEventInTransaction } from "../threads/events.js";
import { createThreadMessageInTransaction } from "../threads/messages.js";
import { commitBotUpdate } from "./bot-update.js";
import { ensureMemberThread } from "./member-threads.js";

// Needs DATABASE_URL as the runtime login and DATABASE_MIGRATION_URL as the owner, as
// `pnpm test:integration` provides after `pnpm db:migrate`.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

describePostgres("private member chats (PostgreSQL)", () => {
  const suffix = `${process.pid}-${randomBytes(3).toString("hex")}`;
  const organizationId = `member-org-${suffix}`;
  const spaceId = `member-space-${suffix}`;
  const alice = `member-alice-${suffix}`;
  const bob = `member-bob-${suffix}`;
  const botId = `member-bot-${suffix}`;
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let db: PrismaClient;

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    db = app.prisma;
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt: new Date() },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: "Team" } });
    for (const userId of [alice, bob]) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
      });
    }
    await system.bot.create({
      data: {
        id: botId,
        spaceId,
        userId: alice,
        name: "Scout",
        color: "#000",
        conversationMode: "private",
      },
    });
  });

  afterAll(async () => {
    if (!owner) return;
    await system.space.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: { in: [alice, bob] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("keeps each member's private memory from another member of the same Space", async () => {
    const docs = new Map<string, string>();
    for (const memberUserId of [alice, bob]) {
      const doc = await system.memberMemoryDocument.create({
        data: { spaceId, botId, memberUserId, path: "MEMORY.md", content: memberUserId },
      });
      await system.memberMemoryRevision.create({
        data: { documentId: doc.id, revision: 1, content: memberUserId },
      });
      docs.set(memberUserId, doc.id);
    }
    const seen = (userId: string) =>
      runAsTenant({ spaceId, userId }, async () => ({
        documents: (await db.memberMemoryDocument.findMany({ select: { memberUserId: true } })).map(
          (doc) => doc.memberUserId,
        ),
        revisions: (await db.memberMemoryRevision.findMany({ select: { content: true } })).map(
          (row) => row.content,
        ),
      }));

    await expect(seen(alice)).resolves.toEqual({ documents: [alice], revisions: [alice] });
    await expect(seen(bob)).resolves.toEqual({ documents: [bob], revisions: [bob] });
    await expect(
      runAsTenant({ spaceId, userId: bob }, () =>
        db.memberMemoryDocument.updateMany({
          where: { id: docs.get(alice) },
          data: { content: "overwritten" },
        }),
      ),
    ).resolves.toEqual({ count: 0 });
    await expect(
      runAsTenant({ spaceId, userId: bob }, () =>
        db.memberMemoryDocument.create({
          data: { spaceId, botId, memberUserId: alice, path: "planted.md", content: "x" },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("settles concurrent first opens on one private chat per member", async () => {
    const opened = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        ensureMemberThread(system, { spaceId, userId: index % 2 ? bob : alice, botId }),
      ),
    );
    const aliceChats = new Set(opened.filter((_, index) => index % 2 === 0));
    const bobChats = new Set(opened.filter((_, index) => index % 2 === 1));
    expect(aliceChats.size).toBe(1);
    expect(bobChats.size).toBe(1);
    expect([...aliceChats][0]).not.toBe([...bobChats][0]);
    await expect(system.thread.count({ where: { memberBotId: botId } })).resolves.toBe(2);
  });

  it("refuses a private chat that names no member or also another owner", async () => {
    await expect(
      system.thread.create({ data: { spaceId, userId: alice, memberBotId: botId } }),
    ).rejects.toThrow(/threads_member_pair_chk/);
    await expect(
      system.thread.create({
        data: {
          spaceId,
          userId: alice,
          memberBotId: botId,
          memberUserId: alice,
          helperBotId: botId,
        },
      }),
    ).rejects.toThrow(/threads_owner_chk/);
  });

  it("keeps two members' same-named files in separate version families", async () => {
    const upload = (memberUserId: string | null) =>
      withResolvedArtifactVersion(
        system,
        { spaceId, botId, memberUserId, name: "report.pdf" },
        (tx, { rootArtifactId, version }) =>
          tx.artifact.create({
            data: {
              spaceId,
              userId: memberUserId ?? alice,
              botId,
              memberUserId,
              name: "report.pdf",
              mimeType: "application/pdf",
              size: 1,
              hash: "h",
              storageKey: `k-${randomBytes(4).toString("hex")}`,
              rootArtifactId,
              version,
            },
          }),
      );
    const aliceFirst = await upload(alice);
    const bobFirst = await upload(bob);
    const shared = await upload(null);
    const aliceSecond = await upload(alice);

    expect([aliceFirst.version, bobFirst.version, shared.version]).toEqual([1, 1, 1]);
    expect(aliceSecond).toMatchObject({ version: 2, rootArtifactId: aliceFirst.id });
  });
  it("takes a Space owner from the Space's own role, not the organization's", async () => {
    const createdAt = new Date();
    for (const [userId, orgRole, spaceRole] of [
      [alice, "owner", "member"],
      [bob, "member", "owner"],
    ] as const) {
      await system.member.create({
        data: { id: `${userId}-org`, organizationId, userId, role: orgRole, createdAt },
      });
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId, userId } },
        create: {
          id: `${userId}-space`,
          spaceId,
          organizationId,
          userId,
          role: spaceRole,
          createdAt,
        },
        update: { role: spaceRole },
      });
    }
    await expect(isSpaceOwner(system, { spaceId, userId: alice })).resolves.toBe(false);
    await expect(isSpaceOwner(system, { spaceId, userId: bob })).resolves.toBe(true);
    await system.spaceMember.deleteMany({ where: { spaceId } });
    await system.member.deleteMany({ where: { organizationId } });
  });

  it("takes no member's message into a private bot's shared chat, only the bot's own", async () => {
    const soloBotId = `${botId}-solo`;
    await system.bot.create({
      data: {
        id: soloBotId,
        spaceId,
        userId: alice,
        name: "Solo",
        color: "#000",
        conversationMode: "private",
      },
    });
    const shared = await system.thread.create({
      data: { spaceId, userId: alice, botId: soloBotId },
    });
    const memberThreadId = await ensureMemberThread(system, {
      spaceId,
      userId: alice,
      botId: soloBotId,
    });
    const write = (threadId: string, role: "user" | "bot") =>
      runAsTenant({ spaceId, userId: alice }, () =>
        db.$transaction((tx) =>
          createThreadMessageInTransaction(tx, {
            threadId,
            role,
            ...(role === "user" ? { authorUserId: alice } : {}),
            blocks: [{ kind: "text", text: role }],
          }),
        ),
      );
    await expect(write(shared.id, "user")).rejects.toMatchObject({ code: "CHAT_MOVED" });
    await expect(write(shared.id, "bot")).resolves.toMatchObject({ role: "bot" });
    await expect(write(memberThreadId, "user")).resolves.toMatchObject({ role: "user" });
    await expect(
      system.message.count({ where: { threadId: shared.id, role: "user" } }),
    ).resolves.toBe(0);
  });

  it("shows a member's private chat, its messages, events and files to no other member", async () => {
    const threadId = await ensureMemberThread(system, { spaceId, userId: alice, botId });
    await system.$transaction(async (tx) => {
      const message = await createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        authorUserId: alice,
        blocks: [{ kind: "text", text: "private" }],
      });
      await appendEventInTransaction(tx, {
        spaceId,
        threadId,
        botId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "user", blocks: [] },
      });
    });
    await system.artifact.create({
      data: {
        spaceId,
        botId,
        userId: alice,
        memberUserId: alice,
        name: "rls.txt",
        mimeType: "text/plain",
        size: 1,
        hash: "fake-hash",
        storageKey: `fake/${suffix}/rls.txt`,
      },
    });
    const counts = (userId: string) =>
      runAsTenant({ spaceId, userId }, () =>
        db.$transaction(async (tx) => {
          const [row] = await tx.$queryRaw<Array<Record<string, number>>>`
            SELECT
              (SELECT count(*)::int FROM threads WHERE id = ${threadId}) AS threads,
              (SELECT count(*)::int FROM messages WHERE "threadId" = ${threadId}) AS messages,
              (SELECT count(*)::int FROM events WHERE "threadId" = ${threadId}) AS events,
              (SELECT count(*)::int FROM artifacts WHERE "storageKey" = ${`fake/${suffix}/rls.txt`}) AS artifacts`;
          return row;
        }),
      );
    await expect(counts(alice)).resolves.toEqual({
      threads: 1,
      messages: 1,
      events: 1,
      artifacts: 1,
    });
    await expect(counts(bob)).resolves.toEqual({
      threads: 0,
      messages: 0,
      events: 0,
      artifacts: 0,
    });
  });

  it("shows a member's private routines, scratchpad items and pages to no other member", async () => {
    const name = `rls-${suffix}`;
    for (const memberUserId of [alice, null]) {
      const userId = memberUserId ?? bob;
      await system.routine.create({
        data: { spaceId, botId, userId, memberUserId, name, prompt: "p", crons: [] },
      });
      await system.scratchpadItem.create({
        data: { spaceId, botId, userId, memberUserId, title: name },
      });
    }
    await system.page.create({
      data: {
        spaceId,
        botId,
        userId: alice,
        memberUserId: alice,
        title: name,
        versions: { create: { version: 1, title: name, source: "<p>private</p>", code: "" } },
      },
    });
    const counts = (userId: string) =>
      runAsTenant({ spaceId, userId }, () =>
        db.$transaction(async (tx) => {
          const [row] = await tx.$queryRaw<Array<Record<string, number>>>`
            SELECT
              (SELECT count(*)::int FROM routines WHERE name = ${name}) AS routines,
              (SELECT count(*)::int FROM scratchpad_items WHERE title = ${name}) AS scratchpad,
              (SELECT count(*)::int FROM pages WHERE title = ${name}) AS pages,
              (SELECT count(*)::int FROM page_versions WHERE title = ${name}) AS "pageVersions"`;
          return row;
        }),
      );
    await expect(counts(alice)).resolves.toEqual({
      routines: 2,
      scratchpad: 2,
      pages: 1,
      pageVersions: 1,
    });
    await expect(counts(bob)).resolves.toEqual({
      routines: 1,
      scratchpad: 1,
      pages: 0,
      pageVersions: 0,
    });
    await expect(
      runAsTenant({ spaceId, userId: bob }, () =>
        db.routine.updateMany({ where: { name, memberUserId: alice }, data: { prompt: "x" } }),
      ),
    ).resolves.toEqual({ count: 0 });
    await expect(
      runAsTenant({ spaceId, userId: bob }, () =>
        db.scratchpadItem.create({
          data: { spaceId, botId, userId: bob, memberUserId: alice, title: "planted" },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("keeps private helper threads isolated from other members and out of account exports", async () => {
    await system.member.upsert({
      where: { organizationId_userId: { organizationId, userId: alice } },
      create: {
        id: `org-alice-${suffix}`,
        organizationId,
        userId: alice,
        role: "owner",
        createdAt: new Date(),
      },
      update: {},
    });
    await system.spaceMember.upsert({
      where: { spaceId_userId: { spaceId, userId: alice } },
      create: {
        id: `sm-alice-${suffix}`,
        organizationId,
        spaceId,
        userId: alice,
        role: "owner",
        createdAt: new Date(),
      },
      update: {},
    });
    const privateHelper = await system.thread.create({
      data: { spaceId, userId: bob, helperBotId: botId, memberUserId: bob },
      select: { id: true },
    });
    const sharedHelper = await system.thread.create({
      data: { spaceId, userId: alice, helperBotId: botId },
      select: { id: true },
    });
    await system.$transaction(async (tx) => {
      await createThreadMessageInTransaction(tx, {
        threadId: privateHelper.id,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text: "bob-private-helper-result" }],
      });
      await createThreadMessageInTransaction(tx, {
        threadId: sharedHelper.id,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text: "shared-helper-result" }],
      });
    });

    const exported: Array<{ type: string; id?: string }> = [];
    const source = await readAccountExport(system, alice);
    for await (const space of source.spaces) {
      if (space.id !== spaceId) continue;
      for await (const record of space.records())
        exported.push(record as { type: string; id?: string });
    }
    const exportedThreadIds = exported
      .filter((record) => record.type === "thread")
      .map((record) => record.id);
    expect(exportedThreadIds).toContain(sharedHelper.id);
    expect(exportedThreadIds).not.toContain(privateHelper.id);
  });

  it("fans out bot.updated to every member's private thread under tenant row security", async () => {
    const sharedThread =
      (await system.thread.findUnique({ where: { botId }, select: { id: true } })) ??
      (await system.thread.create({
        data: { spaceId, userId: alice, botId },
        select: { id: true },
      }));
    const aliceThread = await ensureMemberThread(system, { spaceId, userId: alice, botId });
    const bobThread = await ensureMemberThread(system, { spaceId, userId: bob, botId });
    const notified: string[] = [];

    await runAsTenant({ spaceId, userId: alice }, () =>
      commitBotUpdate({
        prisma: db,
        notify: async (threadId) => {
          notified.push(threadId);
        },
        spaceId,
        threadId: aliceThread,
        botId,
        data: { name: "Updated Private Bot" },
        emitBotUpdated: true,
      }),
    );

    expect(new Set(notified)).toEqual(new Set([sharedThread.id, aliceThread, bobThread]));
    const bobEvents = await runAsTenant({ spaceId, userId: bob }, () =>
      db.event.findMany({ where: { threadId: bobThread, type: "bot.updated" } }),
    );
    expect(bobEvents.length).toBeGreaterThan(0);
  });

  it("refuses to switch who sees a bot's chats while a lesson is recording", async () => {
    const thread = await ensureMemberThread(system, { spaceId, userId: alice, botId });
    const lesson = await system.taughtSkill.create({
      data: { spaceId, botId, userId: alice, goal: "File expenses", status: "recording" },
    });
    const switchMode = () =>
      runAsTenant({ spaceId, userId: alice }, () =>
        commitBotUpdate({
          prisma: db,
          notify: async () => {},
          actor: { spaceId, userId: alice },
          spaceId,
          threadId: thread,
          botId,
          data: { conversationMode: "shared" },
          emitBotUpdated: true,
        }),
      );

    try {
      await expect(switchMode()).rejects.toThrow("Stop teaching this bot");
    } finally {
      await system.taughtSkill.delete({ where: { id: lesson.id } });
    }
    expect(await system.bot.findUnique({ where: { id: botId } })).toMatchObject({
      conversationMode: "private",
    });
  });
});
