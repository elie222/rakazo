import { randomBytes } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import { moneyTextLines } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapUserSpace } from "../account/bootstrap-user.js";
import { botThreadPreviews } from "../bots/bot-previews.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import type { ContentExportRecord } from "../history/content-export.js";
import { exportContent } from "../history/content-export.js";
import { createChatHistoryPruner } from "../history/history-retention.js";
import { readHistory, searchHistory } from "../history/history-retrieval.js";
import { codeModeRecorder, readCodeModeActivity } from "../threads/code-mode.js";
import { appendEventInTransaction } from "../threads/events.js";
import { createThreadMessage, createThreadMessageInTransaction } from "../threads/messages.js";
import { claimSteering } from "../threads/thread-steering.js";
import { ContentDecryptionError, encryptText } from "./content-crypto.js";
import { contentEncryptionOf, measureContentRead } from "./content-encryption.js";
import { LocalKeyProvider, masterKeysFromEnv } from "./content-keys.js";
import {
  contentEncryptionStatus,
  migrateContent,
  rewrapSpaceKeys,
  rotateSpaceDataKeys,
} from "./content-migration.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

const masterA = { id: "test-a", key: randomBytes(32) };
const masterB = { id: "test-b", key: randomBytes(32) };

describePostgres("content encryption (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `enc-user-${suffix}`;
  const organizationId = `enc-org-${suffix}`;
  const spaceId = `enc-space-${suffix}`;
  const botId = `enc-bot-${suffix}`;
  const threadId = `enc-thread-${suffix}`;
  const scope = { spaceId, userId, threadId, botId };
  const clients: Array<ReturnType<typeof createDb>> = [];
  let prisma: PrismaClient;
  let raw: ReturnType<typeof createDb>["pool"];

  function client(keys = [masterA], options: { encryptContent?: boolean } = {}) {
    // The derived key keeps rows from other suites sharing this database readable.
    const provider = new LocalKeyProvider([...keys, ...masterKeysFromEnv()]);
    // On unless a test switches it, whatever NODE_ENV the developer runs with.
    const db = createDb(databaseUrl!, { keyProvider: provider, encryptContent: true, ...options });
    clients.push(db);
    return db;
  }
  it("previews an encrypted undelivered peer answer ahead of an older ordinary reply", () =>
    runAsSystem("test fixture", async () => {
      const run = await prisma.run.create({
        data: {
          ...scope,
          prompt: "Check the date",
          trigger: "bot_message",
          status: "completed",
        },
      });
      await createThreadMessage(prisma, {
        threadId,
        botId,
        role: "bot",
        blocks: [{ kind: "text", text: "Earlier reply" }],
      });
      await createThreadMessage(prisma, {
        threadId,
        botId,
        runId: run.id,
        role: "bot",
        blocks: [{ kind: "text", text: "The date is Friday.", peerInline: true }],
      });

      const { previews } = await botThreadPreviews(prisma, [threadId]);
      expect(previews.get(threadId)).toBe("The date is Friday.");
    }));

  it("decrypts confirmed image intent after filtering only the plain image kind", () =>
    runAsSystem("test fixture", async () => {
      const image: MessageBlock = {
        kind: "image",
        artifactId: "encrypted-image",
        name: "reply.png",
        mimeType: "image/png",
        imageHandling: "confirm",
      };
      const message = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [image],
      });
      expect(await rawBlocks(message.id)).not.toContain('"imageHandling"');
      const timings: number[][] = [];
      const found = await measureContentRead(
        (...parts) => timings.push(parts),
        () =>
          prisma.message.findMany({
            where: {
              id: message.id,
              threadId,
              role: "user",
              blocks: { array_contains: [{ kind: "image" }] },
            },
            select: { blocks: true },
          }),
      );
      expect(timings).toEqual([[expect.any(Number), expect.any(Number)]]);
      expect(found).toEqual([{ blocks: [image] }]);
    }));

  const rawBlocks = async (id: string) =>
    (await raw.query(`SELECT blocks::text AS blocks FROM messages WHERE id = $1`, [id])).rows[0]
      .blocks as string;

  beforeAll(() =>
    runAsSystem("test fixture", async () => {
      ({ prisma, pool: raw } = client());
      await prisma.user.create({
        data: {
          id: userId,
          name: "Encryption",
          email: `${userId}@rakazo.test`,
          emailVerified: false,
        },
      });
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: "Encryption",
          slug: organizationId,
          createdAt: new Date(),
        },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId, name: "General" } });
      await prisma.bot.create({ data: { id: botId, spaceId, userId, name: "Ada", color: "ink" } });
      await prisma.thread.create({ data: { id: threadId, spaceId, userId, botId } });
    }),
  );

  afterAll(async () => {
    // Rotation and re-wrapping reach every space in the shared database. Hand all keys back to
    // the derived master key, or other suites and the next run cannot unwrap them once this
    // run's random master keys are gone.
    await runAsSystem("test cleanup", async () => {
      const restore = createDb(databaseUrl!, {
        keyProvider: new LocalKeyProvider([...masterKeysFromEnv(), masterB, masterA]),
        encryptContent: true,
      });
      clients.push(restore);
      await rewrapSpaceKeys(restore.prisma, contentEncryptionOf(restore.prisma)!.ring);
    });
    await prisma?.organization.deleteMany({ where: { id: organizationId } });
    await prisma?.user.deleteMany({ where: { id: userId } });
    for (const db of clients) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("rolls the first memory key back with a failed workspace setup", () =>
    runAsSystem("test fixture", async () => {
      const rollback = new Error("workspace setup failed");
      let failedSpaceId: string | undefined;
      await expect(
        prisma.$transaction(async (tx) => {
          failedSpaceId = (await bootstrapUserSpace(tx, { id: userId })).spaceId;
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect(await prisma.spaceKey.count({ where: { spaceId: failedSpaceId } })).toBe(0);
      const { spaceId } = await prisma.$transaction((tx) => bootstrapUserSpace(tx, { id: userId }));
      try {
        const memory = await client().prisma.memoryDocument.findFirstOrThrow({
          where: { spaceId },
        });
        expect(memory.content).toContain("Space memory");
        expect(await prisma.spaceKey.count({ where: { spaceId } })).toBe(1);
      } finally {
        await prisma.organization.delete({ where: { id: spaceId } });
      }
    }));

  it("opens sealed Code Mode records only for the originating message owner and thread", () =>
    runAsSystem("activity fixture", async () => {
      const task = { id: crypto.randomUUID(), ...scope, prompt: "test", status: "completed" };
      const run = await prisma.run.create({
        data: {
          ...scope,
          taskId: task.id,
          prompt: task.prompt,
          trigger: "user",
          status: "completed",
          leaseOwner: "worker",
          leaseFence: 2,
        },
      });
      const message = await createThreadMessage(prisma, {
        threadId,
        botId,
        role: "bot",
        runId: run.id,
        blocks: [{ kind: "text", text: "Test" }],
      });
      const item = {
        source: "return 123",
        replay: false,
        calls: [],
        durationMs: 7,
        inputBytes: 0,
        outputBytes: 3,
        outcome: "returned",
      };
      await codeModeRecorder(prisma, run, "worker", 1)(item);
      expect(await readCodeModeActivity(prisma, scope, message.id, threadId)).toEqual([]);
      await codeModeRecorder(prisma, run, "worker", 2)(item);
      expect(
        (await raw.query('SELECT "codeModeActivity" FROM runs WHERE "taskId"=$1', [task.id]))
          .rows[0].codeModeActivity,
      ).toMatch(/^rkz1:/);
      expect(await readCodeModeActivity(prisma, scope, message.id, threadId)).toEqual([item]);
      expect(
        await readCodeModeActivity(prisma, { ...scope, userId: "other" }, message.id, threadId),
      ).toEqual([]);
      expect(await readCodeModeActivity(prisma, scope, message.id, "other")).toEqual([]);
      await prisma.run.update({ where: { taskId: task.id }, data: { createdAt: new Date(0) } });
      expect(await readCodeModeActivity(prisma, scope, message.id, threadId)).toEqual([]);
      await createChatHistoryPruner(prisma, null)();
      expect(
        (
          await prisma.run.findUniqueOrThrow({
            where: { taskId: task.id },
            select: { codeModeActivity: true },
          })
        ).codeModeActivity,
      ).toBeNull();
    }));

  it("seals saved scripts on completion and only opens them for explicit run lookups", () =>
    runAsSystem("routine fixture", async () => {
      const task = { id: crypto.randomUUID(), ...scope, prompt: "daily", status: "running" };
      const run = await prisma.run.create({
        data: {
          ...scope,
          taskId: task.id,
          prompt: task.prompt,
          trigger: "routine",
          status: "completed",
        },
      });
      const routineScript = JSON.stringify({ code: "return 'fixture'" });
      await prisma.run.updateMany({
        where: { taskId: task.id, threadId, botId },
        data: { status: "completed", routineScript },
      });
      expect(
        (await raw.query('SELECT "routineScript" FROM runs WHERE "taskId" = $1', [task.id])).rows[0]
          .routineScript,
      ).toMatch(/^rkz1:/);
      expect(await prisma.run.findUnique({ where: { taskId: task.id } })).not.toHaveProperty(
        "routineScript",
      );
      const previous = await prisma.run.findFirst({
        where: { id: run.id },
        select: { routineScript: true },
      });
      expect(previous?.routineScript).toBe(routineScript);
    }));

  it("claims steering from sealed message blocks without a second copy of the text", () =>
    runAsSystem("test fixture", async () => {
      const lease = { leaseOwner: "worker", leaseFence: 1 };
      const run = await prisma.run.create({
        data: {
          ...scope,
          ...lease,
          prompt: "work",
          trigger: "message",
          status: "running",
        },
      });
      const text = "Steer toward KESTREL-225";
      const message = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text }],
      });
      const steering = await prisma.steeringMessage.create({
        data: { messageId: message.id, botId, userId, runId: run.id },
      });
      expect(await rawBlocks(message.id)).not.toContain(text);
      expect(
        await claimSteering(prisma, { ...lease, threadId, botId, runId: run.id, seenIds: [] }),
      ).toMatchObject([{ id: steering.id, text }]);
      await prisma.run.update({ where: { id: run.id }, data: { status: "completed" } });
    }));

  it("migrates outbound bodies without changing retry age and authenticates the destination", () =>
    runAsSystem("test fixture", async () => {
      const off = client([masterA], { encryptContent: false }).prisma;
      const data = {
        idempotencyKey: `dm-${suffix}`,
        kind: "dm",
        identityId: "unlinked",
        body: "private note",
      };
      const { id, updatedAt } = await off.messagingOutbound.create({ data });
      const stored = async () =>
        (await raw.query("SELECT body FROM messaging_outbound WHERE id = $1", [id])).rows[0]
          .body as string;
      const pending = async () =>
        (await contentEncryptionStatus(prisma)).tables.find(
          (t) => t.table === "messaging_outbound",
        )!.plaintext;
      expect(await pending()).toBeGreaterThan(0);
      await migrateContent(prisma, { mode: "encrypt", dryRun: true });
      expect(await stored()).toBe(data.body);
      await migrateContent(prisma, { mode: "encrypt" });
      expect(await stored()).toMatch(/^rkz1:/);
      expect(await pending()).toBe(0);
      expect(
        await off.messagingOutbound.findUnique({
          where: { id },
          select: { body: true, updatedAt: true },
        }),
      ).toEqual({ body: data.body, updatedAt });
      await raw.query('UPDATE messaging_outbound SET "identityId" = $1 WHERE id = $2', [
        "different",
        id,
      ]);
      await expect(prisma.messagingOutbound.findUnique({ where: { id } })).rejects.toThrow(
        ContentDecryptionError,
      );
      await expect(migrateContent(prisma, { mode: "encrypt", dryRun: true })).rejects.toThrow(
        ContentDecryptionError,
      );
      await raw.query('UPDATE messaging_outbound SET "identityId" = $1 WHERE id = $2', [
        data.identityId,
        id,
      ]);
      await migrateContent(prisma, { mode: "decrypt" });
      expect(await stored()).toBe(data.body);
      await prisma.messagingOutbound.delete({ where: { id } });
    }));

  it("seals batched receipts, same-transaction edits and broadcast inserts", () =>
    runAsSystem("test fixture", async () => {
      await migrateContent(prisma, { mode: "encrypt" });
      const idempotencyKey = `broadcast-${suffix}`;
      const dm = await prisma.$transaction(async (tx) => {
        const [row] = await tx.messagingOutbound.createManyAndReturn({
          data: [
            { idempotencyKey: `stop-${suffix}`, kind: "dm", identityId: "sender", body: "waiting" },
          ],
          select: { id: true },
        });
        return tx.messagingOutbound.update({ where: { id: row!.id }, data: { body: "stopped" } });
      });
      expect(dm.body).toBe("stopped");
      const broadcast = (body: string) =>
        prisma.messagingOutbound.upsert({
          where: { idempotencyKey },
          create: { idempotencyKey, kind: "team", threadId: "provider:channel", body },
          update: { status: "sent" },
        });
      const team = await broadcast("announcement");
      expect((await broadcast("duplicate")).body).toBe("announcement");
      const ids = [dm.id, team.id];
      const stored = await raw.query("SELECT body FROM messaging_outbound WHERE id = ANY($1)", [
        ids,
      ]);
      expect(stored.rows).toEqual([
        { body: expect.stringMatching(/^rkz1:/) },
        { body: expect.stringMatching(/^rkz1:/) },
      ]);
      await prisma.messagingOutbound.deleteMany({ where: { id: { in: ids } } });
    }));

  it("round-trips message blocks and keeps structural filters working", () =>
    runAsSystem("test fixture", async () => {
      const blocks: MessageBlock[] = [
        { kind: "text", text: "The launch codeword is MARIGOLD" },
        {
          kind: "channel_message",
          provider: "slack",
          channelId: "channel-1",
          fromAddress: "u1",
          fromLabel: "Grace",
          text: "Ship on Friday",
        },
      ];
      const message = await createThreadMessage(prisma, { threadId, role: "user", blocks });
      expect(message.blocks).toEqual(blocks);
      const stored = await rawBlocks(message.id);
      expect(stored).not.toContain("MARIGOLD");
      expect(stored).not.toContain("Friday");
      expect(stored).toContain("rkz1:");
      const found = await prisma.message.findMany({
        where: {
          threadId,
          blocks: { array_contains: [{ kind: "channel_message", channelId: "channel-1" }] },
        },
        select: { blocks: true },
      });
      expect(found).toEqual([{ blocks }]);
      const nested = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { messages: { select: { blocks: true }, where: { id: message.id } } },
      });
      expect(nested?.messages).toEqual([{ blocks }]);
    }));

  it("rejects ciphertext moved to another row", () =>
    runAsSystem("test fixture", async () => {
      const source = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "secret one" }],
      });
      const target = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "secret two" }],
      });
      await raw.query(
        `UPDATE messages SET blocks = (SELECT blocks FROM messages WHERE id = $1) WHERE id = $2`,
        [source.id, target.id],
      );
      await expect(prisma.message.findUnique({ where: { id: target.id } })).rejects.toBeInstanceOf(
        ContentDecryptionError,
      );
      await prisma.message.delete({ where: { id: target.id }, select: { id: true } });
    }));

  it("rejects a message moved to another thread, including through raw reads", () =>
    runAsSystem("test fixture", async () => {
      const message = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "victim text" }],
      });
      const otherBot = `enc-bot-moved-${suffix}`;
      await prisma.bot.create({
        data: { id: otherBot, spaceId, userId, name: "Moe", color: "ink" },
      });
      const other = await prisma.thread.create({ data: { spaceId, userId, botId: otherBot } });
      await raw.query(`UPDATE messages SET "threadId" = $1, seq = 99999 WHERE id = $2`, [
        other.id,
        message.id,
      ]);
      const fresh = client();
      await expect(
        fresh.prisma.message.findUnique({ where: { id: message.id }, select: { blocks: true } }),
      ).rejects.toBeInstanceOf(ContentDecryptionError);
      const rows = (
        await raw.query(`SELECT id, "threadId", blocks FROM messages WHERE id = $1`, [message.id])
      ).rows;
      await expect(
        contentEncryptionOf(fresh.prisma)!.openRows("Message", rows),
      ).rejects.toBeInstanceOf(ContentDecryptionError);
      await raw.query(`DELETE FROM messages WHERE id = $1`, [message.id]);
    }));

  it("finds an encrypted message by its attachment's name without storing the name in plaintext", () =>
    runAsSystem("test fixture", async () => {
      const message = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [
          {
            kind: "file",
            artifactId: `enc-art-${suffix}`,
            name: "harbor-survey.pdf",
            mimeType: "application/pdf",
            size: 10,
          },
        ],
      });
      expect(await rawBlocks(message.id)).not.toContain("harbor");
      const found = await searchHistory(prisma, scope, { query: "harbor survey" });
      expect(found.messages.map((m) => m.messageId)).toEqual([message.id]);
      await prisma.message.delete({ where: { id: message.id }, select: { id: true } });
    }));

  it("finds an encrypted money card by a name or figure on it, only in its own chat", () =>
    runAsSystem("test fixture", async () => {
      const block: MessageBlock = {
        kind: "money",
        currency: "USD",
        card: { type: "balances", accounts: [{ name: "Heron Savings", amount: 731.45 }] },
      };
      const message = await createThreadMessage(prisma, {
        threadId,
        role: "bot",
        botId,
        blocks: [{ ...block, lines: moneyTextLines(block) }],
      });
      const otherBot = `enc-bot-money-${suffix}`;
      await prisma.bot.create({
        data: { id: otherBot, spaceId, userId, name: "Ivo", color: "ink" },
      });
      const other = await prisma.thread.create({ data: { spaceId, userId, botId: otherBot } });
      const elsewhere = { spaceId, userId, threadId: other.id, botId: otherBot };
      expect(await rawBlocks(message.id)).not.toMatch(/heron|731/i);
      for (const query of ["heron", "731.45"]) {
        const found = await searchHistory(prisma, scope, { query });
        expect(found.messages).toEqual([
          expect.objectContaining({
            messageId: message.id,
            text: "Balances: $731.45\nHeron Savings: $731.45",
          }),
        ]);
        expect((await searchHistory(prisma, elsewhere, { query })).messages).toEqual([]);
      }
      await prisma.message.delete({ where: { id: message.id }, select: { id: true } });
    }));

  it("keeps a reply's tool history encrypted, out of ordinary reads and out of search", () =>
    runAsSystem("test fixture", async () => {
      const blocks = [
        {
          kind: "steps",
          steps: [
            {
              label: "Shell",
              tool: "shell",
              count: 1,
              calls: [{ arguments: '{"command":"cat ledger"}', result: "OSPREY-TOTAL 4410" }],
            },
          ],
        },
        { kind: "text", text: "Checked the ledger." },
      ] as MessageBlock[];
      const message = await createThreadMessage(prisma, { threadId, role: "bot", botId, blocks });
      expect(message).not.toHaveProperty("toolHistory");
      const {
        rows: [stored],
      } = await raw.query<{ blocks: string; toolHistory: string }>(
        `SELECT blocks::text AS blocks, "toolHistory" FROM messages WHERE id = $1`,
        [message.id],
      );
      expect(stored!.blocks).not.toContain("OSPREY");
      expect(stored!.toolHistory).not.toContain("OSPREY");
      expect(stored!.toolHistory).toContain("rkz1:");
      // Reads leave it out, nested ones too, unless they ask for it.
      expect(await prisma.message.findUnique({ where: { id: message.id } })).not.toHaveProperty(
        "toolHistory",
      );
      const nested = await prisma.thread.findUnique({
        where: { id: threadId },
        include: { messages: { where: { id: message.id } } },
      });
      expect(nested?.messages[0]).not.toHaveProperty("toolHistory");
      const selected = await prisma.message.findUnique({
        where: { id: message.id },
        select: { toolHistory: true },
      });
      expect(JSON.parse(selected!.toolHistory!).steps[0].calls[0].result).toBe("OSPREY-TOTAL 4410");
      expect((await searchHistory(prisma, scope, { query: "osprey" })).messages).toEqual([]);
      await prisma.message.delete({ where: { id: message.id }, select: { id: true } });
    }));

  it("reads and searches plaintext rows next to encrypted ones, then migrates them", () =>
    runAsSystem("test fixture", async () => {
      const plaintextId = `enc-plain-${suffix}`;
      await raw.query(
        `INSERT INTO messages (id, "threadId", seq, role, blocks) VALUES ($1, $2, 9000, 'user', $3::jsonb)`,
        [
          plaintextId,
          threadId,
          JSON.stringify([{ kind: "text", text: "legacy note about pelicans" }]),
        ],
      );
      await createThreadMessage(prisma, {
        threadId,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text: "fresh note about pelicans" }],
      });
      const read = await prisma.message.findUnique({ where: { id: plaintextId } });
      expect(read?.blocks).toEqual([{ kind: "text", text: "legacy note about pelicans" }]);

      const texts = async () =>
        (await searchHistory(prisma, scope, { query: "pelicans" })).messages
          .map((m) => m.text)
          .sort();
      expect(await texts()).toEqual(["fresh note about pelicans", "legacy note about pelicans"]);

      const before = await contentEncryptionStatus(prisma);
      expect(before.tables.find((t) => t.table === "messages")!.plaintext).toBeGreaterThan(0);
      await migrateContent(prisma, { mode: "encrypt" });
      expect(await rawBlocks(plaintextId)).not.toContain("pelicans");
      expect(await texts()).toEqual(["fresh note about pelicans", "legacy note about pelicans"]);
      // Status is database-wide, and suites running alongside may write plaintext
      // with encryption off, so check this suite's rows directly.
      const left = await raw.query(
        `SELECT count(*)::int AS n FROM messages m WHERE m."threadId" = $1 AND COALESCE(cardinality(m."searchTokens"), 0) = 0`,
        [threadId],
      );
      expect(left.rows[0].n).toBe(0);
      // Variants across the user's chats verify each query against the decrypted text.
      const variants = await searchHistory(
        prisma,
        { ...scope, allowMyChats: true },
        { scope: "my_chats", queries: ["legacy pelicans", "fresh note"] },
      );
      expect(
        variants.messages.map((m) => [m.text, m.matchedQueryIndexes, m.threadId]).sort(),
      ).toEqual([
        ["fresh note about pelicans", [1], threadId],
        ["legacy note about pelicans", [0], threadId],
      ]);

      const excerpt = await readHistory(prisma, scope, { messageId: plaintextId, limit: 1 });
      expect(excerpt.messages[0]!.text).toBe("legacy note about pelicans");
    }));

  it("leaves a sealed row alone when a column holds nothing, and still seals plaintext beside it", () =>
    runAsSystem("test fixture", async () => {
      const meeting = (transcript: string | null) => ({
        spaceId,
        botId,
        userId,
        provider: "emulator",
        platform: "google_meet",
        status: "ready",
        meetingUrl: "https://meet.example.test/abc",
        transcript,
        expiresAt: new Date(Date.now() + 60_000),
      });
      const sealed = await prisma.meetingSession.create({
        data: meeting("[]"),
        select: { id: true },
      });
      const plain = await prisma.meetingSession.create({
        data: meeting(null),
        select: { id: true },
      });
      await raw.query(`UPDATE meeting_sessions SET transcript = '[]' WHERE id = $1`, [plain.id]);
      const stored = async (id: string) =>
        (
          await raw.query(
            `SELECT "meetingUrl", transcript, attendees FROM meeting_sessions WHERE id = $1`,
            [id],
          )
        ).rows[0];
      const before = await stored(sealed.id);
      expect(before.attendees).toBeNull();
      await migrateContent(prisma, { mode: "encrypt" });
      expect(await stored(sealed.id)).toEqual(before);
      expect((await stored(plain.id)).transcript).toMatch(/^rkz1:/);
      await prisma.meetingSession.deleteMany({ where: { id: { in: [sealed.id, plain.id] } } });
    }));

  it("migrates tool history written with encryption off, and writes it back for a rollback", () =>
    runAsSystem("test fixture", async () => {
      const id = `enc-tools-plain-${suffix}`;
      const history = JSON.stringify({
        steps: [{ tool: "shell", calls: [{ arguments: "{}", result: "HERON-LEDGER 77" }] }],
      });
      // As a release with encryption off stores it.
      await raw.query(
        `INSERT INTO messages (id, "threadId", seq, role, blocks, "toolHistory") VALUES ($1, $2, 9100, 'bot', '[]'::jsonb, $3)`,
        [id, threadId, history],
      );
      const status = await contentEncryptionStatus(prisma);
      expect(
        status.tables.find((t) => t.table === "messages.toolHistory")!.plaintext,
      ).toBeGreaterThan(0);
      const stored = async () =>
        (
          await raw.query<{ toolHistory: string }>(
            `SELECT "toolHistory" FROM messages WHERE id = $1`,
            [id],
          )
        ).rows[0]!.toolHistory;
      await migrateContent(prisma, { mode: "encrypt" });
      expect(await stored()).not.toContain("HERON");
      expect(await stored()).toMatch(/^rkz1:/);
      const read = await prisma.message.findUnique({
        where: { id },
        select: { toolHistory: true },
      });
      expect(read?.toolHistory).toBe(history);
      await migrateContent(prisma, { mode: "decrypt" });
      expect(await stored()).toBe(history);
      await migrateContent(prisma, { mode: "encrypt" });
      await prisma.message.delete({ where: { id }, select: { id: true } });
    }));

  it("seals a reply's quotes and keeps the reply findable by its comments", () =>
    runAsSystem("test fixture", async () => {
      const replyQuotes = [{ messageId: `enc-q-${suffix}`, quote: "WISTERIA", comment: "Gentian" }];
      const message = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "Gentian" }],
        replyQuote: "WISTERIA",
        replyQuotes,
      });
      const {
        rows: [stored],
      } = await raw.query<{ quotes: string }>(
        `SELECT "replyQuotes"::text AS quotes FROM messages WHERE id = $1`,
        [message.id],
      );
      expect(stored!.quotes).not.toMatch(/WISTERIA|Gentian/);
      const read = await prisma.message.findUniqueOrThrow({
        where: { id: message.id },
        select: { replyQuotes: true },
      });
      expect(read.replyQuotes).toEqual(replyQuotes);
      const found = await searchHistory(prisma, scope, { query: "gentian" });
      expect(found.messages.map((m) => m.messageId)).toEqual([message.id]);
      await prisma.message.delete({ where: { id: message.id }, select: { id: true } });
    }));

  it("migrates a reply's quotes written with encryption off together with its blocks", () =>
    runAsSystem("test fixture", async () => {
      const id = `enc-quotes-plain-${suffix}`;
      const replyQuotes = [{ messageId: `enc-q-${suffix}`, quote: "LARKSPUR passage" }];
      await raw.query(
        `INSERT INTO messages (id, "threadId", seq, role, blocks, "replyQuotes") VALUES ($1, $2, 9200, 'user', $3::jsonb, $4::jsonb)`,
        [
          id,
          threadId,
          JSON.stringify([{ kind: "text", text: "About the cormorants" }]),
          JSON.stringify(replyQuotes),
        ],
      );
      const stored = async () =>
        (
          await raw.query<{ quotes: string }>(
            `SELECT "replyQuotes"::text AS quotes FROM messages WHERE id = $1`,
            [id],
          )
        ).rows[0]!.quotes;
      await migrateContent(prisma, { mode: "encrypt" });
      expect(await stored()).not.toContain("LARKSPUR");
      const found = await searchHistory(prisma, scope, { query: "cormorants" });
      expect(found.messages.map((m) => m.messageId)).toEqual([id]);
      await migrateContent(prisma, { mode: "decrypt" });
      expect(JSON.parse(await stored())).toEqual(replyQuotes);
      await migrateContent(prisma, { mode: "encrypt" });
      await prisma.message.delete({ where: { id }, select: { id: true } });
    }));

  it("opens an unchanged task ciphertext after its move to a differently identified run", () =>
    runAsSystem("test fixture", async () => {
      const taskId = crypto.randomUUID();
      const id = crypto.randomUUID();
      const key = await contentEncryptionOf(prisma)!.ring.current(spaceId);
      const prompt = encryptText(
        key,
        { table: "tasks", column: "prompt", rowId: taskId, owner: threadId },
        "Original instructions",
      );
      await raw.query(
        `INSERT INTO runs (id, "taskId", trigger, "spaceId", "botId", "threadId", "userId", prompt, status, "updatedAt")
         VALUES ($1, $2, 'user', $3, $4, $5, $6, $7, 'queued', now())`,
        [id, taskId, spaceId, botId, threadId, userId, prompt],
      );
      await expect(
        prisma.run.findUniqueOrThrow({ where: { taskId }, select: { id: true, prompt: true } }),
      ).resolves.toEqual({ id, prompt: "Original instructions" });
      await prisma.run.delete({ where: { id } });
    }));

  it("encrypts the text that starts a run, reads older plaintext and migrates it both ways", () =>
    runAsSystem("test fixture", async () => {
      const stored = async (id: string) =>
        (await raw.query<{ prompt: string }>(`SELECT prompt FROM runs WHERE "taskId" = $1`, [id]))
          .rows[0]!.prompt;
      const task = {
        id: crypto.randomUUID(),
        spaceId,
        botId,
        threadId,
        userId,
        prompt: "Log in with KESTREL-4471",
        status: "queued",
      };
      const created = await prisma.run.create({
        data: {
          ...scope,
          taskId: task.id,
          prompt: task.prompt,
          status: task.status,
          trigger: "user",
        },
      });
      expect(created).not.toHaveProperty("prompt");
      expect(await stored(task.id)).toMatch(/^rkz1:/);
      expect(await stored(task.id)).not.toContain("KESTREL");
      await prisma.run.update({
        where: { taskId: task.id },
        data: { prompt: "Answer: KESTREL-4472" },
        select: { id: true },
      });
      expect(await stored(task.id)).not.toContain("KESTREL");
      const nested = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { runs: { where: { taskId: task.id }, select: { prompt: true } } },
      });
      expect(nested?.runs).toEqual([{ prompt: "Answer: KESTREL-4472" }]);

      const legacy = `enc-task-plain-${suffix}`;
      // A plaintext prompt after the backfill.
      await raw.query(
        `INSERT INTO runs (id, "taskId", trigger, "spaceId", "botId", "threadId", "userId", prompt, status, "updatedAt")
         VALUES ($1, $1, 'user', $2, $3, $4, $5, 'Book the OSPREY table', 'queued', now())`,
        [legacy, spaceId, botId, threadId, userId],
      );
      const plaintext = async () =>
        (await contentEncryptionStatus(prisma)).tables.find((t) => t.table === "tasks")!.plaintext;
      expect(await plaintext()).toBeGreaterThan(0);
      expect(
        (await prisma.run.findUnique({ where: { taskId: legacy }, select: { prompt: true } }))
          ?.prompt,
      ).toBe("Book the OSPREY table");
      await migrateContent(prisma, { mode: "encrypt" });
      expect(await stored(legacy)).toMatch(/^rkz1:/);
      expect(await stored(legacy)).not.toContain("OSPREY");
      expect(
        (await prisma.run.findUnique({ where: { taskId: legacy }, select: { prompt: true } }))
          ?.prompt,
      ).toBe("Book the OSPREY table");
      await migrateContent(prisma, { mode: "decrypt" });
      expect(await stored(legacy)).toBe("Book the OSPREY table");
      expect(await stored(task.id)).toBe("Answer: KESTREL-4472");
      await migrateContent(prisma, { mode: "encrypt" });
      await prisma.run.deleteMany({ where: { taskId: { in: [task.id, legacy] } } });
    }));

  it("encrypts team chat text and voice notes and migrates both ways", () =>
    runAsSystem("test fixture", async () => {
      const stored = async (id: string) =>
        (
          await raw.query<{ content: string; updatedAt: Date; words: string | null }>(
            `SELECT content, "updatedAt", "voiceTranscripts"::text AS words
             FROM external_messages WHERE id = $1`,
            [id],
          )
        ).rows[0]!;
      const conversation = await prisma.externalConversation.create({
        data: {
          provider: "slack",
          workspaceId: `T-${suffix}`,
          externalKey: `C-${suffix}`,
          conversationId: `slack:C-${suffix}`,
          spaceId,
          botId,
          userId,
        },
      });
      const fields = {
        externalConversationId: conversation.id,
        senderId: "U-1",
        senderName: "Ada",
        content: "Private release notes",
        status: "observed",
      };
      const words = [
        {
          artifactId: "a-1",
          name: "voice.ogg",
          mimeType: "audio/ogg",
          size: 3,
          transcript: "Code HERON-881",
        },
      ];
      await migrateContent(prisma, { mode: "encrypt" });
      const message = await prisma.externalMessage.create({
        data: { ...fields, providerEventId: "Ev-1" },
      });
      await prisma.externalMessage.update({
        where: { id: message.id },
        data: { voiceTranscripts: words },
        select: { id: true },
      });
      const sealed = await stored(message.id);
      expect(sealed.content).toMatch(/^rkz1:/);
      expect(sealed.content).not.toContain(fields.content);
      expect(sealed.words).not.toContain("HERON");
      expect(
        await prisma.externalMessage.findUnique({
          where: { id: message.id },
          select: { voiceTranscripts: true },
        }),
      ).toEqual({
        voiceTranscripts: words,
      });
      const nested = await prisma.externalConversation.findUnique({
        where: { id: conversation.id },
        include: { messages: true },
      });
      expect(nested?.messages[0]).toMatchObject({
        content: fields.content,
        voiceTranscripts: words,
      });
      const off = client([masterA], { encryptContent: false }).prisma;
      const textOnly = await off.externalMessage.create({
        data: { ...fields, providerEventId: "Ev-3", content: "Text only" },
      });
      const original = await stored(textOnly.id);
      expect(original.content).toBe("Text only");
      expect(
        await off.externalMessage.findUnique({
          where: { id: message.id },
          select: { content: true },
        }),
      ).toEqual({ content: fields.content });

      const legacy = `enc-external-plain-${suffix}`;
      // A plaintext prompt after the backfill.
      await raw.query(
        `INSERT INTO external_messages (id, "externalConversationId", "providerEventId", "senderId",
           "senderName", content, status, "voiceTranscripts", "updatedAt")
         VALUES ($1, $2, 'Ev-2', 'U-1', 'Ada', 'Earlier message', 'running', $3::jsonb, now())`,
        [legacy, conversation.id, JSON.stringify(words)],
      );
      const plaintext = async (table: string) =>
        (await contentEncryptionStatus(prisma)).tables.find((t) => t.table === table)!.plaintext;
      expect(await plaintext("external_messages.content")).toBeGreaterThanOrEqual(2);
      expect(await plaintext("external_messages.voiceTranscripts")).toBeGreaterThan(0);
      await migrateContent(prisma, { mode: "encrypt" });
      expect(await plaintext("external_messages.content")).toBe(0);
      expect(await stored(textOnly.id)).toMatchObject({
        content: expect.stringMatching(/^rkz1:/),
        updatedAt: original.updatedAt,
        words: null,
      });
      expect(await stored(legacy)).toMatchObject({
        content: expect.stringMatching(/^rkz1:/),
        words: expect.not.stringContaining("HERON"),
      });
      expect(await plaintext("external_messages.voiceTranscripts")).toBe(0);
      expect(
        await prisma.externalMessage.findUnique({
          where: { id: legacy },
          select: { voiceTranscripts: true },
        }),
      ).toEqual({ voiceTranscripts: words });
      await migrateContent(prisma, { mode: "decrypt" });
      const opened = await stored(legacy);
      expect(opened.content).toBe("Earlier message");
      expect((await stored(textOnly.id)).content).toBe("Text only");
      expect(JSON.parse(opened.words!)).toEqual(words);
      await migrateContent(prisma, { mode: "encrypt" });
      await prisma.externalConversation.delete({ where: { id: conversation.id } });
    }));

  it("encrypts memory, revisions, event payloads and thread summaries", () =>
    runAsSystem("test fixture", async () => {
      const doc = await prisma.memoryDocument.create({
        data: {
          spaceId,
          userId,
          scope: "user",
          path: `notes-${suffix}.md`,
          content: "Allergic to kiwi",
        },
      });
      await prisma.memoryRevision.create({
        data: { documentId: doc.id, revision: 1, content: "Allergic to kiwi" },
      });
      const updated = await prisma.memoryDocument.update({
        where: { id: doc.id },
        data: { content: "Allergic to kiwi and figs", revision: 2 },
      });
      expect(updated.content).toBe("Allergic to kiwi and figs");
      const stored = await raw.query(
        `SELECT d.content AS doc, r.content AS rev FROM memory_documents d JOIN memory_revisions r ON r."documentId" = d.id WHERE d.id = $1`,
        [doc.id],
      );
      expect(JSON.stringify(stored.rows)).not.toContain("kiwi");
      expect(
        (
          await prisma.memoryDocument.findUnique({
            where: { id: doc.id },
            include: { revisions: true },
          })
        )?.revisions[0]?.content,
      ).toBe("Allergic to kiwi");

      const event = await prisma.$transaction((tx) =>
        appendEventInTransaction(tx, {
          spaceId,
          threadId,
          botId,
          type: "thread.message.created",
          payload: {
            messageId: "m-1",
            notice: "stuck",
            blocks: [{ kind: "text", text: "quokka" }],
          },
        }),
      );
      expect(
        JSON.stringify(
          (await raw.query(`SELECT payload FROM events WHERE id = $1`, [event.id])).rows,
        ),
      ).not.toContain("quokka");
      const byPath = await prisma.event.findMany({
        where: { threadId, payload: { path: ["notice"], equals: "stuck" } },
      });
      expect(byPath.map((row) => row.payload)).toEqual([
        { messageId: "m-1", notice: "stuck", blocks: [{ kind: "text", text: "quokka" }] },
      ]);

      await prisma.thread.update({
        where: { id: threadId },
        data: { historyCompactionSummary: "They discussed the wombat budget" },
      });
      expect(
        (
          await raw.query(`SELECT "historyCompactionSummary" AS s FROM threads WHERE id = $1`, [
            threadId,
          ])
        ).rows[0].s,
      ).toMatch(/^rkz1:/);
      expect(
        (await prisma.thread.findUnique({ where: { id: threadId } }))?.historyCompactionSummary,
      ).toBe("They discussed the wombat budget");
    }));

  it("creates a thread and its first message in one transaction", () =>
    runAsSystem("test fixture", async () => {
      const otherBot = `enc-bot-2-${suffix}`;
      await prisma.bot.create({
        data: { id: otherBot, spaceId, userId, name: "Lin", color: "ink" },
      });
      const message = await prisma.$transaction(async (tx) => {
        const thread = await tx.thread.create({ data: { spaceId, userId, botId: otherBot } });
        return createThreadMessageInTransaction(tx, {
          threadId: thread.id,
          role: "user",
          blocks: [{ kind: "text", text: "first words" }],
        });
      });
      expect(await rawBlocks(message.id)).not.toContain("first words");
    }));

  // An id-only projection of a freshly created parent thread must still teach
  // the key ring the thread's space/owner, otherwise sealing an attachment
  // message in the same transaction fails with "Cannot resolve the space for
  // threads row" (#8492). The internal context columns are read for the ring and
  // stripped from the caller's result.
  it("remembers a parent thread created with an id-only select before a child write (#8492)", () =>
    runAsSystem("test fixture", async () => {
      const attachedName = `quarterly-brief-${suffix}.pdf`;
      const message = await prisma.$transaction(async (tx) => {
        const thread = await tx.thread.create({
          data: { spaceId, userId, helperBotId: botId },
          select: { id: true },
        });
        expect(Object.keys(thread).sort()).toEqual(["id"]);
        return createThreadMessageInTransaction(tx, {
          threadId: thread.id,
          role: "user",
          authorUserId: userId,
          botId,
          blocks: [
            {
              kind: "file",
              artifactId: `art-${suffix}`,
              name: attachedName,
              mimeType: "application/pdf",
              size: 2048,
            },
          ],
        });
      });
      expect(await rawBlocks(message.id)).not.toContain(attachedName);
    }));

  it("rejects nested writes that would store plaintext", () =>
    runAsSystem("test fixture", async () => {
      await expect(
        prisma.thread.create({
          data: {
            spaceId,
            userId,
            messages: { create: { seq: 0, role: "user", blocks: [{ kind: "text", text: "x" }] } },
          },
        }),
      ).rejects.toThrow(/nested write/);
    }));

  it("encrypts bot inbox mail, migrates plaintext mail and writes it back for a rollback", () =>
    runAsSystem("test fixture", async () => {
      const mail = await prisma.botEmailMessage.create({
        data: {
          spaceId,
          botId,
          key: `enc-mail-${suffix}`,
          fromAddress: "grace@harbor.test",
          // A sender's name that looks like ciphertext.
          fromName: "rkz1:missing:Grace",
          verified: true,
          subject: "Ocelot sighting",
          text: "Seen near the ocelot pens",
        },
      });
      expect(mail).toMatchObject({ fromAddress: "grace@harbor.test", subject: "Ocelot sighting" });
      const legacy = `enc-mail-plain-${suffix}`;
      await raw.query(
        `INSERT INTO bot_email_messages (id, "spaceId", "botId", key, "references", "fromAddress", "fromName", verified, "to", cc, subject, text)
         VALUES ($1, $2, $3, $1, '{}', 'old@harbor.test', 'Old', true, '{}', '{}', 'Legacy ocelot', 'Plain ocelot text')`,
        [legacy, spaceId, botId],
      );
      const stored = async () =>
        (
          await raw.query(
            `SELECT "fromAddress", "fromName", subject, text, "searchTokens" AS tokens FROM bot_email_messages WHERE "botId" = $1`,
            [botId],
          )
        ).rows as Array<Record<string, unknown> & { tokens: number[] | null }>;
      expect((await stored()).find((row) => row.subject === "Legacy ocelot")?.tokens).toBeNull();

      await migrateContent(prisma, { mode: "encrypt" });
      const sealed = await stored();
      expect(JSON.stringify(sealed)).not.toMatch(/ocelot|harbor|Grace/i);
      expect(sealed.every((row) => row.tokens?.length)).toBe(true);
      const read = await prisma.botEmailMessage.findMany({
        where: { botId },
        orderBy: { key: "asc" },
        select: { fromAddress: true, subject: true, text: true },
      });
      expect(read).toEqual([
        {
          fromAddress: "grace@harbor.test",
          subject: "Ocelot sighting",
          text: "Seen near the ocelot pens",
        },
        { fromAddress: "old@harbor.test", subject: "Legacy ocelot", text: "Plain ocelot text" },
      ]);

      await migrateContent(prisma, { mode: "decrypt" });
      const plain = await stored();
      expect(plain.map((row) => row.subject).sort()).toEqual(["Legacy ocelot", "Ocelot sighting"]);
      expect(plain.every((row) => row.tokens === null)).toBe(true);
      expect(plain.map((row) => row.fromName)).toContain("\u200brkz1:missing:Grace");
      await expect(prisma.botEmailMessage.findMany({ where: { botId } })).resolves.toHaveLength(2);
      await migrateContent(prisma, { mode: "encrypt" });
    }));

  it("skips a sealed row whose nullable column is empty when the migration reruns", () =>
    runAsSystem("test fixture", async () => {
      await prisma.phoneCall.create({
        data: {
          id: `enc-call-${suffix}`,
          spaceId,
          userId,
          botId,
          threadId,
          runId: `enc-call-run-${suffix}`,
          provider: "test",
          toNumber: "+15550100",
          toLabel: "Front desk",
          goal: "Book a table",
          outcome: null,
          status: "queued",
          streamTokenHash: "hash",
          maxSeconds: 60,
        },
      });
      await migrateContent(prisma, { mode: "encrypt" });
      const again = await migrateContent(prisma, { mode: "encrypt" });
      expect(again.filter((progress) => progress.table === "phone_calls")).toEqual([
        expect.objectContaining({ updated: 0 }),
        expect.objectContaining({ updated: 0 }),
      ]);
    }));

  it("re-wraps space keys under a new master key and re-encrypts content", () =>
    runAsSystem("test fixture", async () => {
      const message = await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "rotation survives axolotls" }],
      });
      const rotating = client([masterB, masterA]);
      const keys = contentEncryptionOf(rotating.prisma)!.ring;
      expect(await rewrapSpaceKeys(rotating.prisma, keys)).toMatchObject({
        rewrapped: expect.any(Number),
      });
      const masters = await raw.query(
        `SELECT DISTINCT "masterKeyId" FROM space_keys WHERE "spaceId" = $1`,
        [spaceId],
      );
      expect(masters.rows).toEqual([{ masterKeyId: "test-b" }]);

      const onlyB = client([masterB]);
      expect(
        (await onlyB.prisma.message.findUnique({ where: { id: message.id } }))?.blocks,
      ).toEqual([{ kind: "text", text: "rotation survives axolotls" }]);
      const onlyA = client([masterA]);
      await expect(onlyA.prisma.message.findUnique({ where: { id: message.id } })).rejects.toThrow(
        /Master key test-b is not configured/,
      );

      const before = (await rawBlocks(message.id)).match(/rkz1:([^:]+):/)![1];
      await rotateSpaceDataKeys(onlyB.prisma, contentEncryptionOf(onlyB.prisma)!.ring);
      await migrateContent(onlyB.prisma, { mode: "reencrypt" });
      const afterKey = (await rawBlocks(message.id)).match(/rkz1:([^:]+):/)![1];
      expect(afterKey).not.toBe(before);
      const versions = await raw.query(
        `SELECT count(*)::int AS n FROM space_keys WHERE "spaceId" = $1`,
        [spaceId],
      );
      expect(versions.rows[0].n).toBe(2);
      const search = await searchHistory(onlyB.prisma, scope, { query: "axolotls" });
      expect(search.messages.map((m) => m.messageId)).toEqual([message.id]);
    }));

  it("writes plaintext back for a rollback", () =>
    runAsSystem("test fixture", async () => {
      const db = client([masterB]);
      await migrateContent(db.prisma, { mode: "decrypt" });
      const stored = await raw.query(
        `SELECT count(*)::int AS n FROM messages WHERE "threadId" = $1 AND blocks::text LIKE '%rkz1:%'`,
        [threadId],
      );
      expect(stored.rows[0].n).toBe(0);
      expect(await rawBlocks(`enc-plain-${suffix}`)).toContain("pelicans");
      await migrateContent(db.prisma, { mode: "encrypt" });
    }));

  it("destroys a space's keys when the space is deleted", () =>
    runAsSystem("test fixture", async () => {
      const doomed = `enc-doomed-${suffix}`;
      await prisma.space.create({ data: { id: doomed, organizationId, name: "Doomed" } });
      await prisma.memoryDocument.create({
        data: { spaceId: doomed, userId, scope: "user", path: "MEMORY.md", content: "gone soon" },
      });
      const count = async () =>
        (
          await raw.query(`SELECT count(*)::int AS n FROM space_keys WHERE "spaceId" = $1`, [
            doomed,
          ])
        ).rows[0].n;
      expect(await count()).toBe(1);
      await prisma.space.delete({ where: { id: doomed } });
      expect(await count()).toBe(0);
    }));

  it("leaves no vault key behind for a member or Space deleted while it is created", () =>
    runAsSystem("test fixture", async () => {
      const ring = contentEncryptionOf(prisma)!.ring;
      const goneSpace = `enc-gone-space-${suffix}`;
      const goneUser = `enc-gone-user-${suffix}`;
      await prisma.space.create({ data: { id: goneSpace, organizationId, name: "Gone" } });
      await prisma.user.create({
        data: {
          id: goneUser,
          name: "Gone",
          email: `${goneUser}@rakazo.test`,
          emailVerified: false,
        },
      });
      const keys = async (scope: string) =>
        (await raw.query(`SELECT count(*)::int AS n FROM space_keys WHERE "spaceId" = $1`, [scope]))
          .rows[0].n;
      const waitingOnLock = async () =>
        (
          await raw.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND query LIKE '%INSERT INTO space_keys%'`,
          )
        ).rows[0].n > 0;
      const deletions: Array<[string, (tx: Prisma.TransactionClient) => Promise<unknown>]> = [
        [`vault:${goneSpace}`, (tx) => tx.space.delete({ where: { id: goneSpace } })],
        [`user:${goneUser}`, (tx) => tx.user.delete({ where: { id: goneUser } })],
      ];
      for (const [scope, remove] of deletions) {
        let created: Promise<string> = Promise.resolve("not started");
        // The deletion has run its key-shredding trigger but not committed when the key is
        // created. It commits once the key is in, or once creating it waits on the owner.
        await prisma.$transaction(
          async (tx) => {
            await remove(tx);
            created = ring.current(scope).then(
              () => "created",
              () => "refused",
            );
            for (let tries = 0; tries < 100; tries++) {
              if (await Promise.race([created.then(() => true), waitingOnLock()])) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          },
          { timeout: 15_000 },
        );
        expect(await keys(scope)).toBe(0);
        expect(await created).toBe("refused");
      }
    }));

  // Its own space, so key counts and searches see only these rows. Global steps
  // (migrate) run here, where every master key this file uses is configured.
  describe("with CONTENT_ENCRYPTION switched", () => {
    const switchSpaceId = `enc-switch-space-${suffix}`;
    const switchBotId = `enc-switch-bot-${suffix}`;
    const switchThreadId = `enc-switch-thread-${suffix}`;
    const scope = { spaceId: switchSpaceId, userId, threadId: switchThreadId, botId: switchBotId };
    let on: ReturnType<typeof createDb>;
    let off: ReturnType<typeof createDb>;

    beforeAll(() =>
      runAsSystem("test fixture", async () => {
        on = client([masterB, masterA], { encryptContent: true });
        off = client([masterB, masterA], { encryptContent: false });
        await prisma.space.create({ data: { id: switchSpaceId, organizationId, name: "Switch" } });
        await prisma.bot.create({
          data: { id: switchBotId, spaceId: switchSpaceId, userId, name: "Bo", color: "ink" },
        });
        await prisma.thread.create({
          data: { id: switchThreadId, spaceId: switchSpaceId, userId, botId: switchBotId },
        });
      }),
    );

    const system = <T>(work: () => Promise<T>) => runAsSystem("test fixture", work);
    const query = async <T>(text: string, values: unknown[]) =>
      (await raw.query(text, values)).rows as T[];
    const stored = async (id: string) =>
      (
        await query<{ blocks: string; tokens: number[] | null }>(
          `SELECT blocks::text AS blocks, "searchTokens" AS tokens FROM messages WHERE id = $1`,
          [id],
        )
      )[0]!;
    const spaceKeys = async () =>
      (
        await query<{ n: number }>(
          `SELECT count(*)::int AS n FROM space_keys WHERE "spaceId" = $1`,
          [switchSpaceId],
        )
      )[0]!.n;
    const found = async (prisma: PrismaClient, words: string) =>
      (await searchHistory(prisma, scope, { query: words })).messages.map((m) => m.text).sort();
    const say = (prisma: PrismaClient, text: string) =>
      createThreadMessage(prisma, {
        threadId: switchThreadId,
        role: "bot",
        botId: switchBotId,
        blocks: [{ kind: "text", text }],
      });

    it("writes plaintext with encryption off, without creating keys, and searches it", () =>
      system(async () => {
        const message = await say(off.prisma, "narwhal one, written while off");
        expect(await stored(message.id)).toMatchObject({ tokens: null });
        expect((await stored(message.id)).blocks).toContain("narwhal one");
        const doc = await off.prisma.memoryDocument.create({
          data: {
            spaceId: switchSpaceId,
            userId,
            botId: switchBotId,
            scope: "bot",
            path: "notes.md",
            content: "Likes kelp",
          },
        });
        await off.prisma.memoryRevision.create({
          data: { documentId: doc.id, revision: 1, content: "Likes kelp" },
        });
        await off.prisma.thread.update({
          where: { id: switchThreadId },
          data: { historyCompactionSummary: "They talked about kelp" },
        });
        const plain = await query<{ doc: string; rev: string; summary: string }>(
          `SELECT d.content AS doc, r.content AS rev, t."historyCompactionSummary" AS summary
           FROM memory_documents d JOIN memory_revisions r ON r."documentId" = d.id
           JOIN threads t ON t.id = $2 WHERE d.id = $1`,
          [doc.id, switchThreadId],
        );
        expect(plain).toEqual([
          { doc: "Likes kelp", rev: "Likes kelp", summary: "They talked about kelp" },
        ]);
        expect(await spaceKeys()).toBe(0);
        expect(await found(off.prisma, "narwhal")).toEqual(["narwhal one, written while off"]);
      }));

    it("keeps everything readable and searchable from on to off and back on", () =>
      system(async () => {
        const sealed = await say(on.prisma, "narwhal two, sealed while on");
        expect((await stored(sealed.id)).blocks).not.toContain("narwhal");
        expect(await spaceKeys()).toBe(1);

        // Off: the sealed row still reads and matches through its tokens.
        expect((await off.prisma.message.findUnique({ where: { id: sealed.id } }))?.blocks).toEqual(
          [{ kind: "text", text: "narwhal two, sealed while on" }],
        );
        expect(await found(off.prisma, "narwhal")).toEqual([
          "narwhal one, written while off",
          "narwhal two, sealed while on",
        ]);
        // Rewritten while off, it is stored readable and stops matching its old words.
        await off.prisma.message.update({
          where: { id: sealed.id },
          data: { blocks: [{ kind: "text", text: "narwhal two, edited while off" }] },
          select: { id: true },
        });
        expect(await stored(sealed.id)).toMatchObject({ tokens: [] });
        const status = await contentEncryptionStatus(off.prisma);
        expect(status.tables.find((t) => t.table === "messages")!.plaintext).toBeGreaterThanOrEqual(
          2,
        );
        expect((await stored(sealed.id)).blocks).toContain("edited while off");
        expect(await found(off.prisma, "sealed")).toEqual([]);
        expect(await found(off.prisma, "edited")).toEqual(["narwhal two, edited while off"]);

        // Back on: new content is sealed, the mixed rows read, and migrate seals the rest.
        const third = await say(on.prisma, "narwhal three, sealed again");
        expect((await stored(third.id)).blocks).not.toContain("narwhal");
        const all = [
          "narwhal one, written while off",
          "narwhal three, sealed again",
          "narwhal two, edited while off",
        ];
        expect(await found(on.prisma, "narwhal")).toEqual(all);
        await migrateContent(on.prisma, { mode: "encrypt" });
        for (const id of [sealed.id, third.id]) {
          expect((await stored(id)).blocks).not.toContain("narwhal");
          expect((await stored(id)).tokens?.length).toBeGreaterThan(0);
        }
        const plaintext = await query<{ n: number }>(
          `SELECT count(*)::int AS n FROM messages WHERE "threadId" = $1 AND blocks::text LIKE '%narwhal%'`,
          [switchThreadId],
        );
        expect(plaintext[0]!.n).toBe(0);
        expect(await found(on.prisma, "narwhal")).toEqual(all);
        expect(await found(off.prisma, "narwhal")).toEqual(all);
        expect(
          (await off.prisma.thread.findUnique({ where: { id: switchThreadId } }))
            ?.historyCompactionSummary,
        ).toBe("They talked about kelp");
      }));

    it("exports decrypted content by thread, bot and space", () =>
      system(async () => {
        await say(off.prisma, "narwhal four, plaintext beside ciphertext");
        const collect = async (filter: Parameters<typeof exportContent>[1]) => {
          const records: ContentExportRecord[] = [];
          for await (const record of exportContent(off.prisma, filter)) records.push(record);
          return records;
        };
        const byThread = await collect({ threadId: switchThreadId });
        expect(byThread[0]).toMatchObject({
          type: "thread",
          id: switchThreadId,
          spaceId: switchSpaceId,
          botId: switchBotId,
          historyCompactionSummary: "They talked about kelp",
        });
        expect(byThread.filter((record) => record.type === "message").map((r) => r.text)).toEqual([
          "narwhal one, written while off",
          "narwhal two, edited while off",
          "narwhal three, sealed again",
          "narwhal four, plaintext beside ciphertext",
        ]);
        expect(byThread.some((record) => record.type === "memory_document")).toBe(false);
        expect(JSON.stringify(byThread)).not.toContain("rkz1:");

        const bySpace = await collect({ spaceId: switchSpaceId });
        expect(bySpace.map((record) => record.type)).toEqual([
          "thread",
          "message",
          "message",
          "message",
          "message",
          "memory_document",
          "memory_revision",
        ]);
        expect(bySpace.at(-2)).toMatchObject({
          path: "notes.md",
          content: "Likes kelp",
          botId: switchBotId,
        });
        expect(bySpace.at(-1)).toMatchObject({
          revision: 1,
          content: "Likes kelp",
          spaceId: switchSpaceId,
        });
        expect(JSON.stringify(bySpace)).not.toContain("rkz1:");
        expect(await collect({ botId: switchBotId })).toEqual(bySpace);
        expect(await collect({ botId: `missing-${suffix}` })).toEqual([]);

        // In another bot's thread, a bot export keeps only that bot's messages and
        // leaves out the thread's summary, which covers the whole conversation.
        const otherBot = `enc-switch-other-${suffix}`;
        await prisma.bot.create({
          data: { id: otherBot, spaceId: switchSpaceId, userId, name: "Cy", color: "ink" },
        });
        const otherThread = await off.prisma.thread.create({
          data: {
            spaceId: switchSpaceId,
            userId,
            botId: otherBot,
            historyCompactionSummary: "Private chatter",
          },
        });
        await createThreadMessage(off.prisma, {
          threadId: otherThread.id,
          role: "user",
          blocks: [{ kind: "text", text: "only for Cy" }],
        });
        await createThreadMessage(off.prisma, {
          threadId: otherThread.id,
          role: "bot",
          botId: switchBotId,
          blocks: [{ kind: "text", text: "Bo dropped in" }],
        });
        const visiting = (await collect({ botId: switchBotId })).filter(
          (record) =>
            record.id === otherThread.id ||
            (record.type === "message" && record.threadId === otherThread.id),
        );
        expect(visiting).toMatchObject([
          { type: "thread", historyCompactionSummary: null },
          { type: "message", text: "Bo dropped in" },
        ]);
        expect(visiting).toHaveLength(2);
      }));
  });
});
