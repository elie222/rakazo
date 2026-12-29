import {
  createJobReconciler,
  createRunTrustLoaders,
  loadRunOrigin,
  returnHelperOutcome,
  startBackgroundHelper,
} from "@rakazo/adapters";
import type { ThreadSnapshot } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  answerableAskMessageIds,
  settleRunSubagents,
  stuckWorkStatusMessages,
} from "@rakazo/core";
import { createThreadEvents, createThreadMessage, runAsSystem } from "@rakazo/db";
import { expect, it } from "vitest";
import type { App, Bot, JourneysHandles, Me, Snap } from "./journeys-harness.js";
import {
  describeJourneys,
  raw,
  signup,
  useJourneysHarness,
  waitForDatabase,
} from "./journeys-harness.js";

describeJourneys("required product journeys: subagents and chat flow", () => {
  let app: App;
  let prisma: JourneysHandles["prisma"];
  let appPrisma: JourneysHandles["appPrisma"];
  let jobs: JourneysHandles["jobs"];
  const {
    connector,
    stamp,
    rpc,
    runWithoutAsking,
    sendAndWait,
    waitForComputerRelease,
    sendGroupAndWait,
    waitFor,
  } = useJourneysHarness((handles) => {
    ({ app, prisma, appPrisma, jobs } = handles);
  });

  it("13: a subagent shows up in the parent thread without creating a bot", async () => {
    const cookie = await signup(app, `subagent-j-${stamp}@rakazo.test`, "Subagent");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const before = (await rpc<Bot[]>(app, cookie, "bots/list")).length;
    const snap = await sendAndWait(app, cookie, bot.id, "run a subagent to summarize the notes");
    expect(JSON.stringify(snap.messages)).toMatch(/subagent|helper/);
    expect(await rpc<Bot[]>(app, cookie, "bots/list")).toHaveLength(before);
  });

  async function newChief(label: string) {
    const slug = label.toLowerCase().replaceAll(" ", "-");
    const cookie = await signup(app, `${slug}-j-${stamp}@rakazo.test`, label);
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    const chat = await prisma.thread.findUniqueOrThrow({
      where: { botId: bot.id },
      select: { id: true },
    });
    return { cookie, bot, chat };
  }

  async function helperCards(cookie: string, botId: string) {
    const snap = await rpc<Snap>(app, cookie, "threads/get", { botId });
    return snap.messages.flatMap((message) =>
      message.blocks
        .filter((block) => block.kind === "subagent")
        .map((block) => ({
          messageId: message.id,
          ...(block as { status?: string; result?: string; task?: string }),
        })),
    );
  }

  let helperStarts = 0;
  /** Starts a background helper from the bot's chat the way run_subagent does. */
  async function startHelper(cookie: string, botId: string, task: string, effectKey?: string) {
    const chat = await prisma.thread.findUniqueOrThrow({ where: { botId } });
    let parent = await prisma.run.findFirst({
      where: { threadId: chat.id, trigger: "user", status: "completed" },
      orderBy: { createdAt: "desc" },
    });
    if (!parent) {
      await sendAndWait(app, cookie, botId, "hello");
      parent = await prisma.run.findFirstOrThrow({
        where: { threadId: chat.id, trigger: "user", status: "completed" },
        orderBy: { createdAt: "desc" },
      });
    }
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: botId } });
    helperStarts += 1;
    return runAsSystem("background job run.continue", () =>
      startBackgroundHelper(
        {
          deps: { prisma: appPrisma, events: createThreadEvents(appPrisma), jobs },
          run: parent,
          runId: parent.id,
          bot,
          thread: chat,
        } as never,
        {
          name: "scout",
          task,
          instructions: "",
          modelProvider: "",
          modelId: "",
          executionId: `helper-call-${helperStarts}`,
          effectKey: effectKey ?? `helper-${stamp}-${helperStarts}`,
        },
      ),
    );
  }

  function reconcile() {
    return runAsSystem("background job reconcile", () =>
      createJobReconciler({
        prisma: appPrisma,
        jobs,
        events: createThreadEvents(appPrisma),
      }).reconcileOnce(),
    );
  }

  async function waitForHelper(botId: string, status: string, sourceThreadId?: string) {
    let helper = null as { id: string; threadId: string } | null;
    await waitForDatabase(async () => {
      helper = await prisma.run.findFirst({
        where: {
          botId,
          trigger: "helper",
          status,
          ...(sourceThreadId ? { sourceMessage: { threadId: sourceThreadId } } : {}),
        },
        select: { id: true, threadId: true },
      });
      return Boolean(helper);
    });
    return helper!;
  }

  it("13b: a background helper leaves the chat free and its result comes back as a new turn", async () => {
    const { cookie, bot, chat } = await newChief("Background");
    await sendAndWait(app, cookie, bot.id, "run a subagent to summarize the venue notes");
    const helper = await waitForHelper(bot.id, "completed");
    // The helper works in a thread of its own, never the chat's.
    expect(helper.threadId).not.toBe(chat.id);
    const authorizationWords = async (id: string) => {
      const run = await prisma.run.findUniqueOrThrow({ where: { id } });
      return createRunTrustLoaders({ prisma } as Parameters<typeof createRunTrustLoaders>[0], {
        run,
        runId: id,
        botId: bot.id,
        taskPrompt: "Untrusted generated instructions",
        ownerStartedRun: true,
        messagingChannelRun: false,
        sourceMessage: null,
      }).loadOwnerWords();
    };
    expect(await authorizationWords(helper.id)).toBe("run a subagent to summarize the venue notes");
    let wake = null as { id: string; status: string } | null;
    await waitForDatabase(async () => {
      wake = await prisma.run.findFirst({
        where: { botId: bot.id, threadId: chat.id, trigger: "helper_result" },
        select: { id: true, status: true },
      });
      return wake?.status === "completed";
    });
    expect(await authorizationWords(wake!.id)).toBe("run a subagent to summarize the venue notes");
    const [card] = await helperCards(cookie, bot.id);
    expect(card).toMatchObject({
      status: "completed",
      task: "run a subagent to summarize the venue notes",
    });
    expect(card?.result).toContain("helper result");
    const snap = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    const relayed = snap.messages.filter((message) => message.runId === wake?.id);
    expect(JSON.stringify(relayed)).toContain("helper result");
    // Activity lists the owner's own turn but no helper or result turn with its internal brief.
    const recent = await rpc<{ runs: Array<{ trigger: string }> }>(app, cookie, "runs/list", {
      filter: "recent",
    });
    expect(recent.runs.map((row) => row.trigger)).toContain("user");
    expect(recent.runs.map((row) => row.trigger)).not.toContain("helper");
    expect(recent.runs.map((row) => row.trigger)).not.toContain("helper_result");

    // A result the executor never handed back (a crash) comes back from the reconciler.
    const resend = async () => {
      await prisma.run.deleteMany({ where: { botId: bot.id, trigger: "helper_result" } });
      await prisma.run.update({ where: { id: helper.id }, data: { botOutcomeReturnedAt: null } });
      await reconcile();
      return prisma.run.findFirst({
        where: { botId: bot.id, trigger: "helper_result" },
        select: { prompt: true },
      });
    };
    expect((await resend())?.prompt).toContain("helper result");
    // The executor and the reconciler returning at once still answer exactly once.
    await prisma.run.deleteMany({ where: { botId: bot.id, trigger: "helper_result" } });
    await prisma.run.update({ where: { id: helper.id }, data: { botOutcomeReturnedAt: null } });
    const finished = await prisma.run.findUniqueOrThrow({ where: { id: helper.id } });
    const returnDeps = { prisma: appPrisma, events: createThreadEvents(appPrisma), jobs };
    await runAsSystem("background job run.continue", () =>
      Promise.all(
        [1, 2].map(() =>
          returnHelperOutcome(returnDeps, finished, { status: "completed", text: "done." }),
        ),
      ),
    );
    expect(await prisma.run.count({ where: { botId: bot.id, trigger: "helper_result" } })).toBe(1);
    // ...but never to an archived bot.
    await rpc(app, cookie, "bots/archive", { botId: bot.id });
    expect(await resend()).toBeNull();
    await rpc(app, cookie, "bots/restore", { botId: bot.id });
    expect(await resend()).not.toBeNull();

    // The helper's own thread goes with the bot.
    await rpc(app, cookie, "bots/remove", { botId: bot.id, deleteMemories: true });
    expect(await prisma.thread.findUnique({ where: { id: helper.threadId } })).toBeNull();
  });

  it("13c: the chat and its computer stay free while a helper works, and a card's Stop ends only that helper", async () => {
    const { cookie, bot, chat } = await newChief("Background Stop");
    await startHelper(cookie, bot.id, "keep working on the venue list");
    const helper = await waitForHelper(bot.id, "running");
    // A new message gets its own turn at once instead of waiting behind the helper.
    const answered = await sendAndWait(app, cookie, bot.id, "what is on my calendar today?");
    expect(answered.run.status).toBe("completed");
    // ...and the bot list shows the bot idle, not working.
    const listed = await rpc<Array<{ id: string; status: string }>>(app, cookie, "bots/list");
    expect(listed.find((row) => row.id === bot.id)?.status).toBe("idle");

    // The helper never uses the computer, so it holds neither the shared one, an update nor a switch.
    const peer = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Peer",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await waitForComputerRelease(bot.id);
    await rpc(app, cookie, "computer/stop", { botId: peer.id });
    const update = await rpc<{ id: string }>(app, cookie, "computer/update", { botId: bot.id });
    await waitForDatabase(
      async () =>
        (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).status ===
        "completed",
    );
    await rpc(app, cookie, "bots/setComputer", { botId: bot.id, mode: "dedicated" });

    // On its own computer too, a helper started now does not hold the bot's next turn.
    await startHelper(cookie, bot.id, "keep working on the agenda");
    const second = await waitForDatabase(async () =>
      Boolean(
        await prisma.run.findFirst({
          where: { botId: bot.id, trigger: "helper", status: "running", id: { not: helper.id } },
          select: { id: true },
        }),
      ),
    ).then(() =>
      prisma.run.findFirstOrThrow({
        where: { botId: bot.id, trigger: "helper", status: "running", id: { not: helper.id } },
      }),
    );
    const computer = await prisma.bot.findUniqueOrThrow({
      where: { id: bot.id },
      select: { computerId: true },
    });
    await prisma.run.update({
      where: { id: second.id },
      data: { computerUseStartedAt: new Date() },
    });
    await prisma.computerExecutionLease.upsert({
      where: { computerId_botId: { computerId: computer.computerId!, botId: bot.id } },
      create: {
        computerId: computer.computerId!,
        botId: bot.id,
        runId: second.id,
        fence: 1,
        expiresAt: new Date(Date.now() + 60_000),
      },
      update: {
        runId: second.id,
        fence: { increment: 1 },
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect((await sendAndWait(app, cookie, bot.id, "this is a safe test")).run.status).toBe(
      "completed",
    );
    expect(
      (
        await prisma.computerExecutionLease.findUniqueOrThrow({
          where: { computerId_botId: { computerId: computer.computerId!, botId: bot.id } },
        })
      ).runId,
    ).toBe(second.id);
    await rpc(app, cookie, "threads/send", { botId: bot.id, text: "work until i stop you" });
    await waitForDatabase(async () =>
      Boolean(
        await prisma.run.findFirst({
          where: { threadId: chat.id, trigger: "user", status: "running" },
          select: { id: true },
        }),
      ),
    );

    // A card's Stop leaves the other helper, the chat's own turn and its waiting message alone.
    await rpc(app, cookie, "threads/send", { botId: bot.id, text: "also check the weather" });
    const waiting = () =>
      prisma.steeringMessage.count({ where: { message: { threadId: chat.id } } });
    expect(await waiting()).toBe(1);
    const firstCard = (await helperCards(cookie, bot.id)).find(
      (card) => card.task === "keep working on the venue list",
    );
    await rpc(app, cookie, "threads/stopHelper", {
      botId: bot.id,
      messageId: firstCard!.messageId,
    });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: helper.id } })).status).toBe(
      "cancelled",
    );
    expect((await prisma.run.findUniqueOrThrow({ where: { id: second.id } })).status).toBe(
      "running",
    );
    expect(await waiting()).toBe(1);
    expect(
      await prisma.run.count({ where: { threadId: chat.id, trigger: "user", status: "running" } }),
    ).toBe(1);
    // The stopped card settles right away.
    expect(
      (await helperCards(cookie, bot.id)).find((card) => card.messageId === firstCard!.messageId),
    ).toMatchObject({ status: "failed", result: "stopped" });
    // Its card tells the chat; a run.cancelled there would read as the bot stopping.
    const cancelledIn = (runId: string) =>
      prisma.event
        .findMany({ where: { runId, type: "run.cancelled" }, select: { threadId: true } })
        .then((events) => events.map((event) => event.threadId));
    expect(await cancelledIn(helper.id)).not.toContain(chat.id);

    // Another chat cannot stop this chat's helper by naming its card.
    const secondCard = (await helperCards(cookie, bot.id)).find((c) => c.status === "running");
    await rpc(app, cookie, "threads/stopHelper", {
      botId: peer.id,
      messageId: secondCard!.messageId,
    });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: second.id } })).status).toBe(
      "running",
    );
    // Stop in the chat ends its turn and every helper, and nothing answers for them.
    await rpc(app, cookie, "threads/stop", { botId: bot.id });
    expect(
      await prisma.run.count({
        where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
      }),
    ).toBe(0);
    expect(await cancelledIn(second.id)).not.toContain(chat.id);
    const turn = await prisma.run.findFirstOrThrow({
      where: { threadId: chat.id, trigger: "user", status: "cancelled" },
      select: { id: true },
    });
    expect(await cancelledIn(turn.id)).toEqual([chat.id]);
    await reconcile();
    expect(await prisma.run.count({ where: { botId: bot.id, trigger: "helper_result" } })).toBe(0);
  });

  it("13d: clearing the chat stops its helpers and removes what they wrote", async () => {
    const { cookie, bot } = await newChief("Background Clear");
    await startHelper(cookie, bot.id, "summarize the venue notes");
    const done = await waitForHelper(bot.id, "completed");
    const written = () =>
      Promise.all([
        prisma.message.count({ where: { threadId: done.threadId } }),
        prisma.event.count({ where: { threadId: done.threadId } }),
      ]);
    expect((await written())[1]).toBeGreaterThan(0);
    // An imported helper thread arrives without the runs that started it.
    const owner = await prisma.thread.findUniqueOrThrow({
      where: { id: done.threadId },
      select: { spaceId: true, userId: true },
    });
    const imported = await prisma.thread.create({
      data: { ...owner, helperBotId: bot.id, historyCompactionSummary: "venue shortlist" },
    });
    await createThreadMessage(prisma, {
      threadId: imported.id,
      role: "bot",
      blocks: [{ kind: "text", text: "venues" }],
    });
    await startHelper(cookie, bot.id, "keep working on the venue list");
    const helper = await waitForHelper(bot.id, "running");
    await rpc(app, cookie, "threads/clear", { botId: bot.id });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: helper.id } })).status).toBe(
      "cancelled",
    );
    expect(await written()).toEqual([0, 0]);
    expect(await prisma.message.count({ where: { threadId: imported.id } })).toBe(0);
    expect(
      (await prisma.thread.findUniqueOrThrow({ where: { id: imported.id } }))
        .historyCompactionSummary,
    ).toBeNull();
    await reconcile();
    // The finished helper came back before the clear; the stopped one never does.
    expect(await prisma.run.count({ where: { clientNonce: `helper-result:${helper.id}` } })).toBe(
      0,
    );
  });

  it("13e: a subagent asks in the parent chat and executes only after its owner approves", async () => {
    const { cookie, bot, chat } = await newChief("Helper Approval");
    await rpc(app, cookie, "approvalRules/set", {
      effect: "require_approval",
      matchKind: "tool",
      matchValue: "web_fetch",
    });
    await startHelper(cookie, bot.id, "fetch https://helper-approval.rakazo.test/venues");
    const helper = await waitForHelper(bot.id, "waiting_input");
    const snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const approval = snapshot.messages.find(
      (message) =>
        message.runId === helper.id &&
        message.blocks.some((block) => block.kind === "ask" && block.status !== "answered"),
    );
    expect(approval).toBeDefined();
    expect(answerableAskMessageIds(snapshot).has(approval!.id)).toBe(true);
    expect(await prisma.message.count({ where: { threadId: helper.threadId, role: "bot" } })).toBe(
      0,
    );
    expect(
      await prisma.externalEffect.count({ where: { runId: helper.id, status: "intended" } }),
    ).toBeGreaterThan(0);
    // The pending card does not take new messages away from the parent.
    expect(
      (await sendAndWait(app, cookie, bot.id, "what is on my calendar today?")).run.status,
    ).toBe("completed");
    expect((await prisma.run.findUniqueOrThrow({ where: { id: helper.id } })).status).toBe(
      "waiting_input",
    );
    // A card from another chat cannot authorize this helper's effect.
    const peer = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Peer",
      instructions: "",
      notifyOnFinish: false,
    });
    const wrongChat = await raw(
      app,
      cookie,
      "threads/answer",
      {
        botId: peer.id,
        runId: helper.id,
        messageId: approval!.id,
        answer: "allow",
      } /* validated against the conversation */,
    );
    expect(wrongChat.ok).toBe(false);
    await rpc(app, cookie, "threads/answer", {
      botId: bot.id,
      runId: helper.id,
      messageId: approval!.id,
      answer: "allow",
    });
    await waitForHelper(bot.id, "completed");
    const answered = await prisma.message.findUniqueOrThrow({ where: { id: approval!.id } });
    expect(answered.threadId).toBe(chat.id);
    expect(answered.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "ask", status: "answered", answer: "allow" }),
      ]),
    );

    await runWithoutAsking(cookie);
    const before = connector.records.length;
    await startHelper(cookie, bot.id, "write this to the destination crm");
    await waitForDatabase(async () => connector.records.length > before);
    expect(connector.records.at(-1)).toMatchObject({ title: "Helper note" });
  });

  it("13e2: Stop dismisses a subagent's pending approval without executing it", async () => {
    const { cookie, bot } = await newChief("Helper Stop Approval");
    await rpc(app, cookie, "approvalRules/set", {
      effect: "require_approval",
      matchKind: "tool",
      matchValue: "web_fetch",
    });
    await startHelper(cookie, bot.id, "fetch https://helper-stop.rakazo.test/venues");
    const helper = await waitForHelper(bot.id, "waiting_input");
    const snapshot = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    const approval = snapshot.messages.find((message) => message.runId === helper.id);
    const card = (await helperCards(cookie, bot.id))[0]!;
    await rpc(app, cookie, "threads/stopHelper", { botId: bot.id, messageId: card.messageId });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: helper.id } })).status).toBe(
      "cancelled",
    );
    expect(
      (await prisma.message.findUniqueOrThrow({ where: { id: approval!.id } })).blocks,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "ask", status: "answered", answer: "deny" }),
      ]),
    );
  });

  it("13f: a helper that fails comes back as a failure, and so does one that expired", async () => {
    const { cookie, bot, chat } = await newChief("Background Fail");
    await startHelper(cookie, bot.id, "fail this run");
    const failed = await waitForHelper(bot.id, "failed");
    await waitForDatabase(async () =>
      Boolean(
        await prisma.run.findFirst({
          where: { botId: bot.id, threadId: chat.id, trigger: "helper_result" },
          select: { id: true },
        }),
      ),
    );
    expect((await helperCards(cookie, bot.id))[0]).toMatchObject({ status: "failed" });
    expect(
      (
        await prisma.run.findFirstOrThrow({
          where: { botId: bot.id, trigger: "helper_result" },
          select: { prompt: true },
        })
      ).prompt,
    ).toContain("could not finish");
    await prisma.run.deleteMany({ where: { botId: bot.id, trigger: "helper_result" } });

    // Stuck-work expiry cancels a helper; unlike a Stop, the chat hears that it did not finish.
    await startHelper(cookie, bot.id, "keep working on the venue list");
    const stuck = await waitForHelper(bot.id, "running");
    await prisma.run.update({
      where: { id: stuck.id },
      data: { status: "cancelled", error: stuckWorkStatusMessages()[0] },
    });
    await reconcile();
    const wake = await prisma.run.findFirst({
      where: { botId: bot.id, trigger: "helper_result" },
      select: { prompt: true },
    });
    expect(wake?.prompt).toContain("could not finish");
    expect(failed.id).not.toBe(stuck.id);

    // Nor to someone who has left the space.
    await prisma.run.deleteMany({ where: { botId: bot.id, trigger: "helper_result" } });
    await prisma.run.update({ where: { id: stuck.id }, data: { botOutcomeReturnedAt: null } });
    const owner = await prisma.run.findUniqueOrThrow({
      where: { id: stuck.id },
      select: { spaceId: true, userId: true },
    });
    await prisma.spaceMember.deleteMany({ where: owner });
    await reconcile();
    expect(await prisma.run.count({ where: { botId: bot.id, trigger: "helper_result" } })).toBe(0);
  });

  it("13g: a replayed start starts nothing new, and one bot runs at most four helpers", async () => {
    const { cookie, bot } = await newChief("Background Cap");
    const key = `cap-replay-${stamp}`;
    expect(await startHelper(cookie, bot.id, "keep working on the venue list", key)).toMatchObject({
      ok: true,
    });
    expect(await startHelper(cookie, bot.id, "keep working on the venue list", key)).toMatchObject({
      ok: true,
    });
    expect(await prisma.run.count({ where: { botId: bot.id, trigger: "helper" } })).toBe(1);
    expect(await prisma.thread.count({ where: { helperBotId: bot.id } })).toBe(1);

    const results = await Promise.all(
      [1, 2, 3, 4].map(() => startHelper(cookie, bot.id, "keep working on the venue list")),
    );
    expect(results.filter((result) => "ok" in result)).toHaveLength(3);
    expect(results.filter((result) => "error" in result)).toHaveLength(1);
    expect(await prisma.run.count({ where: { botId: bot.id, trigger: "helper" } })).toBe(4);
    await rpc(app, cookie, "threads/stop", { botId: bot.id });
    expect(
      await prisma.run.count({
        where: { botId: bot.id, trigger: "helper", status: { in: [...ACTIVE_RUN_STATUSES] } },
      }),
    ).toBe(0);
  });

  it("13h: a bot starts a helper in the background, answers meanwhile, and passes its result on", async () => {
    const { cookie, bot, chat } = await newChief("Background Chat");
    await sendAndWait(app, cookie, bot.id, "keep working on the venue list in the background");
    const helper = await waitForHelper(bot.id, "running");
    expect(helper.threadId).not.toBe(chat.id);
    // The turn that started it has ended, and live clients settle that turn's cards when it
    // ends; the helper's card is not one of them.
    const started = await prisma.run.findFirstOrThrow({
      where: { threadId: chat.id, trigger: "user", status: "completed" },
      select: { id: true, completedAt: true },
    });
    const { sourceMessageId } = await prisma.run.findUniqueOrThrow({ where: { id: helper.id } });
    const card = await prisma.message.findUniqueOrThrow({ where: { id: sourceMessageId! } });
    expect(card.createdAt.getTime()).toBeLessThanOrEqual(started.completedAt!.getTime());
    const snap = await rpc<{ messages: Array<{ runId?: string; blocks: unknown[] }> }>(
      app,
      cookie,
      "threads/get",
      { botId: bot.id },
    );
    expect(settleRunSubagents(snap.messages, started.id)).toBe(snap.messages);
    expect((await helperCards(cookie, bot.id))[0]).toMatchObject({
      status: "running",
      task: "keep working on the venue list",
    });
    const answered = await sendAndWait(app, cookie, bot.id, "what is on my calendar today?");
    expect(answered.run.status).toBe("completed");
    // The card's Stop ends the helper alone.
    await rpc(app, cookie, "threads/stopHelper", { botId: bot.id, messageId: card.id });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: helper.id } })).status).toBe(
      "cancelled",
    );
    expect((await helperCards(cookie, bot.id))[0]).toMatchObject({ result: "stopped" });

    await sendAndWait(app, cookie, bot.id, "summarize the venue notes in the background");
    let wake = null as { id: string; status: string } | null;
    await waitForDatabase(async () => {
      wake = await prisma.run.findFirst({
        where: { threadId: chat.id, trigger: "helper_result" },
        select: { id: true, status: true },
      });
      return wake?.status === "completed";
    });
    const relayed = (
      await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id })
    ).messages.filter((message) => message.runId === wake?.id);
    expect(JSON.stringify(relayed)).toContain("helper result");
  });

  it("13i: a group chat delegates and receives the result in that group", async () => {
    const cookie = await signup(app, `background-group-j-${stamp}@rakazo.test`, "Background Group");
    const [bot, peer] = await Promise.all(
      ["Chief", "Peer"].map((name) =>
        rpc<Bot>(app, cookie, "bots/create", {
          name,
          title: "",
          description: "",
          instructions: "",
          notifyOnFinish: false,
        }),
      ),
    );
    const group = await rpc<{ id: string }>(app, cookie, "groups/create", {
      name: "Venue room",
      botIds: [bot!.id, peer!.id],
    });
    await sendGroupAndWait(
      app,
      cookie,
      group.id,
      "@Chief summarize the venue notes in the background",
      bot!.id,
    );
    const groupThread = await prisma.thread.findUniqueOrThrow({ where: { groupId: group.id } });
    const helper = await waitForHelper(bot!.id, "completed", groupThread.id);
    const helperRun = await prisma.run.findUniqueOrThrow({ where: { id: helper.id } });
    const card = await prisma.message.findUniqueOrThrow({
      where: { id: helperRun.sourceMessageId! },
    });
    expect(card.threadId).toBe(groupThread.id);
    await waitForDatabase(async () =>
      Boolean(
        await prisma.run.findFirst({
          where: {
            botId: bot!.id,
            threadId: groupThread.id,
            trigger: "helper_result",
            status: "completed",
          },
        }),
      ),
    );
    const result = await rpc<Snap>(app, cookie, "threads/get", { groupId: group.id });
    expect(
      result.messages.some((message) =>
        message.blocks.some((block) => block.kind === "subagent" && block.status === "completed"),
      ),
    ).toBe(true);

    await rpc(app, cookie, "approvalRules/set", {
      effect: "require_approval",
      matchKind: "tool",
      matchValue: "web_fetch",
    });
    await sendGroupAndWait(
      app,
      cookie,
      group.id,
      "@Chief delegate to a helper: fetch https://group-approval.rakazo.test/notes",
      bot!.id,
    );
    const waiting = await waitForHelper(bot!.id, "waiting_input", groupThread.id);
    const pending = await rpc<Snap>(app, cookie, "threads/get", { groupId: group.id });
    expect(pending.activeRuns?.map((run) => run.id)).toContain(waiting.id);
    const ask = pending.messages.find(
      (message) =>
        message.runId === waiting.id && message.blocks.some((block) => block.kind === "ask"),
    );
    expect(ask).toBeDefined();
    await rpc(app, cookie, "threads/answer", {
      groupId: group.id,
      runId: waiting.id,
      messageId: ask!.id,
      answer: "allow",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.findUniqueOrThrow({ where: { id: waiting.id } })).status === "completed",
    );
  });

  it.each(["remove-member", "archive", "clear", "remove"])(
    "13j: %s revokes a group's delegated work and its computer lease",
    async (action) => {
      const { cookie, bot } = await newChief(`Delegation ${action}`);
      const peers = await Promise.all(
        ["Peer", "Writer"].map((name) =>
          rpc<Bot>(app, cookie, "bots/create", {
            name,
            title: "",
            description: "",
            instructions: "",
            notifyOnFinish: false,
          }),
        ),
      );
      const group = await rpc<{ id: string }>(app, cookie, "groups/create", {
        name: "Delegation room",
        botIds: [bot.id, ...peers.map((peer) => peer.id)],
      });
      await sendGroupAndWait(
        app,
        cookie,
        group.id,
        "@Chief keep working on the venue list in the background",
        bot.id,
      );
      const thread = await prisma.thread.findUniqueOrThrow({ where: { groupId: group.id } });
      const helper = await waitForHelper(bot.id, "running", thread.id);
      // Clearing one conversation must not clear this bot's work in a different conversation.
      await rpc(app, cookie, "threads/clear", { botId: bot.id });
      expect((await prisma.run.findUniqueOrThrow({ where: { id: helper.id } })).status).toBe(
        "running",
      );
      expect(await prisma.event.count({ where: { threadId: helper.threadId } })).toBeGreaterThan(0);
      const { computerId } = await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } });
      const lease = await prisma.computerExecutionLease.upsert({
        where: { computerId_botId: { computerId: computerId!, botId: bot.id } },
        create: {
          computerId: computerId!,
          botId: bot.id,
          runId: helper.id,
          fence: 1,
          expiresAt: new Date(Date.now() + 60_000),
        },
        update: {
          runId: helper.id,
          fence: { increment: 1 },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      if (action === "remove-member")
        await rpc(app, cookie, "groups/update", {
          groupId: group.id,
          botIds: peers.map((peer) => peer.id),
        });
      else if (action === "clear") await rpc(app, cookie, "threads/clear", { groupId: group.id });
      else await rpc(app, cookie, `groups/${action}`, { groupId: group.id });
      const stopped = await prisma.run.findUniqueOrThrow({ where: { id: helper.id } });
      expect(stopped).toMatchObject({
        status: "cancelled",
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      expect(
        (
          await prisma.computerExecutionLease.findUniqueOrThrow({ where: { id: lease.id } })
        ).expiresAt.getTime(),
      ).toBeLessThanOrEqual(Date.now());
      expect(await loadRunOrigin(prisma, stopped)).toBeNull();
      if (action === "clear")
        expect(await prisma.event.count({ where: { threadId: helper.threadId } })).toBe(0);
      await reconcile();
      expect(await prisma.run.count({ where: { clientNonce: `helper-result:${helper.id}` } })).toBe(
        0,
      );
    },
  );

  it("14: this-mac is refused unless the sandbox is docker", async () => {
    const cookie = await signup(app, `host-j-${stamp}@rakazo.test`, "Host");
    const me = await rpc<Me>(app, cookie, "me");
    expect(me.canChooseHostComputer).toBe(false);
    await prisma.deploymentSettings.update({
      where: { id: "default" },
      data: { ownerUserId: me.userId },
    });
    const res = await raw(app, cookie, "deployment/update", { computerHost: "this-mac" });
    const text = await res.text();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBe(403);
    expect(text).toMatch(/FORBIDDEN/);
  });

  it("15: ask, answer, stop, follow-up, and clientNonce stay consistent", async () => {
    const cookie = await signup(app, `ask-j-${stamp}@rakazo.test`, "Ask");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "bots/update", { botId: bot.id, description: "Updated chief" });
    expect((await rpc<Bot>(app, cookie, "bots/get", { botId: bot.id })).description).toBe(
      "Updated chief",
    );

    const asked = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "ask me which city to use",
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_input",
    );
    expect(JSON.stringify(waiting.messages)).toMatch(/which city/i);
    const askMessage = waiting.messages.find((message) =>
      message.blocks.some((block) => block.kind === "ask"),
    );
    expect(askMessage).toBeTruthy();
    await rpc(app, cookie, "threads/answer", {
      botId: bot.id,
      runId: asked.runId,
      messageId: askMessage!.id,
      answer: "Paris",
    });
    const answered = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
    );
    expect(answered.run?.status ?? "completed").toBe("completed");

    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: "keep working until I stop you",
    });
    await waitFor(app, cookie, bot.id, (snap) =>
      ["queued", "leased", "running"].includes(snap.run?.status ?? ""),
    );
    const hanging = await prisma.run.findFirstOrThrow({
      where: { botId: bot.id },
      orderBy: { createdAt: "desc" },
    });
    await rpc(app, cookie, "threads/stop", { botId: bot.id });
    await waitFor(app, cookie, bot.id, (snap) => !snap.run);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: hanging.id } })).status).toBe(
      "cancelled",
    );

    await rpc(app, cookie, "threads/followUp", {
      botId: bot.id,
      text: "write a file in your home called notes/result.txt that says followup-ok",
    });
    await waitFor(
      app,
      cookie,
      bot.id,
      (s) => !s.run || ["completed", "failed", "cancelled"].includes(s.run.status),
    );
    expect(
      (
        await rpc<{ content: string }>(app, cookie, "computer/readFile", {
          botId: bot.id,
          path: "notes/result.txt",
        })
      ).content,
    ).toContain("followup-ok");

    const first = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "write a file in your home called notes/result.txt that says nonce-ok",
      clientNonce: `nonce-${stamp}`,
    });
    const second = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "write a file in your home called notes/result.txt that says nonce-dup",
      clientNonce: `nonce-${stamp}`,
    });
    expect(second.runId).toBe(first.runId);
    await waitFor(
      app,
      cookie,
      bot.id,
      (s) => !s.run || ["completed", "failed", "cancelled"].includes(s.run.status),
    );
    const file = await rpc<{ content: string }>(app, cookie, "computer/readFile", {
      botId: bot.id,
      path: "notes/result.txt",
    });
    expect(file.content).toContain("nonce-ok");
    expect(file.content).not.toContain("nonce-dup");
  });

  it("15b: a free-text chat message answers a waiting ask", async () => {
    const cookie = await signup(app, `ask-freetext-j-${stamp}@rakazo.test`, "Ask Free");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });

    const asked = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "ask me which city to use",
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.id === asked.runId && snap.run.status === "waiting_input",
    );
    expect(
      waiting.messages.some((message) =>
        message.blocks.some((block) => block.kind === "ask" && block.status !== "answered"),
      ),
    ).toBe(true);

    const reply = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "Paris",
      clientNonce: `ask-freetext-${stamp}`,
    });
    expect(reply.runId).toBe(asked.runId);
    const answered = await waitFor(app, cookie, bot.id, (snap) =>
      snap.messages.some((message) =>
        message.blocks.some(
          (block) =>
            block.kind === "ask" && block.status === "answered" && block.answer === "Paris",
        ),
      ),
    );
    expect(
      answered.messages.flatMap((message) => message.blocks).find((block) => block.kind === "ask"),
    ).toMatchObject({ status: "answered", answer: "Paris" });
    await waitForDatabase(async () => {
      const run = await prisma.run.findUnique({ where: { id: asked.runId } });
      return run?.status === "completed";
    });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: asked.runId } })).status).toBe(
      "completed",
    );
  });

  it("15c: a bare stop message ends the work like Stop, and is an ordinary message when idle", async () => {
    const cookie = await signup(app, `stop-msg-j-${stamp}@rakazo.test`, "Stop Ada");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const notes = (snap: Snap) =>
      snap.messages.flatMap((message) =>
        message.blocks.filter((block) => block.kind === "meta").map((block) => block.text),
      );

    const working = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "keep working until I stop you",
    });
    await waitFor(app, cookie, bot.id, (snap) => snap.run?.status === "running");
    // With a file attached it is not just "stop": it steers like any message.
    const file = await rpc<{ id: string }>(app, cookie, "artifacts/create", {
      botId: bot.id,
      name: "stop.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("stop").toString("base64"),
    });
    await rpc(app, cookie, "threads/send", { botId: bot.id, text: "stop", artifactIds: [file.id] });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: working.runId } })).status).toBe(
      "running",
    );
    const stop = { botId: bot.id, text: " Stop now! ", clientNonce: `stop-msg-${stamp}` };
    const stopped = await rpc<{ runId: string }>(app, cookie, "threads/send", stop);
    expect(stopped.runId).toBe(working.runId);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: working.runId } })).status).toBe(
      "cancelled",
    );
    const afterStop = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(afterStop.run).toBeNull();
    expect(notes(afterStop)).toEqual(["Stopped. Anything already done stays done."]);
    expect(await prisma.steeringMessage.count({ where: { botId: bot.id } })).toBe(0);

    // A retried stop is the same send: it leaves newer work alone.
    const newer = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "keep working until I stop you",
    });
    await waitFor(app, cookie, bot.id, (snap) => snap.run?.status === "running");
    expect((await rpc<{ runId: string }>(app, cookie, "threads/send", stop)).runId).toBe(
      working.runId,
    );
    expect((await prisma.run.findUniqueOrThrow({ where: { id: newer.runId } })).status).toBe(
      "running",
    );
    await rpc(app, cookie, "threads/stop", { botId: bot.id });
    expect(notes(await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id }))).toHaveLength(1);

    // A waiting card is work too: stop cancels it instead of answering it.
    const asked = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "ask me which city to use",
    });
    await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.id === asked.runId && snap.run.status === "waiting_input",
    );
    const stoppedCard = await rpc<{ runId: string }>(app, cookie, "threads/send", {
      botId: bot.id,
      text: "stop",
    });
    expect(stoppedCard.runId).toBe(asked.runId);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: asked.runId } })).status).toBe(
      "cancelled",
    );
    const afterCard = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(afterCard.messages.flatMap((message) => message.blocks)).not.toContainEqual(
      expect.objectContaining({ kind: "ask", answer: "stop" }),
    );
    expect(notes(afterCard)).toHaveLength(2);

    // Nothing running: "stop" starts an ordinary turn and adds no note.
    const idle = await sendAndWait(app, cookie, bot.id, "stop");
    expect([working.runId, asked.runId]).not.toContain(idle.run.id);
    expect(notes(idle)).toHaveLength(2);
  });

  it("16: routine test-run and plugin connect/revoke", async () => {
    const ada = await signup(app, `plug-j-${stamp}@rakazo.test`, "Plug Ada");
    const bob = await signup(app, `plug-bob-j-${stamp}@rakazo.test`, "Plug Bob");
    const bot = await rpc<Bot>(app, ada, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const routine = await rpc<{ id: string }>(app, ada, "routines/create", {
      botId: bot.id,
      name: "Test now",
      prompt: "write a file in your home called notes/result.txt that says testrun-ok",
      crons: ["0 9 * * 1"],
      timezone: "UTC",
      notify: false,
      active: false,
    });
    const tested = await rpc<{ runId: string }>(app, ada, "routines/testRun", {
      routineId: routine.id,
    });
    expect(tested.runId).toBeTruthy();
    await waitFor(
      app,
      ada,
      bot.id,
      (s) => !s.run || ["completed", "failed", "cancelled"].includes(s.run.status),
    );
    const file = await rpc<{ content: string }>(app, ada, "computer/readFile", {
      botId: bot.id,
      path: "notes/result.txt",
    });
    expect(file.content).toContain("testrun-ok");

    const started = await rpc<{ connectionId: string; authorizationUrl: string | null }>(
      app,
      ada,
      "connections/begin",
      { provider: "gmail", displayName: "Gmail" },
    );
    expect(started.authorizationUrl).toBeNull();
    const connected = await rpc<{ status: string }>(app, ada, "connections/complete", {
      connectionId: started.connectionId,
    });
    expect(connected.status).toBe("connected");
    await rpc(app, bob, "connections/revoke", { connectionId: started.connectionId });
    expect(
      (await rpc<Array<{ id: string; status: string }>>(app, ada, "connections/list")).find(
        (row) => row.id === started.connectionId,
      )?.status,
    ).toBe("connected");
    await rpc(app, ada, "connections/revoke", { connectionId: started.connectionId });
    expect(
      (await rpc<Array<{ id: string; status: string }>>(app, ada, "connections/list")).find(
        (row) => row.id === started.connectionId,
      )?.status,
    ).toBe("revoked");
  });
});
