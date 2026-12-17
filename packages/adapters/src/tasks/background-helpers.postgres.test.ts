import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MessageBlock } from "@rakazo/contracts";
import { MCP_APP_MIME_TYPE } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import {
  asSystem,
  createDb,
  createThreadMessage,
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
});

describePostgres("results of the helpers one turn started (PostgreSQL)", () => {
  const db = createDb(databaseUrl!);
  const system = asSystem(db.prisma);
  afterAll(() => db.pool.end());
  const fixture = <T>(work: () => Promise<T>) => runAsSystem("helper results fixture", work);

  /** A turn in the bot's chat that started one helper per name, each with its card there. */
  async function request(names: string[]) {
    const me = await fixture(() =>
      provisionMessagingIdentity(db.prisma, {
        provider: "email",
        address: `helper-results-${randomUUID()}@example.test`,
      }),
    );
    return requestIn(me, names);
  }

  type Identity = Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  async function requestIn(me: Identity, names: string[]) {
    return fixture(async () => {
      const owner = { spaceId: me.spaceId, botId: me.botId, userId: me.userId };
      const turnTask = await system.task.create({
        data: { ...owner, threadId: me.threadId, prompt: "review", status: "completed" },
      });
      const parent = await system.run.create({
        data: {
          ...owner,
          threadId: me.threadId,
          taskId: turnTask.id,
          status: "completed",
          trigger: "user",
        },
      });
      const helpers = [];
      for (const name of names) {
        const card = await createThreadMessage(db.prisma, {
          threadId: me.threadId,
          botId: me.botId,
          role: "bot",
          blocks: [{ kind: "subagent", agentId: randomUUID(), name, task: "t", status: "running" }],
        });
        const thread = await system.thread.create({
          data: { spaceId: me.spaceId, userId: me.userId, helperBotId: me.botId },
        });
        const task = await system.task.create({
          data: { ...owner, threadId: thread.id, prompt: "t", status: "running" },
        });
        helpers.push(
          await system.run.create({
            data: {
              ...owner,
              threadId: thread.id,
              taskId: task.id,
              status: "running",
              trigger: BACKGROUND_HELPER_TRIGGER,
              sourceMessageId: card.id,
              delegatedFromRunId: parent.id,
            },
          }),
        );
      }
      return { me, helpers };
    });
  }

  /** Ends a helper and returns the results its result turn was given, if it got one. */
  async function finish(
    helper: {
      id: string;
      spaceId: string;
      botId: string;
      userId: string;
      sourceMessageId: string | null;
    },
    status: "completed" | "failed" | "stopped",
    text = "",
  ) {
    return fixture(async () => {
      await system.run.update({
        where: { id: helper.id },
        data: { status: status === "stopped" ? "cancelled" : status },
      });
      await returnHelperOutcome(
        { prisma: db.prisma, events: { notify: vi.fn(async () => undefined) } },
        helper,
        { status, text },
      );
      const turn = await system.run.findFirst({
        where: { delegatedFromRunId: helper.id },
        select: { task: { select: { prompt: true } } },
      });
      if (!turn) return null;
      return [
        ...turn.task.prompt.matchAll(
          /<helper_result from="([^"]*)" status="([a-z]+)">\n([\s\S]*?)\n<\/helper_result>/g,
        ),
      ].map(([, from, state, body]) => `${from} ${state}: ${body}`);
    });
  }

  const resultTurns = (me: Identity) =>
    system.run.count({ where: { threadId: me.threadId, trigger: HELPER_RESULT_TRIGGER } });

  it("gives the last helper to return every result of its turn, and a repeat starts nothing", async () => {
    const { me, helpers } = await request(["correctness", "compatibility", "verification"]);
    const [correctness, compatibility, verification] = helpers;
    expect(await finish(compatibility!, "completed", "C1 C2")).toEqual([
      "compatibility completed: C1 C2",
    ]);
    expect(await finish(correctness!, "failed", "no repository access")).toEqual([
      "correctness failed: no repository access",
    ]);
    expect(await finish(verification!, "completed", "V1")).toEqual([
      "correctness failed: no repository access",
      "compatibility completed: C1 C2",
      "verification completed: V1",
    ]);
    await finish(verification!, "completed", "V1");
    expect(await resultTurns(me)).toBe(3);
  });

  it("names a stopped helper without a result, and a stop that comes last starts no turn", async () => {
    const first = await request(["correctness", "verification"]);
    expect(await finish(first.helpers[0]!, "stopped")).toBeNull();
    expect(await finish(first.helpers[1]!, "completed", "V1")).toEqual([
      "correctness stopped: ",
      "verification completed: V1",
    ]);

    const second = await request(["correctness", "verification"]);
    expect(await finish(second.helpers[0]!, "completed", "C1")).toEqual([
      "correctness completed: C1",
    ]);
    expect(await finish(second.helpers[1]!, "stopped")).toBeNull();
    expect(await resultTurns(second.me)).toBe(1);
  });

  it.each(["2", "8"])(
    "shares the same result budget at a concurrency limit of %s",
    async (limit) => {
      vi.stubEnv("RAKAZO_MAX_PARALLEL_SUBAGENTS", limit);
      const names = ["a", "b", "c", "d", "e"];
      const { helpers } = await request(names);
      let combined: string[] | null = null;
      for (const helper of helpers)
        combined = await finish(helper, "completed", "x".repeat(12_000));
      expect(combined?.map((result) => result.split(" ")[0])).toEqual(names);
      const bodies = combined?.map((result) => result.slice(result.indexOf(": ") + 2)) ?? [];
      expect(bodies.map((body) => body.length)).toEqual(names.map(() => 9_600));
    },
  );

  it("keeps two requests in one chat apart, even with the same helper names", async () => {
    const first = await request(["correctness", "verification"]);
    const second = await requestIn(first.me, ["correctness", "verification"]);
    await finish(first.helpers[0]!, "completed", "first C");
    await finish(second.helpers[0]!, "completed", "second C");
    expect(await finish(second.helpers[1]!, "completed", "second V")).toEqual([
      "correctness completed: second C",
      "verification completed: second V",
    ]);
    expect(await finish(first.helpers[1]!, "completed", "first V")).toEqual([
      "correctness completed: first C",
      "verification completed: first V",
    ]);
  });
});
