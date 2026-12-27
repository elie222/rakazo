import type { Actor, MessageBlock } from "@rakazo/contracts";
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
      for (let index = 0; index < 101; index++) await say(prisma, `invoice ${index}`);
      const inGroup = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text: "invoice for the group" }],
      });
      const hits = await querySpaceSearch(prisma, actor, "invoice", undefined, { kind: "message" });
      expect(hits).toHaveLength(51);
      expect(hits.at(-1)).toMatchObject({ groupId: group.id, messageId: inGroup.id });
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

  it("finds a Han word past the indexed pairs of a long encrypted message", () =>
    system(async () => {
      const distinct = Array.from({ length: 600 }, (_, index) =>
        String.fromCharCode(0x4e00 + index),
      ).join("");
      const long = await say(on.prisma, `${distinct}灯笼`);
      const hits = await querySpaceSearch(on.prisma, actor, "灯笼", undefined, { botId });
      expect(hits.map((hit) => hit.messageId)).toEqual([long.id]);
    }));

  it("finds a phrase as the chat shows it, and nothing the chat keeps out of sight", () =>
    system(async () => {
      for (const db of [off, on]) {
        const bot = await on.prisma.bot.create({
          data: { spaceId, userId, name: "Shown", color: "ink" },
        });
        const thread = await on.prisma.thread.create({
          data: { spaceId, userId, botId: bot.id },
        });
        const write = (block: MessageBlock) =>
          createThreadMessage(db.prisma, {
            threadId: thread.id,
            role: "bot",
            botId: bot.id,
            blocks: [block],
          });
        const phrase = await write({
          kind: "text",
          text: "**Total cost**: $45, see [the guide](https://hidden.example.test/a) first",
        });
        const han = await write({
          kind: "text",
          text: "我们**今晚**出发，请看[指南](https://a.test)了解",
        });
        const product = await write({
          kind: "products",
          items: [{ title: "Trail shoe", href: "https://shop.example.test/sneaker", images: [] }],
        });
        const picked = await write({
          kind: "point_source",
          app: "Notes",
          role: "paragraph",
          label: "Packing list",
          text: "Packing list with a compass",
        });
        const find = async (query: string) =>
          (await querySpaceSearch(db.prisma, actor, query, undefined, { botId: bot.id })).map(
            (hit) => hit.messageId,
          );
        expect(await find("total cost: $45")).toEqual([phrase.id]);
        expect(await find("see the guide first")).toEqual([phrase.id]);
        expect(await find("我们今晚出发")).toEqual([han.id]);
        expect(await find("请看指南了解")).toEqual([han.id]);
        expect(await find("trail shoe")).toEqual([product.id]);
        expect(await find("sneaker")).toEqual([]);
        expect(await find("notes: packing list")).toEqual([picked.id]);
        expect(await find("compass")).toEqual([]);
      }
    }));

  it("reads quotes alike, finds a question card, and skips links, tags and hidden ticket replies", () =>
    system(async () => {
      for (const db of [off, on]) {
        const bot = await on.prisma.bot.create({
          data: { spaceId, userId, name: "Plain sight", color: "ink" },
        });
        const { id: thread } = await on.prisma.thread.create({
          data: { spaceId, userId, botId: bot.id },
        });
        const base = { spaceId, userId, botId: bot.id, threadId: thread, status: "completed" };
        const task = await on.prisma.task.create({ data: { ...base, prompt: "Ticket" } });
        const run = await on.prisma.run.create({
          data: { ...base, taskId: task.id, trigger: "tickets" },
        });
        const write = (block: MessageBlock, runId?: string) =>
          createThreadMessage(db.prisma, {
            threadId: thread,
            role: "bot",
            botId: bot.id,
            blocks: [block],
            runId,
          });
        const text = (value: string) => write({ kind: "text", text: value });
        const straight = await text(`Don't forget the "big rake"`);
        const curly = await text("He didn’t bring the “small rake”");
        const generic = await text("Use Map<string, number> or `a < b`");
        await text(
          "Read [the timetable](https://example.test/walrus) ![axolotl](https://b.test/c)",
        );
        const card = await write({
          kind: "choice",
          question: "Which gooseberry bed?",
          options: [{ id: "a", letter: "A", label: "Sunny quince bed" }],
        });
        const saffron = await text("The saffron is up");
        await write({ kind: "text", text: "Ticket done: saffron trellis" }, run.id);
        const find = async (query: string) =>
          (await querySpaceSearch(db.prisma, actor, query, undefined, { botId: bot.id })).map(
            (hit) => hit.messageId,
          );
        for (const query of ["don't", "don’t", '"big rake"', "“big rake”"])
          expect(await find(query), query).toEqual([straight.id]);
        for (const query of ["didn't", "didn’t", '"small rake"'])
          expect(await find(query), query).toEqual([curly.id]);
        for (const query of ["Map<string", "a < b"])
          expect(await find(query), query).toEqual([generic.id]);
        for (const query of ["gooseberry", "quince"])
          expect(await find(query), query).toEqual([card.id]);
        for (const query of ["walrus", "axolotl"]) expect(await find(query), query).toEqual([]);
        expect(await find("saffron")).toEqual([saffron.id]);
      }
    }));

  it("asks for a quote itself, so words that only look alike neither hide a match nor count", () =>
    system(async () => {
      const { prisma } = off;
      const owner = { spaceId, userId };
      const bot = await prisma.bot.create({ data: { ...owner, name: "Baker", color: "ink" } });
      const thread = await prisma.thread.create({ data: { ...owner, botId: bot.id } });
      const write = (text: string) =>
        createThreadMessage(prisma, {
          threadId: thread.id,
          role: "bot",
          botId: bot.id,
          blocks: [{ kind: "text", text }],
        });
      const straight = await write("I think he's in the garden");
      const curly = await write("She said he’s asleep");
      for (let index = 0; index < 30; index++) await write(`Then the store opens ${index}`);
      const routine = (name: string) =>
        prisma.routine.create({
          data: {
            ...owner,
            botId: bot.id,
            name,
            prompt: "Check",
            crons: ["0 9 * * *"],
            timezone: "UTC",
          },
        });
      await routine("Donut recipe");
      const reminder = await routine("Don’t forget the oven");
      const search = (query: string, kind?: "routine" | "conversation") =>
        querySpaceSearch(prisma, actor, query, undefined, { kind });
      for (const query of ["he's", "he’s"])
        expect((await search(query)).map((hit) => hit.messageId)).toEqual([curly.id, straight.id]);
      for (const query of ["don't", "don’t"])
        expect((await search(query, "routine")).map((hit) => hit.routineId)).toEqual([reminder.id]);
      for (const kind of ["routine", "conversation"] as const)
        expect(await search('"', kind)).toEqual([]);
    }));

  it("reads each quote alike by itself, in text and in names, however many only look alike", () =>
    system(async () => {
      const queries = [
        `Don't forget the "big rake" (50%)`,
        "Don’t forget the “big rake” (50%)",
        `Don't forget the “big rake" (50%)`,
      ];
      for (const [index, db] of [off, on].entries()) {
        const { prisma } = db;
        const space = await prisma.space.create({
          data: { id: `quotes-${index}-${suffix}`, organizationId, name: "Quotes" },
        });
        const owner = { spaceId: space.id, userId };
        const bot = (name: string) => prisma.bot.create({ data: { ...owner, name, color: "ink" } });
        const { id: botId } = await bot("Gardener");
        const thread = await prisma.thread.create({ data: { ...owner, botId } });
        const write = async (text: string) => {
          const blocks: MessageBlock[] = [{ kind: "text", text }];
          return createThreadMessage(prisma, { threadId: thread.id, role: "bot", botId, blocks });
        };
        const routine = (name: string) =>
          prisma.routine.create({
            data: { ...owner, botId, name, prompt: "Check", crons: ["0 9 * * *"], timezone: "UTC" },
          });
        const messages: string[] = [];
        const named: string[] = [];
        const routines: string[] = [];
        for (const name of queries) {
          messages.unshift((await write(name)).id);
          named.push((await bot(name)).id);
          routines.push((await routine(name)).id);
        }
        for (let copy = 0; copy < 30; copy++) {
          const near = "Don_t forget the *big rake* (50%)";
          await write(near);
          await bot(near);
          await routine(near);
        }
        const find = (
          query: string,
          filter: { kind?: "conversation" | "routine"; botId?: string },
        ) => querySpaceSearch(prisma, { ...actor, spaceId: space.id }, query, undefined, filter);
        for (const query of queries) {
          expect((await find(query, { botId })).map((hit) => hit.messageId)).toEqual(messages);
          const everything = await find(query, {});
          expect(
            everything.filter((hit) => hit.kind === "message").map((hit) => hit.messageId),
          ).toEqual(messages);
          const bots = await find(query, { kind: "conversation" });
          expect(bots.map((hit) => hit.botId).sort()).toEqual(named.sort());
          const reminders = await find(query, { kind: "routine" });
          expect(reminders.map((hit) => hit.routineId).sort()).toEqual(routines.sort());
        }
        expect(await find('"kind"', {})).toEqual([]);
      }
    }));

  it("finds a word that is partly formatted, however many newer names only look like it", () =>
    system(async () => {
      // A space that never had a key searches the stored text alone.
      const keyless = await off.prisma.space.create({
        data: { id: `keyless-${suffix}`, organizationId, name: "Keyless" },
      });
      for (const [db, space] of [
        [off, keyless.id],
        [on, spaceId],
      ] as const) {
        const { prisma } = db;
        const owner = { spaceId: space, userId };
        const bot = await prisma.bot.create({ data: { ...owner, name: "Split", color: "ink" } });
        const thread = await prisma.thread.create({ data: { ...owner, botId: bot.id } });
        const write = (text: string) =>
          createThreadMessage(prisma, {
            threadId: thread.id,
            role: "bot",
            botId: bot.id,
            blocks: [{ kind: "text", text }],
          });
        const plain = await write("a notebook");
        const bold = await write("my note**book** here");
        const struck = await write("a `pre`fix and ~~un~~tidy text");
        const find = async (query: string) =>
          (
            await querySpaceSearch(prisma, { ...actor, spaceId: space }, query, undefined, {
              botId: bot.id,
            })
          ).map((hit) => hit.messageId);
        expect(await find("notebook")).toEqual([bold.id, plain.id]);
        expect(await find("my notebook here")).toEqual([bold.id]);
        expect(await find("prefix and untidy")).toEqual([struck.id]);
        if (db === on) continue;
        await prisma.message.createMany({
          data: Array.from({ length: 501 }, (_, index) => ({
            threadId: thread.id,
            seq: 100 + index,
            role: "bot",
            botId: bot.id,
            blocks: [{ kind: "text", text: "the note_book field" }],
            createdAt: new Date(struck.createdAt.getTime() + index + 1),
          })),
        });
        expect(await find("notebook")).toEqual([bold.id, plain.id]);
      }
    }));

  it("counts only messages people see toward its limits, in bot and group chats", () =>
    system(async () => {
      const keyless = await off.prisma.space.create({
        data: { id: `unhidden-${suffix}`, organizationId, name: "Keyless" },
      });
      for (const [db, space, hidden] of [
        [off, keyless.id, 25],
        [off, keyless.id, 501],
        [on, spaceId, 501],
      ] as const) {
        const { prisma } = db;
        const owner = { spaceId: space, userId };
        const [bot, peer] = await Promise.all(
          ["Gardener", "Helper"].map((name) =>
            prisma.bot.create({ data: { ...owner, name, color: "ink" } }),
          ),
        );
        const group = await prisma.chatGroup.create({
          data: {
            ...owner,
            name: "Garden",
            members: { create: [{ botId: bot!.id }, { botId: peer!.id }] },
          },
        });
        const word = `trellis${hidden}`;
        for (const chat of [{ botId: bot!.id }, { groupId: group.id }]) {
          const thread = await prisma.thread.create({ data: { ...owner, ...chat } });
          const base = { ...owner, botId: bot!.id, threadId: thread.id, status: "completed" };
          const task = await prisma.task.create({ data: { ...base, prompt: "Ticket" } });
          const run = await prisma.run.create({
            data: { ...base, taskId: task.id, trigger: "tickets" },
          });
          const write = (block: MessageBlock) =>
            createThreadMessage(prisma, {
              threadId: thread.id,
              role: "bot",
              botId: bot!.id,
              blocks: [block],
              runId: run.id,
            });
          const shown = await createThreadMessage(prisma, {
            threadId: thread.id,
            role: "bot",
            botId: bot!.id,
            blocks: [{ kind: "text", text: `the ${word} is up` }],
          });
          const asked = await write({
            kind: "computer",
            state: "waiting",
            text: `log in for the ${word}`,
          });
          await prisma.message.createMany({
            data: Array.from({ length: hidden }, (_, index) => ({
              threadId: thread.id,
              seq: 100 + index,
              role: "bot",
              botId: bot!.id,
              runId: run.id,
              blocks: [{ kind: "text", text: `ticket done: ${word}` }],
              createdAt: new Date(asked.createdAt.getTime() + index + 1),
            })),
          });
          const find = async (filter: Parameters<typeof querySpaceSearch>[4]) =>
            (
              await querySpaceSearch(prisma, { ...actor, spaceId: space }, word, undefined, filter)
            ).flatMap((hit) =>
              hit.botId === chat.botId && hit.groupId === chat.groupId ? [hit.messageId] : [],
            );
          for (const filter of [undefined, { kind: "message" as const }, chat])
            expect(await find(filter), JSON.stringify([hidden, chat, filter])).toEqual([
              asked.id,
              shown.id,
            ]);
        }
      }
    }));

  it("finds older messages past ones that match only in their fields or tool steps, or without a link", () =>
    system(async () => {
      const { prisma } = off;
      const space = await prisma.space.create({
        data: { id: `fields-${suffix}`, organizationId, name: "Fields" },
      });
      const owner = { spaceId: space.id, userId };
      const bot = await prisma.bot.create({ data: { ...owner, name: "Clerk", color: "ink" } });
      const thread = await prisma.thread.create({ data: { ...owner, botId: bot.id } });
      const wanted = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "bot",
        botId: bot.id,
        blocks: [{ kind: "text", text: "send the turnip text to https://parsnip.example.test" }],
      });
      await prisma.message.createMany({
        data: Array.from({ length: 501 }, (_, index) => ({
          threadId: thread.id,
          seq: 100 + index,
          role: "bot",
          botId: bot.id,
          blocks: [
            { kind: "steps", steps: [{ label: "Watered the turnip", count: 1 }] },
            { kind: "text", text: index < 100 ? "a parsnip" : "a beet" },
          ],
          createdAt: new Date(wanted.createdAt.getTime() + index + 1),
        })),
      });
      const greenhouse = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "bot",
        botId: bot.id,
        blocks: [{ kind: "text", text: "온실에서 토마토를, 温室でトマトを" }],
      });
      const find = async (query: string, filter: Parameters<typeof querySpaceSearch>[4]) =>
        (
          await querySpaceSearch(prisma, { ...actor, spaceId: space.id }, query, undefined, filter)
        ).map((hit) => hit.messageId);
      for (const query of ["text", "turnip"])
        for (const filter of [{ botId: bot.id }, { kind: "message" as const }])
          expect(await find(query, filter), query).toEqual([wanted.id]);
      // Letters that can be stored in two ways count as typed.
      for (const query of ["토마토", "温室でトマト"])
        expect(await find(query, { botId: bot.id }), query).toEqual([greenhouse.id]);
      expect(await find("parsnip", { kind: "link" })).toEqual([wanted.id]);
    }));
});
