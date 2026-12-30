import { toComputerRef } from "@rakazo/adapters";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { openScreenCapability } from "@rakazo/core/node/screen-capability";
import { resolveScreenProxySecret } from "@rakazo/core/node/secrets-guard";
import { deferred } from "@rakazo/core/test-async";
import { appendEvent, createThreadMessage, RunHistoryWriteError, runAsSystem } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import type { App, Bot, JourneysHandles, Me, Snap } from "./journeys-harness.js";
import {
  describeJourneys,
  raw,
  signup,
  useJourneysHarness,
  waitForDatabase,
} from "./journeys-harness.js";

describeJourneys("required product journeys", () => {
  let app: App;
  let prisma: JourneysHandles["prisma"];
  let appPrisma: JourneysHandles["appPrisma"];
  let sandbox: JourneysHandles["sandbox"];
  const { stamp, rpc, sendAndWait, waitForComputerRelease, waitFor } = useJourneysHarness(
    (handles) => {
      ({ app, prisma, appPrisma, sandbox } = handles);
    },
  );

  it("computer updates preserve the workspace and reserve the shared computer until completion", async () => {
    const cookie = await signup(app, `maintenance-${stamp}@rakazo.test`, "Maintenance");
    const outsider = await signup(app, `maintenance-other-${stamp}@rakazo.test`, "Other workspace");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Writer",
      title: "Writer",
      description: "Writes files",
      instructions: "Write files.",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    // A bot without a computer simply has no earlier versions.
    const { computerId } = await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } });
    await prisma.bot.update({ where: { id: bot.id }, data: { computerId: null } });
    expect(await rpc(app, cookie, "computer/homeVersions", { botId: bot.id })).toEqual([]);
    await prisma.bot.update({ where: { id: bot.id }, data: { computerId } });
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    const original = await prisma.bot.findUniqueOrThrow({
      where: { id: bot.id },
      include: { computer: true },
    });
    const ctx = {
      operationId: "fixture",
      traceId: "fixture",
      spaceId: original.spaceId,
      userId: original.userId,
      botId: bot.id,
      signal: new AbortController().signal,
    };
    await sandbox.writeFile(
      toComputerRef(original.computer!),
      { path: "notes.txt", content: new TextEncoder().encode("durable work") },
      ctx,
    );
    const gate = deferred();
    const destroyed = vi.spyOn(sandbox, "destroy");
    const exportWorkspace = sandbox.exportWorkspace.bind(sandbox);
    const spy = vi
      .spyOn(sandbox, "exportWorkspace")
      .mockImplementation(async function* (ref, context) {
        await gate.promise;
        yield* exportWorkspace(ref, context);
      });
    try {
      const update = await rpc<{ id: string }>(app, cookie, "computer/update", { botId: bot.id });
      await waitForDatabase(
        async () =>
          (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).stage ===
          "saving",
      );
      expect(await rpc(app, outsider, "computer/updates")).toEqual([]);
      const duplicate = await app.request("/rpc/computer/update", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ json: { botId: bot.id } }),
      });
      expect(duplicate.status).toBe(409);
      const stopped = await app.request("/rpc/computer/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ json: { botId: bot.id } }),
      });
      expect(stopped.status).toBe(409);
      const switched = await app.request("/rpc/bots/setComputer", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ json: { botId: bot.id, mode: "dedicated" } }),
      });
      expect(switched.status).toBe(409);
      gate.resolve();
      await waitForDatabase(
        async () =>
          (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).status ===
          "completed",
      );
      const replacement = await prisma.computer.findUniqueOrThrow({
        where: { id: original.computerId! },
      });
      expect(replacement.maintenanceId).toBeNull();
      expect(destroyed).toHaveBeenCalledWith(
        expect.objectContaining({ providerRef: original.computer!.providerRef }),
        expect.anything(),
      );
      expect(
        new TextDecoder().decode(
          await sandbox.readFile(toComputerRef(replacement), "notes.txt", ctx),
        ),
      ).toBe("durable work");
    } finally {
      gate.resolve();
      spy.mockRestore();
      destroyed.mockRestore();
    }
  });

  it("switching computers answers not found when the bot is removed mid-switch", async () => {
    const cookie = await signup(app, `switch-removed-${stamp}@rakazo.test`, "Switch removed");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Mover",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    await rpc(app, cookie, "bots/setComputer", { botId: bot.id, mode: "dedicated" });
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    const gate = deferred();
    const stopStarted = deferred();
    const stop = sandbox.stop.bind(sandbox);
    const spy = vi.spyOn(sandbox, "stop").mockImplementationOnce(async (...args) => {
      stopStarted.resolve();
      await gate.promise;
      return stop(...args);
    });
    try {
      const switched = app.request("/rpc/bots/setComputer", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ json: { botId: bot.id, mode: "team" } }),
      });
      await stopStarted.promise;
      await rpc(app, cookie, "bots/remove", { botId: bot.id });
      gate.resolve();
      expect((await switched).status).toBe(404);
    } finally {
      gate.resolve();
      spy.mockRestore();
    }
  });

  it("updating a computer the user has taken over hands control back first", async () => {
    const cookie = await signup(app, `maintenance-control-${stamp}@rakazo.test`, "Maintenance");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Shell user",
      title: "Shell user",
      description: "Uses the shell",
      instructions: "Help.",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    // Opening the Shell tab holds a user takeover with no run waiting on it.
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    const update = await rpc<{ id: string }>(app, cookie, "computer/update", { botId: bot.id });
    await waitForDatabase(
      async () =>
        (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).status ===
        "completed",
    );
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: bot.id } } },
    });
    expect(computer.controlHolder).not.toBe("user");
    expect(computer.controlLeaseId).toBeNull();
  });

  it("recovering a computer the user has taken over hands control back first", async () => {
    const cookie = await signup(app, `maintenance-recover-${stamp}@rakazo.test`, "Maintenance");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Shell user",
      title: "Shell user",
      description: "Uses the shell",
      instructions: "Help.",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    const update = await rpc<{ id: string }>(app, cookie, "computer/recover", { botId: bot.id });
    await waitForDatabase(
      async () =>
        (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).status ===
        "completed",
    );
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: bot.id } } },
    });
    expect(computer.controlHolder).not.toBe("user");
    expect(computer.controlLeaseId).toBeNull();
  });

  it("resetting a computer the user has taken over hands control back first", async () => {
    const cookie = await signup(app, `maintenance-reset-${stamp}@rakazo.test`, "Maintenance");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Shell user",
      title: "Shell user",
      description: "Uses the shell",
      instructions: "Help.",
    });
    await waitForDatabase(
      async () =>
        (await prisma.run.count({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
        })) === 0,
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    await rpc(app, cookie, "computer/reset", { botId: bot.id });
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: bot.id } } },
    });
    expect(computer.controlHolder).not.toBe("user");
    expect(computer.controlLeaseId).toBeNull();
  });

  it("maintenance leaves a run waiting on control", async () => {
    const cookie = await signup(app, `maintenance-waiting-${stamp}@rakazo.test`, "Maintenance");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: "install the gsc cli and sign in",
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_takeover",
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    const runId = waiting.run?.id;
    if (!runId) throw new Error("waiting run missing");
    await waitForDatabase(async () => {
      const computer = await prisma.computer.findFirstOrThrow({
        where: { bots: { some: { id: bot.id } } },
      });
      return computer.controlHolder === "user" && computer.controlBotId === bot.id;
    });

    for (const proc of ["computer/update", "computer/recover", "computer/reset"] as const) {
      const response = await raw(app, cookie, proc, { botId: bot.id });
      expect(response.status).toBe(409);
    }

    const run = await prisma.run.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("waiting_takeover");
    const computer = await prisma.computer.findFirstOrThrow({
      where: { bots: { some: { id: bot.id } } },
    });
    expect(computer.controlHolder).toBe("user");
    expect(computer.controlLeaseId).not.toBeNull();
    expect(
      await prisma.computerUpdate.count({
        where: { botId: bot.id, status: { in: ["queued", "running", "completed"] } },
      }),
    ).toBe(0);
  });

  it("1+2: users are isolated and workspace bots share the Team Computer", async () => {
    const ada = await signup(app, `ada-j-${stamp}@rakazo.test`, "Ada Journey");
    const bob = await signup(app, `bob-j-${stamp}@rakazo.test`, "Bob Journey");

    const adaMe = await rpc<Me>(app, ada, "me");
    const bobMe = await rpc<Me>(app, bob, "me");
    expect(adaMe.spaceId).not.toBe(bobMe.spaceId);

    const chief = await rpc<Bot>(app, ada, "bots/create", {
      name: "Chief",
      title: "Chief of staff",
      description: "Keeps work moving",
      instructions: "",
      notifyOnFinish: true,
    });
    const coder = await rpc<Bot>(app, ada, "bots/create", {
      name: "Coder",
      title: "Engineer",
      description: "Writes code",
      instructions: "",
      notifyOnFinish: true,
    });
    const bobBot = await rpc<Bot>(app, bob, "bots/create", {
      name: "Chief",
      title: "Chief of staff",
      description: "Bob's bot",
      instructions: "",
      notifyOnFinish: true,
    });
    const [chiefRecord, coderRecord, bobRecord] = await Promise.all(
      [chief.id, coder.id, bobBot.id].map((id) =>
        prisma.bot.findUniqueOrThrow({ where: { id }, include: { computer: true } }),
      ),
    );
    expect(chief.computerMode).toBe("team");
    expect(coder.computerMode).toBe("team");
    expect(chiefRecord!.computerId).toBe(coderRecord!.computerId);
    expect(chiefRecord!.computerId).not.toBe(bobRecord!.computerId);

    const bobList = await rpc<Bot[]>(app, bob, "bots/list");
    expect(bobList.map((b) => b.id)).not.toContain(chief.id);
    const forbidden = await raw(app, bob, "bots/get", { botId: chief.id });
    expect(forbidden.status).toBeGreaterThanOrEqual(400);

    const pinned = await rpc<Bot>(app, ada, "bots/update", { botId: coder.id, pinned: true });
    expect(pinned.pinned).toBe(true);
    const [section, concurrentSection] = await Promise.all([
      rpc<{ id: string; name: string }>(app, ada, "botSections/create", {
        botId: chief.id,
        name: "Planning",
      }),
      rpc<{ id: string; name: string }>(app, ada, "botSections/create", {
        botId: coder.id,
        name: "Planning",
      }),
    ]);
    expect(section.name).toBe("Planning");
    expect(concurrentSection.id).toBe(section.id);
    expect(await rpc<Array<{ id: string }>>(app, ada, "botSections/list")).toEqual([
      expect.objectContaining({ id: section.id }),
    ]);
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.sectionId,
    ).toBe(section.id);
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === coder.id)?.sectionId,
    ).toBe(section.id);
    const foreignSection = await raw(app, bob, "bots/update", {
      botId: bobBot.id,
      sectionId: section.id,
    });
    expect(foreignSection.status).toBeGreaterThanOrEqual(400);
    expect(await rpc<unknown[]>(app, bob, "botSections/list")).toEqual([]);
    const renamed = await rpc<{ id: string; name: string }>(app, ada, "botSections/update", {
      sectionId: section.id,
      name: "Delivery",
    });
    expect(renamed).toMatchObject({ id: section.id, name: "Delivery" });
    expect(await rpc<Array<{ id: string; name: string }>>(app, ada, "botSections/list")).toEqual([
      expect.objectContaining({ id: section.id, name: "Delivery" }),
    ]);
    await rpc<{ id: string; name: string }>(app, ada, "botSections/create", {
      botId: coder.id,
      name: "Archive",
    });
    const renameClash = await raw(app, ada, "botSections/update", {
      sectionId: section.id,
      name: "Archive",
    });
    expect(renameClash.status).toBe(409);
    const foreignRename = await raw(app, bob, "botSections/update", {
      sectionId: section.id,
      name: "Stolen",
    });
    expect(foreignRename.status).toBeGreaterThanOrEqual(400);
    expect(await rpc<Array<{ id: string; name: string }>>(app, ada, "botSections/list")).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: section.id, name: "Delivery" })]),
    );
    const foreignDelete = await raw(app, bob, "botSections/remove", { sectionId: section.id });
    expect(foreignDelete.status).toBeGreaterThanOrEqual(400);
    expect(await rpc(app, ada, "botSections/remove", { sectionId: section.id })).toEqual({
      id: section.id,
      releasedBots: 1,
      releasedGroups: 0,
    });
    expect(
      (await rpc<Array<{ id: string }>>(app, ada, "botSections/list")).map((item) => item.id),
    ).not.toContain(section.id);
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.sectionId,
    ).toBeNull();
    const duplicate = await rpc<Bot>(app, ada, "bots/duplicate", { botId: chief.id });
    expect(duplicate).toMatchObject({
      name: "Chief copy",
      title: chief.title,
      description: chief.description,
      instructions: chief.instructions,
      notifyOnFinish: chief.notifyOnFinish,
      color: chief.color,
      pinned: false,
      sectionId: null,
      unread: false,
    });
    expect(duplicate.id).not.toBe(chief.id);
    expect((await rpc<Bot[]>(app, ada, "bots/list"))[0]?.id).toBe(coder.id);

    await sendAndWait(
      app,
      ada,
      chief.id,
      "write a file in your home called notes/result.txt that says isolation-ok",
    );
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.unread,
    ).toBe(true);
    await rpc(app, ada, "threads/markRead", { botId: chief.id });
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.unread,
    ).toBe(false);
    await rpc(app, ada, "threads/markUnread", { botId: chief.id });
    expect(
      (await rpc<Bot[]>(app, ada, "bots/list")).find((bot) => bot.id === chief.id)?.unread,
    ).toBe(true);
    await sendAndWait(app, ada, coder.id, "remember that coder prefers rust");

    const chiefFile = await rpc<{ path: string; content: string }>(app, ada, "computer/readFile", {
      botId: chief.id,
      path: "notes/result.txt",
    });
    expect(chiefFile.content).toContain("isolation-ok");
    const computer = await rpc<{ state: string }>(app, ada, "computer/status", { botId: chief.id });
    expect(computer.state).toBe("running");
    // Stop is refused while another bot's run still holds the shared computer.
    await waitForComputerRelease(coder.id);
    await rpc(app, ada, "computer/stop", { botId: chief.id });
    const persisted = await rpc<{ content: string }>(app, ada, "computer/readFile", {
      botId: chief.id,
      path: "notes/result.txt",
    });
    expect(persisted.content).toContain("isolation-ok");
    const coderMem = await rpc<Array<{ content: string }>>(app, ada, "memory/list", {
      botId: coder.id,
    });
    expect(coderMem.some((m) => m.content.toLowerCase().includes("rust"))).toBe(true);
    const dedicated = await rpc<Bot>(app, ada, "bots/setComputer", {
      botId: coder.id,
      mode: "dedicated",
    });
    expect(dedicated.computerMode).toBe("dedicated");
    const dedicatedRecord = await prisma.bot.findUniqueOrThrow({
      where: { id: coder.id },
      include: { computer: true },
    });
    expect(dedicatedRecord.computerId).not.toBe(chiefRecord!.computerId);
    await rpc<Bot>(app, ada, "bots/setComputer", { botId: coder.id, mode: "team" });
    const backOnTeam = await prisma.bot.findUniqueOrThrow({ where: { id: coder.id } });
    expect(backOnTeam.computerId).toBe(chiefRecord!.computerId);
    await rpc<Bot>(app, ada, "bots/setComputer", { botId: coder.id, mode: "dedicated" });
    const reusedDedicated = await prisma.bot.findUniqueOrThrow({ where: { id: coder.id } });
    expect(reusedDedicated.computerId).toBe(dedicatedRecord.computerId);
    expect(bobBot.id).not.toBe(chief.id);
  });

  it("guards memory edits by revision while preserving legacy clients", async () => {
    const cookie = await signup(app, `memory-revision-${stamp}@rakazo.test`, "Memory revisions");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Keeper",
      title: "Memory",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const [doc] = await rpc<Array<{ id: string; revision: number }>>(app, cookie, "memory/list", {
      botId: bot.id,
    });
    if (!doc) throw new Error("Missing seeded memory");
    await rpc(app, cookie, "memory/update", { documentId: doc.id, content: "A\nB" });
    const revisionCount = await prisma.memoryRevision.count({ where: { documentId: doc.id } });
    const stale = await raw(app, cookie, "memory/update", {
      documentId: doc.id,
      content: "A'",
      expectedRevision: doc.revision,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ json: { code: "CONFLICT" } });
    expect(await prisma.memoryRevision.count({ where: { documentId: doc.id } })).toBe(
      revisionCount,
    );
    expect(await prisma.memoryDocument.findUniqueOrThrow({ where: { id: doc.id } })).toMatchObject({
      content: "A\nB",
      revision: doc.revision + 1,
    });
    expect(
      await rpc(app, cookie, "memory/update", {
        documentId: doc.id,
        content: "current",
        expectedRevision: doc.revision + 1,
      }),
    ).toMatchObject({ content: "current", revision: doc.revision + 2 });
    expect(
      await rpc(app, cookie, "memory/update", { documentId: doc.id, content: "legacy" }),
    ).toMatchObject({ content: "legacy", revision: doc.revision + 3 });
  });

  it("keeps saved memory from triggering scripted run commands", async () => {
    const cookie = await signup(app, `memory-scripted-${stamp}@rakazo.test`, "Memory fixture");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Keeper",
      title: "Memory",
      description: "",
      instructions: "",
    });
    const [doc] = await rpc<Array<{ id: string }>>(app, cookie, "memory/list", {
      botId: bot.id,
    });
    await rpc(app, cookie, "memory/update", {
      documentId: doc!.id,
      content: "The phrase for the failure drill is “fail this run”.",
    });
    await sendAndWait(app, cookie, bot.id, "Are you ready?");
  });

  it("clears a conversation without removing the bot, computer, memory, or routines", async () => {
    const cookie = await signup(app, `clear-j-${stamp}@rakazo.test`, "Clear Journey");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Keeper",
      title: "Keeps its setup",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await sendAndWait(
      app,
      cookie,
      bot.id,
      "write a file in your home called notes/result.txt that says kept-after-clear",
    );
    const memories = await rpc<Array<{ id: string }>>(app, cookie, "memory/list", {
      botId: bot.id,
    });
    await rpc(app, cookie, "memory/update", {
      documentId: memories[0]!.id,
      content: "# Keeper\n\nRemember this after clearing.",
    });
    const routine = await rpc<{ id: string }>(app, cookie, "routines/create", {
      botId: bot.id,
      name: "Kept routine",
      prompt: "Check in",
      crons: ["0 9 * * 1"],
      timezone: "UTC",
      notify: false,
      active: false,
    });
    const thread = await prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    const task = {
      id: crypto.randomUUID(),
      spaceId: thread.spaceId,
      userId: thread.userId,
      botId: bot.id,
      threadId: thread.id,
      prompt: "queued before clear",
      status: "queued",
    };
    const run = await prisma.run.create({
      data: {
        spaceId: thread.spaceId,
        userId: thread.userId,
        botId: bot.id,
        threadId: thread.id,
        taskId: task.id,
        prompt: task.prompt,
        status: "queued",
        trigger: "user",
      },
    });
    await prisma.thread.update({
      where: { id: thread.id },
      data: {
        historyCompactedUpToSeq: 0,
        historyCompactionSummary: "summary that must be invalidated",
        historyCompactionGeneration: 3,
      },
    });

    await rpc(app, cookie, "threads/clear", { botId: bot.id });

    const snap = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(snap.messages).toEqual([]);
    expect(snap.run).toBeNull();
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await prisma.event.findMany({ where: { threadId: thread.id } })).toMatchObject([
      { type: "thread.cleared" },
    ]);
    // The deleted messages all count as compacted, so compaction cannot summarize them and
    // recall cannot treat the fresh conversation as having uncompacted history.
    const clearedThread = await prisma.thread.findUniqueOrThrow({ where: { id: thread.id } });
    expect(clearedThread.historyCompactedUpToSeq).toBe(clearedThread.nextMessageSeq - 1);
    expect(clearedThread.historyCompactionSummary).toBeNull();
    expect(clearedThread.historyCompactionGeneration).toBe(4);
    expect(await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(
      await prisma.run.findUniqueOrThrow({ where: { taskId: task.id }, omit: { prompt: false } }),
    ).toMatchObject({
      status: "cancelled",
    });
    expect(
      (await rpc<Bot[]>(app, cookie, "bots/list")).find((item) => item.id === bot.id),
    ).toMatchObject({
      preview: "",
      unread: false,
    });
    expect(
      await rpc(app, cookie, "computer/readFile", { botId: bot.id, path: "notes/result.txt" }),
    ).toMatchObject({ content: expect.stringContaining("kept-after-clear") });
    expect(await rpc(app, cookie, "memory/list", { botId: bot.id })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: expect.stringContaining("Remember this") }),
      ]),
    );
    expect(await rpc(app, cookie, "routines/list", { botId: bot.id })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: routine.id })]),
    );

    await expect(
      runAsSystem("background job run.continue", () =>
        appendEvent(appPrisma, {
          spaceId: thread.spaceId,
          threadId: thread.id,
          botId: bot.id,
          type: "thread.progress",
          runId: run.id,
          payload: { text: "stale output after clear" },
        }),
      ),
    ).rejects.toThrow(RunHistoryWriteError);
    await expect(
      runAsSystem("background job run.continue", () =>
        createThreadMessage(appPrisma, {
          threadId: thread.id,
          role: "bot",
          blocks: [{ kind: "text", text: "stale output after clear" }],
          runId: run.id,
        }),
      ),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(0);
    expect(await prisma.event.findMany({ where: { threadId: thread.id } })).toMatchObject([
      { type: "thread.cleared" },
    ]);

    const after = await sendAndWait(
      app,
      cookie,
      bot.id,
      "write a file in your home called notes/after-clear.txt that says hello-after-clear",
    );
    expect(after.messages.length).toBeGreaterThan(0);
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBeGreaterThan(0);
  });

  it("2b: two Team bots send at once on distinct screens", async () => {
    const cookie = await signup(app, `parallel-j-${stamp}@rakazo.test`, "Parallel");
    const writer = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Writer",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const researcher = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Researcher",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    const [writerSnap, researcherSnap] = await Promise.all([
      sendAndWait(app, cookie, writer.id, "observe your screen and type writer-desk"),
      sendAndWait(app, cookie, researcher.id, "observe your screen and type researcher-desk"),
    ]);
    expect(writerSnap.run?.status).toBe("completed");
    expect(researcherSnap.run?.status).toBe("completed");
    expect(
      (
        await rpc<{ busyBotName: string | null }>(app, cookie, "computer/status", {
          botId: writer.id,
        })
      ).busyBotName,
    ).toBeNull();
    expect(
      (
        await rpc<{ busyBotName: string | null }>(app, cookie, "computer/status", {
          botId: researcher.id,
        })
      ).busyBotName,
    ).toBeNull();
    const writerScreen = await rpc<{ url: string | null }>(app, cookie, "computer/screenUrl", {
      botId: writer.id,
    });
    const researcherScreen = await rpc<{ url: string | null }>(app, cookie, "computer/screenUrl", {
      botId: researcher.id,
    });
    const screenOf = (url: string | null) => {
      const sealed = new URL(url ?? "");
      const target = openScreenCapability(
        `${sealed.pathname}${sealed.search}`,
        resolveScreenProxySecret(),
      )?.target;
      return new URL(target?.path ?? "/", "http://screen.invalid").searchParams.get("screen");
    };
    expect(screenOf(writerScreen.url)).toBe(writer.id);
    expect(screenOf(researcherScreen.url)).toBe(researcher.id);
  });

  it("3: disconnect and reconnect from a cursor reconstructs the thread", async () => {
    const cookie = await signup(app, `cursor-j-${stamp}@rakazo.test`, "Cursor");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await sendAndWait(
      app,
      cookie,
      bot.id,
      "write a file in your home called notes/result.txt that says reconnect-ok",
    );
    const snap = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(snap.messages.map((m) => m.seq)).toEqual(
      [...snap.messages].map((m) => m.seq).sort((a, b) => a - b),
    );
    expect(snap.messages.some((m) => JSON.stringify(m.blocks).includes("reconnect-ok"))).toBe(true);
    const again = await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id });
    expect(again.messages.length).toBe(snap.messages.length);
  });

  it("4: takeover login then resume without exposing credentials", async () => {
    const cookie = await signup(app, `takeover-j-${stamp}@rakazo.test`, "Takeover");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: "install the gsc cli and sign in",
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_takeover",
    );
    expect(JSON.stringify(waiting.messages)).not.toMatch(/password|secret|token/i);
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    await rpc(app, cookie, "computer/release", { botId: bot.id, reason: "done" });
    const done = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
    );
    expect(JSON.stringify(done.messages).toLowerCase()).toMatch(/signed in|session/);
    expect(done.run?.status ?? "completed").not.toBe("waiting_takeover");

    const releaseEvents = await prisma.event.count({
      where: { botId: bot.id, type: "computer.takeover.released" },
    });
    await rpc(app, cookie, "computer/release", { botId: bot.id });
    expect(
      await prisma.event.count({
        where: { botId: bot.id, type: "computer.takeover.released" },
      }),
    ).toBe(releaseEvents);
  });

  it("4d: skipping takeover resumes without treating login as done", async () => {
    const cookie = await signup(app, `takeover-skip-j-${stamp}@rakazo.test`, "Skip Takeover");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: "install the gsc cli and sign in",
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_takeover",
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    await rpc(app, cookie, "computer/takeover", { botId: bot.id });
    await rpc(app, cookie, "computer/release", { botId: bot.id, reason: "skipped" });
    const done = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
    );
    expect(JSON.stringify(done.messages).toLowerCase()).toMatch(/skipped/);
    expect(JSON.stringify(done.messages).toLowerCase()).not.toMatch(/signed in/);
    expect(done.run?.status ?? "completed").not.toBe("waiting_takeover");
    const released = await prisma.event.findFirst({
      where: { botId: bot.id, type: "computer.takeover.released" },
      orderBy: { createdAt: "desc" },
    });
    expect(released).toMatchObject({
      runId: waiting.run?.id,
      payload: { reason: "skipped" },
    });
  });

  it("4e: deleting a group with a run waiting on takeover frees its bot's computer", async () => {
    const cookie = await signup(app, `takeover-group-delete-${stamp}@rakazo.test`, "Group Delete");
    const createBot = (name: string) =>
      rpc<Bot>(app, cookie, "bots/create", {
        name,
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
    const chief = await createBot("Chief");
    const mate = await createBot("Mate");
    const group = await rpc<{ id: string; threadId: string }>(app, cookie, "groups/create", {
      name: "Launch room",
      botIds: [chief.id, mate.id],
    });
    await rpc(app, cookie, "threads/send", {
      groupId: group.id,
      text: "@Chief install the gsc cli and sign in",
    });
    let waitingRunId: string | undefined;
    await waitForDatabase(async () => {
      const run = await prisma.run.findFirst({
        where: { threadId: group.threadId, botId: chief.id, status: "waiting_takeover" },
        select: { id: true },
      });
      waitingRunId = run?.id;
      return Boolean(run);
    });
    // The takeover holds Chief's computer for a day.
    const held = await prisma.computerExecutionLease.findFirstOrThrow({
      where: { botId: chief.id, runId: waitingRunId },
    });
    expect(held.expiresAt.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);

    await rpc(app, cookie, "groups/remove", { groupId: group.id });

    expect(await prisma.run.findUnique({ where: { id: waitingRunId } })).toBeNull();
    // Chief's next run, in its own chat, takes the computer instead of waiting a day for it.
    const direct = await sendAndWait(app, cookie, chief.id, "hello again");
    expect(direct.run.status).toBe("completed");
    expect(
      await prisma.computerExecutionLease.findUniqueOrThrow({ where: { id: held.id } }),
    ).toMatchObject({ runId: direct.run.id, fence: held.fence + 1 });
  });

  it("4b: control lapses when the page stops checking in, and the bot keeps waiting", async () => {
    const cookie = await signup(app, `takeover-expiry-j-${stamp}@rakazo.test`, "Expiry");
    const bot = await rpc<Bot>(app, cookie, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await rpc(app, cookie, "threads/send", {
      botId: bot.id,
      text: "install the gsc cli and sign in",
    });
    const waiting = await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => snap.run?.status === "waiting_takeover",
    );
    await rpc(app, cookie, "computer/boot", { botId: bot.id });
    const lease = await rpc<{ leaseId: string; expiresAt: string }>(
      app,
      cookie,
      "computer/takeover",
      { botId: bot.id },
    );
    expect(new Date(lease.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(90_000);
    expect(
      (await rpc<{ url: string | null }>(app, cookie, "computer/screenUrl", { botId: bot.id })).url,
    ).toContain("view_only=false");
    await rpc(app, cookie, "computer/input", {
      botId: bot.id,
      kind: "key",
      payload: { key: "a" },
    });

    // The page went quiet for a minute.
    await prisma.computer.updateMany({
      where: { controlLeaseId: lease.leaseId },
      data: { controlLeaseExpiresAt: new Date(Date.now() - 1_000) },
    });
    expect(
      (await rpc<{ controlHolder: string }>(app, cookie, "computer/status", { botId: bot.id }))
        .controlHolder,
    ).toBe("none");
    await waitForDatabase(async () => {
      const storedBot = await prisma.bot.findUniqueOrThrow({
        where: { id: bot.id },
        include: { computer: true },
      });
      return storedBot.computer?.controlLeaseId === null;
    });
    expect(
      (await rpc<{ url: string | null }>(app, cookie, "computer/screenUrl", { botId: bot.id })).url,
    ).toContain("view_only=true");
    expect(
      (
        await raw(app, cookie, "computer/input", {
          botId: bot.id,
          kind: "key",
          payload: { key: "b" },
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      await prisma.event.findFirst({
        where: { botId: bot.id, type: "computer.takeover.released" },
        orderBy: { createdAt: "desc" },
      }),
    ).toMatchObject({ payload: { reason: "expired" } });
    // Only Done or Skip answers the bot.
    expect((await prisma.run.findUniqueOrThrow({ where: { id: waiting.run!.id } })).status).toBe(
      "waiting_takeover",
    );
    await rpc(app, cookie, "computer/release", { botId: bot.id, reason: "skipped" });
    await waitFor(
      app,
      cookie,
      bot.id,
      (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
    );
  });
});
