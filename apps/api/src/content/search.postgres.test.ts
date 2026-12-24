import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadMessage, runAsSystem, runAsTenant, searchTokens } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { querySpaceSearch } from "./search.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("space search with CONTENT_ENCRYPTION on and off (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `search-switch-user-${suffix}`;
  const organizationId = `search-switch-org-${suffix}`;
  const spaceId = `search-switch-space-${suffix}`;
  const botId = `search-switch-bot-${suffix}`;
  const threadId = `search-switch-thread-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  };
  let on: ReturnType<typeof createDb>;
  let off: ReturnType<typeof createDb>;

  const system = <T>(work: () => Promise<T>) => runAsSystem("test fixture", work);
  const say = (prisma: PrismaClient, text: string) =>
    createThreadMessage(prisma, { threadId, role: "bot", botId, blocks: [{ kind: "text", text }] });
  const snippets = async (prisma: PrismaClient, query: string) =>
    (await querySpaceSearch(prisma, actor, query))
      .filter((hit) => hit.kind === "message")
      .map((hit) => hit.snippet)
      .sort();
  const messageIds = (prisma: PrismaClient, query: string) =>
    runAsTenant(actor, async () =>
      (await querySpaceSearch(prisma, actor, query))
        .filter((hit) => hit.kind === "message")
        .map((hit) => hit.messageId),
    );
  const oldTokens = async (text: string) =>
    searchTokens(await on.contentKeys.current(spaceId), {
      words: text,
      strings: ["text", text],
    });
  // Seed ciphertext with the original writer's tokens, under the key used to seal the row.
  const sayWithOriginalIndex = async (text: string) => {
    const message = await say(on.prisma, text);
    const tokens = await oldTokens(text);
    await on.pool.query('UPDATE messages SET "searchTokens" = $1::int[] WHERE id = $2', [
      tokens,
      message.id,
    ]);
    return message;
  };
  const addNewerMessages = (after: Date, firstSeq: number, text: string) =>
    on.prisma.message.createMany({
      data: Array.from({ length: 501 }, (_, index) => ({
        threadId,
        seq: firstSeq + index,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text }],
        createdAt: new Date(after.getTime() + index + 1),
      })),
    });

  beforeAll(() =>
    system(async () => {
      on = createDb(databaseUrl!, { encryptContent: true });
      off = createDb(databaseUrl!, { encryptContent: false });
      const prisma = on.prisma;
      await prisma.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Search", slug: organizationId, createdAt: new Date() },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId, name: "General" } });
      await prisma.bot.create({ data: { id: botId, spaceId, userId, name: "Ada", color: "ink" } });
      await prisma.thread.create({ data: { id: threadId, spaceId, userId, botId } });
    }),
  );

  afterAll(async () => {
    await on?.prisma.organization.deleteMany({ where: { id: organizationId } });
    await on?.prisma.user.deleteMany({ where: { id: userId } });
    for (const db of [on, off]) {
      await db?.prisma.$disconnect();
      await db?.pool.end();
    }
  });

  it("finds plaintext, encrypted and mixed messages in both modes", () =>
    system(async () => {
      // Off from the start: no keys, plain substring search, including inside words.
      const plain = await say(off.prisma, "the capybara plan");
      expect(await snippets(off.prisma, "capybara")).toEqual(["the capybara plan"]);
      expect(await snippets(off.prisma, "apyba")).toEqual(["the capybara plan"]);

      // Mixed: an encrypted message beside the plaintext one.
      await say(on.prisma, "the capybara budget");
      const both = ["the capybara budget", "the capybara plan"];
      for (const db of [on, off]) expect(await snippets(db.prisma, "capybara")).toEqual(both);

      // All encrypted: rewriting the plaintext row with encryption on seals it, as
      // `content-encryption migrate` does row by row.
      await on.prisma.message.update({
        where: { id: plain.id },
        data: { blocks: [{ kind: "text", text: "the capybara plan" }] },
        select: { id: true },
      });
      for (const db of [on, off]) expect(await snippets(db.prisma, "capybara")).toEqual(both);

      // Rewritten with encryption off again, it is found by its new text only.
      await off.prisma.message.update({
        where: { id: plain.id },
        data: { blocks: [{ kind: "text", text: "the capybara roadmap" }] },
        select: { id: true },
      });
      for (const db of [on, off]) {
        expect(await snippets(db.prisma, "capybara")).toEqual([
          "the capybara budget",
          "the capybara roadmap",
        ]);
        expect(await snippets(db.prisma, "plan")).toEqual([]);
      }
    }));

  it("never returns a delivery, plaintext or encrypted", () =>
    system(async () => {
      for (const db of [off, on]) {
        await createThreadMessage(db.prisma, {
          threadId,
          role: "user",
          blocks: [{ kind: "delivery" }, { kind: "text", text: "wombat lead payload" }],
        });
      }
      await say(on.prisma, "the wombat summary");
      for (const db of [on, off]) {
        expect(await snippets(db.prisma, "wombat")).toEqual(["the wombat summary"]);
      }
    }));

  it("finds Chinese and mixed-script interiors while preserving old prefixes across rotation", () =>
    system(async () => {
      const legacy = await sayWithOriginalIndex("我们今天讨论部署方案");
      expect(await messageIds(on.prisma, "我们今天")).toEqual([legacy.id]);
      expect(await messageIds(on.prisma, "部署")).toEqual([]);

      await on.contentKeys.rotate(spaceId);
      const mixed = await say(on.prisma, "今晚部署API服务");
      const spaced = await say(on.prisma, "明早部署 API 服务");
      for (const db of [on, off]) {
        expect(await messageIds(db.prisma, "我们今天")).toEqual([legacy.id]);
        const chineseHits = await messageIds(db.prisma, "部署");
        expect(chineseHits).toHaveLength(2);
        expect(chineseHits).toEqual(expect.arrayContaining([mixed.id, spaced.id]));
        for (const query of ["部署API", "署A", "I服"]) {
          expect(await messageIds(db.prisma, query), query).toEqual([mixed.id]);
        }
        expect(await messageIds(db.prisma, "部署 API")).toEqual([spaced.id]);
      }
    }));

  it("finds an exact pair hit outside the newest 500 old-prefix candidates", () =>
    system(async () => {
      const query = "我们今天讨论部署方案细节";
      // Both representations qualify the target. The newer rows match the first
      // ten characters (the full indexed prefix), without the final Han pairs.
      const target = await say(on.prisma, query);
      await addNewerMessages(target.createdAt, 10_000, "我们今天讨论部署方案成本");
      expect(await messageIds(on.prisma, query)).toEqual([target.id]);
    }));

  it("applies group eligibility to mixed-script candidates", () =>
    system(async () => {
      const peer = await on.prisma.bot.create({
        data: { spaceId, userId, name: "Piper", color: "ink" },
      });
      const group = await on.prisma.chatGroup.create({
        data: {
          spaceId,
          userId,
          name: "Group",
          members: { create: [{ botId }, { botId: peer.id }] },
        },
      });
      const thread = await on.prisma.thread.create({
        data: { spaceId, userId, groupId: group.id },
      });
      const message = await createThreadMessage(on.prisma, {
        threadId: thread.id,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text: "今晚导入JSON数据" }],
      });
      expect(await messageIds(on.prisma, "入JSON")).toEqual([message.id]);
      await on.prisma.bot.update({ where: { id: peer.id }, data: { archivedAt: new Date() } });
      expect(await messageIds(on.prisma, "入JSON")).toEqual([]);
    }));

  it("finds an original prefix hit outside the newest 500 pair candidates", () =>
    system(async () => {
      const target = await sayWithOriginalIndex("归档期限已经确认");
      // These rows have both query pairs, 归档 and 档期, in different phrases.
      // Their original prefixes never match 归档期.
      await addNewerMessages(target.createdAt, 20_000, "确认归档，存档期限");
      expect(await messageIds(on.prisma, "归档期")).toEqual([target.id]);
    }));

  it("keeps the stored index small for an 84,000-character mixed run and finds its tail", () =>
    system(async () => {
      const dense = Array.from({ length: 12_000 }, (_, index) => `中${100_000 + index}`).join("");
      const text = `${dense}部署API`;
      const target = await say(on.prisma, text);
      const { rows } = await on.pool.query<{ searchTokens: number[] }>(
        'SELECT "searchTokens" FROM messages WHERE id = $1',
        [target.id],
      );
      const tokens = rows[0]!.searchTokens;
      const original = await oldTokens(text);
      expect(tokens).toEqual(expect.arrayContaining(original));
      // Only a small set of Han/digit boundary pairs repeats in this string.
      // Splitting and indexing the distinct numeric runs emitted 13,361 tokens.
      expect(tokens.length - original.length).toBeGreaterThan(0);
      expect(tokens.length - original.length).toBeLessThanOrEqual(32);
      // Check the actual tail without assuming every pair fits in a diverse long message.
      expect(await messageIds(on.prisma, "999部署API")).toEqual([target.id]);
    }));

  it("finds only message text of the chat asked for, past newer rows that match in their JSON", () =>
    system(async () => {
      const chat = async (name: string) => {
        const bot = await on.prisma.bot.create({ data: { spaceId, userId, name, color: "ink" } });
        const thread = await on.prisma.thread.create({
          data: { spaceId, userId, botId: bot.id },
        });
        return { botId: bot.id, threadId: thread.id };
      };
      const here = await chat("Here");
      const other = await chat("Other");
      const group = await on.prisma.chatGroup.create({
        data: {
          spaceId,
          userId,
          name: "Both",
          members: { create: [{ botId: here.botId }, { botId: other.botId }] },
        },
      });
      const groupThread = await on.prisma.thread.create({
        data: { spaceId, userId, groupId: group.id },
      });
      for (const db of [off, on]) {
        const say = (threadId: string, text: string) =>
          createThreadMessage(db.prisma, {
            threadId,
            role: "bot",
            botId: here.botId,
            blocks: [{ kind: "text", text }],
          });
        const wanted = await say(here.threadId, "be kind to https://kind.example.test");
        await say(other.threadId, "kind elsewhere");
        const inGroup = await say(groupThread.id, "kind in the group");
        for (let index = 0; index < 101; index++) await say(here.threadId, `filler ${index}`);

        const find = async (filter: { botId?: string; groupId?: string }) =>
          (await querySpaceSearch(db.prisma, actor, "kind", undefined, filter)).map((hit) => [
            hit.kind,
            hit.messageId,
          ]);
        expect(await find({ botId: here.botId })).toContainEqual(["message", wanted.id]);
        expect(await find({ groupId: group.id })).toContainEqual(["message", inGroup.id]);
        // One message per pass so far, and never a link, a filler row or another chat's message.
        const passes = db === off ? 1 : 2;
        expect(await find({ botId: here.botId })).toHaveLength(passes);
        expect(await find({ groupId: group.id })).toHaveLength(passes);
      }
      const all = await querySpaceSearch(off.prisma, actor, "filler", undefined, {
        botId: here.botId,
      });
      expect(all).toHaveLength(100);
      expect(await querySpaceSearch(off.prisma, actor, "filler")).toHaveLength(25);
    }));

  it("returns every kind without a filter and only its own kind with one", () =>
    system(async () => {
      const { prisma } = off;
      const bot = (name: string) =>
        prisma.bot.create({ data: { spaceId, userId, name, color: "ink" } });
      const named = await bot("Quokka bot");
      const peer = await bot("Peer");
      const thread = await prisma.thread.create({ data: { spaceId, userId, botId: named.id } });
      await prisma.chatGroup.create({
        data: {
          spaceId,
          userId,
          name: "Quokka group",
          members: { create: [{ botId: named.id }, { botId: peer.id }] },
        },
      });
      const file = await prisma.artifact.create({
        data: {
          spaceId,
          userId,
          botId: named.id,
          name: "quokka.txt",
          mimeType: "text/plain",
          size: 1,
          storageKey: `quokka-${suffix}`,
          hash: `quokka-${suffix}`,
          version: 1,
        },
      });
      await prisma.routine.create({
        data: {
          spaceId,
          botId: named.id,
          userId,
          name: "Quokka routine",
          prompt: "Check",
          crons: ["0 9 * * *"],
          timezone: "UTC",
        },
      });
      await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "bot",
        botId: named.id,
        blocks: [{ kind: "text", text: `quokka https://quokka.example.test ${file.id}` }],
      });
      const kinds = async (kind?: "conversation" | "message" | "file" | "link" | "routine") =>
        (await querySpaceSearch(prisma, actor, "quokka", undefined, { kind })).map(
          (hit) => hit.kind,
        );
      expect(await kinds()).toEqual([
        "conversation",
        "conversation",
        "file",
        "routine",
        "message",
        "link",
      ]);
      expect(await kinds("conversation")).toEqual(["conversation", "conversation"]);
      for (const kind of ["message", "file", "link", "routine"] as const)
        expect(await kinds(kind)).toEqual([kind]);
    }));

  it("finds group messages under Messages when bot chats fill their own limit", () =>
    system(async () => {
      const { prisma } = off;
      const peer = await prisma.bot.create({
        data: { spaceId, userId, name: "Invoicer", color: "ink" },
      });
      const group = await prisma.chatGroup.create({
        data: {
          spaceId,
          userId,
          name: "Billing",
          members: { create: [{ botId }, { botId: peer.id }] },
        },
      });
      const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
      for (let index = 0; index < 26; index++) await say(prisma, `invoice ${index}`);
      const inGroup = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text: "invoice for the group" }],
      });
      const hits = await querySpaceSearch(prisma, actor, "invoice", undefined, { kind: "message" });
      expect(hits).toHaveLength(26);
      expect(hits.at(-1)).toMatchObject({ groupId: group.id, messageId: inGroup.id });
    }));

  it("finds text inside encrypted words in one chat, and never a word only in the JSON", () =>
    system(async () => {
      const { prisma } = on;
      const bot = await prisma.bot.create({
        data: { spaceId, userId, name: "Inside", color: "ink" },
      });
      const thread = await prisma.thread.create({ data: { spaceId, userId, botId: bot.id } });
      const write = (text: string) =>
        createThreadMessage(prisma, {
          threadId: thread.id,
          role: "bot",
          botId: bot.id,
          blocks: [{ kind: "text", text }],
        });
      const english = await write("my notebook from OpenAI");
      const japanese = await write("東京でランチを食べました");
      const find = async (query: string) =>
        (await querySpaceSearch(prisma, actor, query, undefined, { botId: bot.id })).map(
          (hit) => hit.messageId,
        );
      expect(await find("book")).toEqual([english.id]);
      expect(await find("AI")).toEqual([english.id]);
      expect(await find("ランチ")).toEqual([japanese.id]);
      expect(await find("kind")).toEqual([]);
    }));

  it("lists message text under Messages, not newer attachments named like it", () =>
    system(async () => {
      const wanted = await say(off.prisma, "the lantern is lit");
      for (let index = 0; index < 26; index++)
        await createThreadMessage(off.prisma, {
          threadId,
          role: "bot",
          botId,
          blocks: [
            {
              kind: "file",
              artifactId: `lantern-${index}`,
              name: `lantern-${index}.txt`,
              mimeType: "text/plain",
              size: 1,
            },
          ],
        });
      const search = (filter: { kind?: "message" }) =>
        querySpaceSearch(off.prisma, actor, "lantern", undefined, filter);
      expect((await search({ kind: "message" })).map((hit) => hit.messageId)).toEqual([wanted.id]);
      expect(await search({})).toHaveLength(25);
    }));

  it("finds a Han word past the indexed pairs of a long encrypted message", () =>
    system(async () => {
      const distinct = Array.from({ length: 600 }, (_, index) =>
        String.fromCharCode(0x4e00 + index),
      ).join("");
      const long = await say(on.prisma, `${distinct}灯笼`);
      const hits = await querySpaceSearch(on.prisma, actor, "灯笼", undefined, { botId });
      expect(hits.map((hit) => hit.messageId)).toEqual([long.id]);
    }));

  it("finds the text of a message relayed from a linked chat app, but not its stored fields", () =>
    system(async () => {
      for (const db of [off, on]) {
        const relayed = await createThreadMessage(db.prisma, {
          threadId,
          role: "user",
          blocks: [
            {
              kind: "channel_message",
              provider: "telegram",
              channelId: "gazebochannel",
              fromAddress: "gazebosender",
              fromLabel: "Sam",
              text: `meet at the gazebo ${db === off ? "today" : "tomorrow"}`,
            },
          ],
        });
        for (const filter of [{ kind: "message" as const }, { botId }]) {
          const find = (query: string) =>
            querySpaceSearch(db.prisma, actor, query, undefined, filter);
          expect((await find("gazebo"))[0]).toMatchObject({
            kind: "message",
            messageId: relayed.id,
            snippet: expect.stringContaining("meet at the gazebo"),
          });
          expect(await find("gazebosender")).toEqual([]);
        }
      }
    }));
});
