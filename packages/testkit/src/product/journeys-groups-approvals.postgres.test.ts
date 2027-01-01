import { runJobKey } from "@rakazo/adapter-kit";
import { handoffToGroupBot, organizeBot } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { createThreadEvents, createThreadMessage, runAsSystem } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { App, Bot, JourneysHandles, Me, Snap } from "./journeys-harness.js";
import {
  describeJourneys,
  raw,
  signup,
  useJourneysHarness,
  waitForDatabase,
} from "./journeys-harness.js";

describeJourneys(
  "required product journeys: groups, teaching, approvals, and bot management",
  () => {
    let app: App;
    let prisma: JourneysHandles["prisma"];
    let appPrisma: JourneysHandles["appPrisma"];
    let executor: JourneysHandles["executor"];
    let jobs: JourneysHandles["jobs"];
    const { connector, stamp, rpc, sendAndWait, sendGroupAndWait, waitFor, answerPendingApproval } =
      useJourneysHarness((handles) => {
        ({ app, prisma, appPrisma, executor, jobs } = handles);
      });

    it("54: group chats share one transcript with mentions and handoffs", async () => {
      const ada = await signup(app, `ada-g-${stamp}@rakazo.test`, "Ada Groups");
      const adaMe = await rpc<Me>(app, ada, "me");
      const botA = await rpc<Bot>(app, ada, "bots/create", {
        name: "BotA",
        title: "Researcher",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const botB = await rpc<Bot>(app, ada, "bots/create", {
        name: "BotB",
        title: "Writer",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const botC = await rpc<Bot>(app, ada, "bots/create", {
        name: "Writer",
        title: "Editor",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const botD = await rpc<Bot>(app, ada, "bots/create", {
        name: "Research Writer",
        title: "Analyst",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const group = await rpc<{ id: string; threadId: string; members: Array<{ botId: string }> }>(
        app,
        ada,
        "groups/create",
        { name: "Research squad", botIds: [botA.id, botB.id, botC.id, botD.id] },
      );
      const listed = await rpc<Array<{ id: string }>>(app, ada, "groups/list");
      expect(listed.some((row) => row.id === group.id)).toBe(true);
      expect((await rpc<Bot[]>(app, ada, "bots/list")).map((b) => b.id)).toEqual(
        expect.arrayContaining([botA.id, botB.id, botC.id, botD.id]),
      );

      await sendGroupAndWait(app, ada, group.id, "@BotA gather sources. @BotB summarize.");
      const mentioned = await rpc<Snap & { threadId: string }>(app, ada, "threads/get", {
        groupId: group.id,
      });
      expect(new Set(mentioned.messages.map((m) => m.seq)).size).toBeGreaterThan(0);
      const runsAfterMention = await prisma.run.findMany({
        where: { threadId: group.threadId, botId: { in: [botA.id, botB.id] } },
        orderBy: { createdAt: "desc" },
        take: 4,
      });
      expect(runsAfterMention.some((run) => run.botId === botA.id)).toBe(true);
      expect(runsAfterMention.some((run) => run.botId === botB.id)).toBe(true);

      const countUserRuns = async (botId: string) =>
        prisma.run.count({
          where: { threadId: group.threadId, trigger: "user", botId },
        });
      const memberIds = [botA.id, botB.id, botC.id, botD.id];
      const userRunsBefore = await Promise.all(memberIds.map(countUserRuns));
      const otherRunsBefore = await prisma.run.count({
        where: { threadId: group.threadId, trigger: { not: "user" } },
      });
      await sendGroupAndWait(app, ada, group.id, "hello team");
      // A message that names nobody reaches every member once; their replies wake no one.
      expect(await Promise.all(memberIds.map(countUserRuns))).toEqual(
        userRunsBefore.map((count) => count + 1),
      );
      expect(
        await prisma.run.count({ where: { threadId: group.threadId, trigger: { not: "user" } } }),
      ).toBe(otherRunsBefore);
      const hello = await prisma.run.findMany({
        where: { threadId: group.threadId, botId: { in: memberIds } },
        orderBy: { createdAt: "desc" },
        take: memberIds.length,
        select: { groupReplyOptional: true },
      });
      expect(hello.map((run) => run.groupReplyOptional)).toEqual([true, true, true, true]);

      await sendGroupAndWait(
        app,
        ada,
        group.id,
        "@BotA hand this to Writer for the draft",
        botA.id,
      );
      const handoffSnap = await rpc<Snap>(app, ada, "threads/get", { groupId: group.id });
      const handoffAt = handoffSnap.messages.findIndex((message) =>
        (message.blocks as Array<{ kind?: string }>).some((block) => block.kind === "handoff"),
      );
      expect(handoffAt).toBeGreaterThan(-1);
      // What the bot wrote before handing off is its stage's result, posted ahead of the handoff.
      expect(
        handoffSnap.messages
          .slice(0, handoffAt)
          .some((message) =>
            (message.blocks as Array<{ kind?: string; text?: string }>).some(
              (block) => block.text === "handing this off in the group thread.",
            ),
          ),
      ).toBe(true);

      const groupAsk = await rpc<{ runId: string }>(app, ada, "threads/send", {
        groupId: group.id,
        text: "@Research Writer ask me which city to use",
      });
      await waitForDatabase(async () => {
        const run = await prisma.run.findUnique({ where: { id: groupAsk.runId } });
        return run?.status === "waiting_input";
      });
      const groupsWithActiveMember = await rpc<
        Array<{ id: string; members: Array<{ botId: string; status?: string }> }>
      >(app, ada, "groups/list");
      expect(
        groupsWithActiveMember
          .find((listedGroup) => listedGroup.id === group.id)
          ?.members.find((member) => member.botId === botD.id)?.status,
      ).toBe("waiting_input");
      const activeGroupSnapshot = await rpc<{
        members?: Array<{ botId: string; status?: string }>;
      }>(app, ada, "threads/get", { groupId: group.id });
      expect(activeGroupSnapshot.members?.find((member) => member.botId === botD.id)?.status).toBe(
        "waiting_input",
      );
      const concurrentTask = {
        id: crypto.randomUUID(),
        spaceId: botA.spaceId,
        botId: botA.id,
        threadId: group.threadId,
        userId: adaMe.userId,
        prompt: "concurrent work",
        status: "running",
      };
      const concurrentRun = await prisma.run.create({
        data: {
          spaceId: botA.spaceId,
          botId: botA.id,
          threadId: group.threadId,
          taskId: concurrentTask.id,
          prompt: concurrentTask.prompt,
          userId: adaMe.userId,
          status: "running",
          trigger: "user",
          createdAt: new Date(Date.now() + 1_000),
        },
      });
      const askSnapshot = await rpc<Snap>(app, ada, "threads/get", { groupId: group.id });
      // Waiting asks win the headline run even when a newer busy run exists.
      expect(askSnapshot.run?.id).toBe(groupAsk.runId);
      expect(askSnapshot.activeRuns?.some((run) => run.id === concurrentRun.id)).toBe(true);
      expect(askSnapshot.activeRuns?.some((run) => run.id === groupAsk.runId)).toBe(true);
      const askMessage = askSnapshot.messages.find(
        (message) =>
          message.runId === groupAsk.runId &&
          message.blocks.some((block) => block.kind === "ask" && block.status !== "answered"),
      );
      expect(askMessage).toBeTruthy();
      await rpc(app, ada, "threads/answer", {
        groupId: group.id,
        runId: groupAsk.runId,
        messageId: askMessage!.id,
        answer: "Paris",
      });
      await waitForDatabase(async () => {
        const run = await prisma.run.findUnique({ where: { id: groupAsk.runId } });
        return run?.status === "completed";
      });
      const answerEvent = await prisma.event.findFirstOrThrow({
        where: {
          threadId: group.threadId,
          runId: groupAsk.runId,
          type: "thread.message.updated",
        },
        orderBy: { seq: "desc" },
      });
      expect(answerEvent.botId).toBe(botD.id);
      await prisma.$transaction(async (tx) => {
        await tx.run.update({
          where: { id: concurrentRun.id },
          data: { status: "cancelled", completedAt: new Date() },
        });
        await tx.run.update({
          where: { taskId: concurrentTask.id },
          data: { status: "cancelled" },
        });
      });

      const staleTask = {
        id: crypto.randomUUID(),
        spaceId: botB.spaceId,
        botId: botB.id,
        threadId: group.threadId,
        userId: adaMe.userId,
        prompt: "stale handoff",
        status: "running",
      };
      const staleRun = await prisma.run.create({
        data: {
          spaceId: botB.spaceId,
          botId: botB.id,
          threadId: group.threadId,
          taskId: staleTask.id,
          prompt: staleTask.prompt,
          userId: adaMe.userId,
          status: "running",
          trigger: "user",
        },
      });
      const replayNonce = `group-replay-${stamp}`;
      const firstSend = await rpc<{ runId: string; runIds?: string[] }>(app, ada, "threads/send", {
        groupId: group.id,
        text: "@BotA gather updates. @BotB compare them.",
        clientNonce: replayNonce,
      });
      await rpc(app, ada, "groups/update", {
        groupId: group.id,
        botIds: [botA.id, botC.id, botD.id],
      });
      expect((await prisma.run.findUniqueOrThrow({ where: { id: staleRun.id } })).status).toBe(
        "cancelled",
      );
      const replayedSend = await rpc<{ runId: string; runIds?: string[] }>(
        app,
        ada,
        "threads/send",
        {
          groupId: group.id,
          text: "this changed text must not create another message",
          clientNonce: replayNonce,
        },
      );
      expect(replayedSend.runId).toBe(firstSend.runId);
      expect(replayedSend.runIds).toEqual(firstSend.runIds);
      const replayMessage = await prisma.message.findUniqueOrThrow({
        where: { threadId_clientNonce: { threadId: group.threadId, clientNonce: replayNonce } },
        include: { sourceRuns: true },
      });
      expect(replayMessage.sourceRuns).toHaveLength(1);
      await expect(
        prisma.steeringMessage.findUniqueOrThrow({
          where: { messageId_botId: { messageId: replayMessage.id, botId: botB.id } },
        }),
      ).resolves.toMatchObject({ runId: staleRun.id, claimedAt: null });
      expect(
        await prisma.message.count({
          where: { threadId: group.threadId, clientNonce: replayNonce },
        }),
      ).toBe(1);
      const messageEvents = await prisma.event.findMany({
        where: { threadId: group.threadId, type: "thread.message.created" },
        select: { payload: true },
      });
      expect(
        messageEvents.filter(
          (event) =>
            (event.payload as { messageId?: string } | null)?.messageId === replayMessage.id,
        ),
      ).toHaveLength(1);

      const staleHandoff = await runAsSystem("background job run.continue", () =>
        handoffToGroupBot(
          { prisma: appPrisma, events: createThreadEvents(appPrisma), jobs },
          {
            id: staleRun.id,
            spaceId: botB.spaceId,
            threadId: group.threadId,
            botId: botB.id,
            userId: staleTask.userId,
          },
          group.id,
          { bot_id: botC.id, message: "should be rejected" },
        ),
      );
      expect(staleHandoff).toEqual({ error: "source run is no longer active" });

      const crossThread = await rpc<{ runId: string }>(app, ada, "threads/send", {
        botId: botC.id,
        text: "the same nonce is valid in a different thread",
        clientNonce: replayNonce,
      });
      expect(crossThread.runId).not.toBe(firstSend.runId);

      const attachmentText = "group attachment content";
      const artifact = await rpc<{ id: string }>(app, ada, "artifacts/create", {
        groupId: group.id,
        name: "group-note.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from(attachmentText).toString("base64"),
      });
      const attached = await rpc<{ runId: string }>(app, ada, "threads/send", {
        groupId: group.id,
        text: "@Research Writer inspect the attachment",
        artifactIds: [artifact.id],
      });
      await waitForDatabase(async () => {
        const run = await prisma.run.findUnique({ where: { id: attached.runId } });
        return Boolean(run && ["completed", "failed", "cancelled"].includes(run.status));
      });
      expect(await prisma.run.findUniqueOrThrow({ where: { id: attached.runId } })).toMatchObject({
        botId: botD.id,
        status: "completed",
        error: null,
      });
      const downloaded = await rpc<{ contentBase64: string }>(app, ada, "artifacts/get", {
        groupId: group.id,
        artifactId: artifact.id,
      });
      expect(Buffer.from(downloaded.contentBase64, "base64").toString()).toBe(attachmentText);

      const artifactOwnerId = (
        await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })
      ).botId;
      if (!artifactOwnerId) throw new Error("Group artifact is missing its uploader");
      const remainingGroupBotIds = [botA.id, botC.id, botD.id].filter(
        (botId) => botId !== artifactOwnerId,
      );
      expect(remainingGroupBotIds).toHaveLength(2);
      await rpc(app, ada, "groups/update", {
        groupId: group.id,
        botIds: remainingGroupBotIds,
      });
      await rpc(app, ada, "bots/remove", { botId: artifactOwnerId, deleteMemories: true });
      expect(await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).toMatchObject(
        {
          botId: null,
          groupId: group.id,
        },
      );
      const downloadedAfterUploaderRemoval = await rpc<{ contentBase64: string }>(
        app,
        ada,
        "artifacts/get",
        { groupId: group.id, artifactId: artifact.id },
      );
      expect(Buffer.from(downloadedAfterUploaderRemoval.contentBase64, "base64").toString()).toBe(
        attachmentText,
      );

      const archiveMember = await rpc<Bot>(app, ada, "bots/create", {
        name: "Archive Member",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const archivePartner = await rpc<Bot>(app, ada, "bots/create", {
        name: "Archive Partner",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const archiveGroup = await rpc<{ id: string }>(app, ada, "groups/create", {
        name: "Archive invariant",
        botIds: [archiveMember.id, archivePartner.id],
      });
      const archiveThread = await prisma.thread.findUniqueOrThrow({
        where: { groupId: archiveGroup.id },
        select: { id: true },
      });
      await rpc(app, ada, "bots/archive", { botId: archiveMember.id });
      expect(
        await prisma.chatGroup.findUniqueOrThrow({
          where: { id: archiveGroup.id },
          include: { members: true, thread: { select: { id: true } } },
        }),
      ).toMatchObject({
        members: expect.arrayContaining([
          expect.objectContaining({ botId: archiveMember.id }),
          expect.objectContaining({ botId: archivePartner.id }),
        ]),
        thread: archiveThread,
      });
      const groupsWhileUndersized = await rpc<Array<{ id: string }>>(app, ada, "groups/list");
      expect(groupsWhileUndersized.some((row) => row.id === archiveGroup.id)).toBe(false);
      await expect(rpc(app, ada, "threads/get", { groupId: archiveGroup.id })).rejects.toThrow();
      await expect(
        rpc(app, ada, "threads/send", {
          groupId: archiveGroup.id,
          text: "This hidden group must not run with one active member",
        }),
      ).rejects.toThrow();
      await rpc(app, ada, "bots/restore", { botId: archiveMember.id });
      const restoredArchiveGroup = await rpc<
        Array<{ id: string; members: Array<{ botId: string }> }>
      >(app, ada, "groups/list");
      expect(restoredArchiveGroup.find((row) => row.id === archiveGroup.id)?.members).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ botId: archiveMember.id }),
          expect.objectContaining({ botId: archivePartner.id }),
        ]),
      );
      const archiveThird = await rpc<Bot>(app, ada, "bots/create", {
        name: "Archive Third",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      await rpc(app, ada, "groups/update", {
        groupId: archiveGroup.id,
        botIds: [archiveMember.id, archivePartner.id, archiveThird.id],
      });
      await rpc(app, ada, "bots/archive", { botId: archiveMember.id });
      const dissolvingRun = await prisma.run.create({
        data: {
          spaceId: archivePartner.spaceId,
          botId: archivePartner.id,
          threadId: archiveThread.id,
          prompt: "fake active work while deleting a group member",
          userId: adaMe.userId,
          status: "running",
          trigger: "user",
        },
      });
      await rpc(app, ada, "bots/remove", { botId: archiveThird.id, deleteMemories: true });
      expect(await prisma.chatGroup.findUnique({ where: { id: archiveGroup.id } })).toBeNull();
      expect(await prisma.run.findUnique({ where: { id: dissolvingRun.id } })).toBeNull();
      await rpc(app, ada, "bots/restore", { botId: archiveMember.id });
      expect(await prisma.chatGroup.findUnique({ where: { id: archiveGroup.id } })).toBeNull();

      const deletionPartner = await rpc<Bot>(app, ada, "bots/create", {
        name: "Deletion Partner",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const deletionGroup = await rpc<{ id: string }>(app, ada, "groups/create", {
        name: "Deletion invariant",
        botIds: [botB.id, deletionPartner.id],
      });
      await expect(prisma.bot.delete({ where: { id: botB.id } })).rejects.toThrow();
      expect(await prisma.chatGroup.findUnique({ where: { id: deletionGroup.id } })).not.toBeNull();
      await rpc(app, ada, "bots/remove", { botId: botB.id, deleteMemories: true });
      expect(await prisma.chatGroup.findUnique({ where: { id: deletionGroup.id } })).toBeNull();

      await rpc(app, ada, "groups/remove", { groupId: group.id });
      expect(await prisma.artifact.findUnique({ where: { id: artifact.id } })).toBeNull();
      const remainingBotIds = (await rpc<Bot[]>(app, ada, "bots/list")).map((bot) => bot.id);
      expect(remainingBotIds).toEqual(
        expect.arrayContaining([
          ...remainingGroupBotIds,
          deletionPartner.id,
          archiveMember.id,
          archivePartner.id,
        ]),
      );
      expect(remainingBotIds).not.toContain(artifactOwnerId);
    });

    it("17: teach a task end to end", async () => {
      const cookie = await signup(app, `teach-j-${stamp}@rakazo.test`, "Teach Ada");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Teacher",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      await rpc(app, cookie, "computer/boot", { botId: bot.id });
      await rpc(app, cookie, "computer/takeover", { botId: bot.id });
      void rpc(app, cookie, "threads/send", {
        botId: bot.id,
        text: "keep working until I stop you",
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const skill = await rpc<{
        id: string;
        status: string;
        playbook: { steps: string[] };
        recording: { events: Array<{ kind: string }> };
      }>(app, cookie, "skills/start", {
        botId: bot.id,
        goal: "Export weekly CRM list",
      });
      expect(skill.status).toBe("recording");
      await rpc(app, cookie, "computer/input", {
        botId: bot.id,
        kind: "pointer",
        payload: { x: 120, y: 40, button: "left", type: "click" },
      });
      await rpc(app, cookie, "computer/input", {
        botId: bot.id,
        kind: "key",
        payload: { key: "x" },
      });
      const blocked = await raw(app, cookie, "threads/send", {
        botId: bot.id,
        text: "please act now",
      });
      expect(blocked.status).toBeGreaterThanOrEqual(400);
      const stopped = await rpc<{
        status: string;
        playbook: { steps: string[] };
        recording: { events: Array<{ kind: string }>; snapshots: Array<{ summary: string }> };
      }>(app, cookie, "skills/stop", { skillId: skill.id });
      expect(stopped.status).toBe("draft");
      expect(stopped.playbook.steps.join(" ")).toMatch(/Click|120|40|x/i);
      expect(stopped.recording.events.some((event) => event.kind === "pointer")).toBe(true);
      expect(stopped.recording.snapshots.length).toBeGreaterThanOrEqual(2);
      const computerAfterStop = await rpc<{ controlHolder: string; controlBotId: string | null }>(
        app,
        cookie,
        "computer/status",
        { botId: bot.id },
      );
      expect(computerAfterStop.controlHolder).toBe("none");
      expect(computerAfterStop.controlBotId).toBeNull();
      await rpc(app, cookie, "skills/updateDraft", {
        skillId: skill.id,
        name: "Export weekly CRM list",
        playbook: stopped.playbook,
      });
      const saved = await rpc<{ status: string; name: string }>(app, cookie, "skills/save", {
        skillId: skill.id,
        name: "Export weekly CRM list",
      });
      expect(saved.status).toBe("saved");
      const listed = await rpc<Array<{ id: string; name: string }>>(app, cookie, "skills/list", {
        botId: bot.id,
      });
      expect(listed.some((row) => row.id === skill.id)).toBe(true);
      const testRun = await rpc<{ runId: string }>(app, cookie, "skills/testRun", {
        skillId: skill.id,
      });
      expect(testRun.runId).toBeTruthy();
      await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      await sendAndWait(app, cookie, bot.id, "run Export weekly CRM list");
      const messages = (await rpc<Snap>(app, cookie, "threads/get", { botId: bot.id })).messages;
      const botText = JSON.stringify(messages);
      expect(botText.toLowerCase()).toContain("taught skill");
    });

    it("18: teaching expiry auto-stops recording", async () => {
      vi.stubEnv("TEACH_RECORDING_TTL_MS", "1000");
      const cookie = await signup(app, `teach-exp-j-${stamp}@rakazo.test`, "Teach Exp Ada");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Timer",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      await rpc(app, cookie, "computer/boot", { botId: bot.id });
      await rpc(app, cookie, "computer/takeover", { botId: bot.id });
      const skill = await rpc<{ id: string; status: string }>(app, cookie, "skills/start", {
        botId: bot.id,
        goal: "Timed demo",
      });
      await vi.waitFor(
        async () => {
          const current = await rpc<{ status: string }>(app, cookie, "skills/get", {
            skillId: skill.id,
          });
          expect(["draft", "drafting"].includes(current.status)).toBe(true);
        },
        { timeout: 5_000, interval: 50 },
      );
    });

    it("18b: closing the screen mid-teaching hands back control and saves the recording", async () => {
      const cookie = await signup(app, `teach-close-j-${stamp}@rakazo.test`, "Teach Close");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Closer",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      await rpc(app, cookie, "computer/boot", { botId: bot.id });
      const lease = await rpc<{ leaseId: string }>(app, cookie, "computer/takeover", {
        botId: bot.id,
      });
      const skill = await rpc<{ id: string }>(app, cookie, "skills/start", {
        botId: bot.id,
        goal: "Close demo",
      });
      // Teaching records under the person's own control.
      const stored = await prisma.taughtSkill.findUniqueOrThrow({ where: { id: skill.id } });
      expect((stored.recording as { controlLeaseId?: string }).controlLeaseId).toBe(lease.leaseId);

      // Closing the screen hands control back, which ends the recording as a saved draft.
      await rpc(app, cookie, "computer/release", { botId: bot.id });
      expect(
        await prisma.computer.findFirstOrThrow({ where: { bots: { some: { id: bot.id } } } }),
      ).toMatchObject({ controlHolder: "none", controlLeaseId: null });
      const ended = await rpc<{ status: string }>(app, cookie, "skills/get", { skillId: skill.id });
      expect(ended.status).toBe("draft");
    });

    it("18d: stopping the computer mid-teaching ends control and saves the recording", async () => {
      const cookie = await signup(app, `teach-stop-j-${stamp}@rakazo.test`, "Teach Stop");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Stopper",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      await rpc(app, cookie, "computer/boot", { botId: bot.id });
      await rpc(app, cookie, "computer/takeover", { botId: bot.id });
      const skill = await rpc<{ id: string }>(app, cookie, "skills/start", {
        botId: bot.id,
        goal: "Stop demo",
      });
      await rpc(app, cookie, "computer/stop", { botId: bot.id });
      expect(
        await prisma.computer.findFirstOrThrow({ where: { bots: { some: { id: bot.id } } } }),
      ).toMatchObject({ controlHolder: "none", controlLeaseId: null });
      expect((await prisma.taughtSkill.findUniqueOrThrow({ where: { id: skill.id } })).status).toBe(
        "draft",
      );
    });

    it("18c: a stale lease's expiry leaves a recording bound to another lease alone", async () => {
      const cookie = await signup(app, `teach-stale-j-${stamp}@rakazo.test`, "Teach Stale");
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
      await rpc(app, cookie, "computer/boot", { botId: writer.id });
      await rpc(app, cookie, "computer/takeover", { botId: writer.id });
      const mine = await rpc<{ id: string }>(app, cookie, "skills/start", {
        botId: writer.id,
        goal: "Mine",
      });
      // Another member's recording, made under a lease of its own.
      const theirs = await prisma.taughtSkill.create({
        data: {
          spaceId: (await prisma.bot.findUniqueOrThrow({ where: { id: researcher.id } })).spaceId,
          botId: researcher.id,
          userId: (await prisma.bot.findUniqueOrThrow({ where: { id: researcher.id } })).userId,
          goal: "Theirs",
          status: "recording",
          recording: { events: [], snapshots: [], controlLeaseId: "another-members-lease" },
          startedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      // The writer's lease lapses and its expiry runs.
      const computer = await prisma.computer.findFirstOrThrow({
        where: { bots: { some: { id: writer.id } } },
      });
      await prisma.computer.update({
        where: { id: computer.id },
        data: { controlLeaseExpiresAt: new Date(Date.now() - 1_000) },
      });
      expect(
        (await rpc<{ controlHolder: string }>(app, cookie, "computer/status", { botId: writer.id }))
          .controlHolder,
      ).toBe("none");
      expect((await prisma.taughtSkill.findUniqueOrThrow({ where: { id: mine.id } })).status).toBe(
        "draft",
      );
      expect(
        (await prisma.taughtSkill.findUniqueOrThrow({ where: { id: theirs.id } })).status,
      ).toBe("recording");
    });

    it("19: in Ask mode, destination writes pause for approval before side effects", async () => {
      const cookie = await signup(app, `approval-j-${stamp}@rakazo.test`, "Approval");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Chief",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const recordsBefore = connector.records.length;

      const sent = await rpc<{ runId: string }>(app, cookie, "threads/send", {
        botId: bot.id,
        text: "write this to the destination crm as a note",
      });
      const waiting = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => snap.run?.status === "waiting_input",
      );
      expect(JSON.stringify(waiting.messages)).toMatch(/allow once|review before/i);
      expect(connector.records).toHaveLength(recordsBefore);
      await answerPendingApproval(app, cookie, bot.id, sent.runId, "allow", waiting);
      await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      expect(connector.records.length).toBeGreaterThan(recordsBefore);

      const task = await prisma.run.findFirstOrThrow({
        where: { id: sent.runId },
        select: { prompt: true },
      });
      expect(task.prompt).toBe("write this to the destination crm as a note");

      const recordsAfterAllow = connector.records.length;
      const second = await rpc<{ runId: string }>(app, cookie, "threads/send", {
        botId: bot.id,
        text: "write this to the destination crm as a note again",
      });
      const waitingAgain = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => snap.run?.status === "waiting_input",
      );
      await answerPendingApproval(app, cookie, bot.id, second.runId, "deny", waitingAgain);
      const denied = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      expect(connector.records).toHaveLength(recordsAfterAllow);
      expect(denied.run?.status ?? "completed").toBe("completed");
      const deniedEffect = await prisma.externalEffect.findFirst({
        where: { runId: second.runId, kind: "destination.write" },
      });
      expect(deniedEffect?.status).toBe("denied");
    });

    it("19b: stopping a run with an open approval card settles its effect", async () => {
      const cookie = await signup(app, `approval-stop-j-${stamp}@rakazo.test`, "ApprovalStop");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Chief",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const sent = await rpc<{ runId: string }>(app, cookie, "threads/send", {
        botId: bot.id,
        text: "write this to the destination crm as a note",
      });
      await waitFor(app, cookie, bot.id, (snap) => snap.run?.status === "waiting_input");
      expect(
        (
          await prisma.externalEffect.findFirstOrThrow({
            where: { runId: sent.runId, kind: "destination.write" },
          })
        ).status,
      ).toBe("intended");

      await rpc(app, cookie, "threads/stop", { botId: bot.id });

      const effect = await prisma.externalEffect.findFirstOrThrow({
        where: { runId: sent.runId, kind: "destination.write" },
      });
      expect(effect.status).toBe("denied");
    });

    it("20: always allow runs a tool without a card, and a block refuses it in every mode", async () => {
      const cookie = await signup(app, `always-j-${stamp}@rakazo.test`, "Always");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Chief",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const recordsBefore = connector.records.length;

      const first = await rpc<{ runId: string }>(app, cookie, "threads/send", {
        botId: bot.id,
        text: "write this to the destination crm as a note",
      });
      const waiting = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => snap.run?.status === "waiting_input",
      );
      await answerPendingApproval(app, cookie, bot.id, first.runId, "always", waiting);
      await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      expect(connector.records.length).toBe(recordsBefore + 1);

      await sendAndWait(app, cookie, bot.id, "write this to the destination crm once more");
      expect(connector.records.length).toBe(recordsBefore + 2);

      await rpc(app, cookie, "approvalRules/set", {
        effect: "deny",
        matchKind: "tool",
        matchValue: "destination.write",
      });
      for (const mode of ["ask", "never"]) {
        await rpc(app, cookie, "autoReview/set", { mode });
        const blocked = await sendAndWait(
          app,
          cookie,
          bot.id,
          `write this to the destination crm while it is blocked in ${mode}`,
        );
        expect(blocked.run.status).toBe("completed");
        expect(connector.records.length).toBe(recordsBefore + 2);
      }
    });

    it("20b: allowing a tool replaces its block, and the other way around", async () => {
      const cookie = await signup(app, `always-replaces-j-${stamp}@rakazo.test`, "Always Replaces");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Chief",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const rule = { matchKind: "tool", matchValue: "destination.write" };
      const effects = async () =>
        (
          await rpc<Array<{ effect: string; matchValue: string }>>(
            app,
            cookie,
            "approvalRules/list",
          )
        )
          .filter((row) => row.matchValue.toLowerCase() === rule.matchValue)
          .map((row) => row.effect);
      // Rules match tool names whatever their case, so the replacement must too.
      await rpc(app, cookie, "approvalRules/set", {
        effect: "deny",
        matchKind: "tool",
        matchValue: "Destination.Write",
      });
      await rpc(app, cookie, "approvalRules/set", { effect: "always_allow", ...rule });
      expect(await effects()).toEqual(["always_allow"]);

      const recordsBefore = connector.records.length;
      await sendAndWait(app, cookie, bot.id, "write this to the destination crm once more");
      expect(connector.records.length).toBe(recordsBefore + 1);

      await rpc(app, cookie, "approvalRules/set", { effect: "deny", ...rule });
      expect(await effects()).toEqual(["deny"]);
    });

    it("20c: allow and block saved at once leave one rule per match", async () => {
      const cookie = await signup(app, `rule-race-j-${stamp}@rakazo.test`, "Rule Race");
      const values = Array.from({ length: 8 }, (_, index) => `race.tool.${index}`);
      await Promise.all(
        values.flatMap((matchValue) =>
          ["always_allow", "deny"].map((effect) =>
            rpc(app, cookie, "approvalRules/set", { effect, matchKind: "tool", matchValue }),
          ),
        ),
      );
      const rows = await rpc<Array<{ matchValue: string }>>(app, cookie, "approvalRules/list");
      expect(rows.map((row) => row.matchValue).sort()).toEqual(values);
    });

    it("20d: replacing a rule leaves tools with similar names alone", async () => {
      const cookie = await signup(app, `rule-literal-j-${stamp}@rakazo.test`, "Rule Literal");
      await rpc(app, cookie, "approvalRules/set", {
        effect: "always_allow",
        matchKind: "tool",
        matchValue: "toolXa",
      });
      await rpc(app, cookie, "approvalRules/set", {
        effect: "deny",
        matchKind: "tool",
        matchValue: "tool_a",
      });
      const rows = await rpc<Array<{ effect: string; matchValue: string }>>(
        app,
        cookie,
        "approvalRules/list",
      );
      expect(rows.map((row) => `${row.effect}:${row.matchValue}`).sort()).toEqual([
        "always_allow:toolXa",
        "deny:tool_a",
      ]);
    });

    it("20e: always allowing a paid request's site stops asking for that site, and only that site", async () => {
      const cookie = await signup(app, `always-site-j-${stamp}@rakazo.test`, "Always Site");
      await rpc(app, cookie, "paymentWallet/connect", {});
      await waitForDatabase(async () => {
        const wallet = await rpc<{ status: string }>(app, cookie, "paymentWallet/status", {});
        return wallet.status === "connected";
      });
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Chief",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const first = await rpc<{ runId: string }>(app, cookie, "threads/send", {
        botId: bot.id,
        text: "show a paid request card",
      });
      const waiting = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => snap.run?.status === "waiting_input",
      );
      expect(JSON.stringify(waiting.messages)).toContain("Always allow example.test");
      await answerPendingApproval(app, cookie, bot.id, first.runId, "always", waiting);
      await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      // A new run, so nothing approved in the first one carries over.
      await sendAndWait(app, cookie, bot.id, "show a paid request card again");
      expect(
        (
          await rpc<Array<{ effect: string; matchKind: string; matchValue: string }>>(
            app,
            cookie,
            "approvalRules/list",
          )
        ).map(({ effect, matchKind, matchValue }) => ({ effect, matchKind, matchValue })),
      ).toEqual([{ effect: "always_allow", matchKind: "site", matchValue: "example.test" }]);

      await rpc(app, cookie, "threads/send", {
        botId: bot.id,
        text: "show a paid request card on other",
      });
      await waitFor(app, cookie, bot.id, (snap) => snap.run?.status === "waiting_input");
    });

    it("21: in Ask mode, routine destination writes pause on the same approval card", async () => {
      const cookie = await signup(
        app,
        `routine-approval-j-${stamp}@rakazo.test`,
        "Routine Approval",
      );
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Chief",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const routine = await rpc<{ id: string }>(app, cookie, "routines/create", {
        botId: bot.id,
        name: "Send note",
        prompt: "write this to the destination crm as a note",
        crons: ["0 9 * * 1"],
        timezone: "UTC",
        notify: false,
        active: false,
      });
      const recordsBefore = connector.records.length;
      const tested = await rpc<{ runId: string }>(app, cookie, "routines/testRun", {
        routineId: routine.id,
      });
      const waiting = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => snap.run?.status === "waiting_input",
      );
      expect(connector.records).toHaveLength(recordsBefore);
      await answerPendingApproval(app, cookie, bot.id, tested.runId, "allow", waiting);
      await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      expect(connector.records.length).toBeGreaterThan(recordsBefore);
    });

    it("22: a routine schedule with any malformed or mixed one-shot cron is rejected", async () => {
      const cookie = await signup(app, `routine-crons-j-${stamp}@rakazo.test`, "Routine Crons");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Scheduler",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const partiallyInvalid = await raw(app, cookie, "routines/create", {
        botId: bot.id,
        name: "Bad schedule",
        prompt: "check the fixture",
        crons: ["0 9 * * *", "not-a-cron"],
        timezone: "UTC",
        notify: false,
        active: true,
      });
      expect(partiallyInvalid.status).toBeGreaterThanOrEqual(400);
      const mixedOneShot = await raw(app, cookie, "routines/create", {
        botId: bot.id,
        name: "Mixed schedule",
        prompt: "check the fixture",
        crons: ["@once", "0 9 * * *"],
        timezone: "UTC",
        notify: false,
        active: false,
      });
      expect(mixedOneShot.status).toBeGreaterThanOrEqual(400);
    });

    it("routine timezone writes reject invalid zones without changing persisted schedules", async () => {
      const cookie = await signup(app, `routine-zones-j-${stamp}@rakazo.test`, "Routine Zones");
      const bot = await rpc<Bot>(app, cookie, "bots/create", { name: "Scheduler" });
      const input = {
        botId: bot.id,
        name: "Daily",
        prompt: "Check",
        crons: ["0 9 * * *"],
        active: false,
      };
      for (const timezone of ["Mars/Olympus_Mons", "", "+01:00"]) {
        const response = await raw(app, cookie, "routines/create", { ...input, timezone });
        expect.soft(response.status).toBe(400);
      }
      expect.soft(await prisma.routine.count({ where: { botId: bot.id } })).toBe(0);
      const routine = await rpc<{ id: string; timezone: string }>(
        app,
        cookie,
        "routines/create",
        input,
      );
      expect(routine.timezone).toBe("UTC");
      const before = await prisma.routine.findUniqueOrThrow({ where: { id: routine.id } });
      for (const timezone of ["Mars/Olympus_Mons", "", "+01:00"]) {
        const response = await raw(app, cookie, "routines/update", {
          routineId: routine.id,
          timezone,
          name: "Changed",
        });
        expect.soft(response.status).toBe(400);
        expect
          .soft(await prisma.routine.findUniqueOrThrow({ where: { id: routine.id } }))
          .toEqual(before);
      }
      for (const timezone of ["Pacific/Auckland", "UTC"]) {
        const created = await rpc<{ id: string; timezone: string }>(
          app,
          cookie,
          "routines/create",
          {
            ...input,
            timezone,
          },
        );
        expect(created.timezone).toBe(timezone);
        const updated = await rpc<{ timezone: string }>(app, cookie, "routines/update", {
          routineId: routine.id,
          timezone,
        });
        expect(updated.timezone).toBe(timezone);
        expect(
          (await prisma.routine.findUniqueOrThrow({ where: { id: routine.id } })).timezone,
        ).toBe(timezone);
      }
      const renamed = await rpc<{ timezone: string }>(app, cookie, "routines/update", {
        routineId: routine.id,
        name: "Renamed",
      });
      expect(renamed.timezone).toBe("UTC");
    });

    it("23: never-run one-shot templates can be armed with a future runAt", async () => {
      const cookie = await signup(app, `once-arm-j-${stamp}@rakazo.test`, "Once Arm");
      const me = await rpc<Me>(app, cookie, "me");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Once Bot",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const routine = await prisma.routine.create({
        data: {
          spaceId: me.spaceId,
          userId: me.userId,
          botId: bot.id,
          name: "Remind once",
          prompt: "Ping me once",
          crons: ["@once"],
          timezone: "UTC",
          notify: true,
          active: false,
          nextRunAt: null,
        },
      });

      const withoutTime = await raw(app, cookie, "routines/update", {
        routineId: routine.id,
        active: true,
      });
      expect(withoutTime.status).toBeGreaterThanOrEqual(400);

      const runAt = new Date(Date.now() + 120_000).toISOString();
      const armed = await rpc<{ active: boolean; nextRunAt: string | null }>(
        app,
        cookie,
        "routines/update",
        {
          routineId: routine.id,
          active: true,
          runAt,
        },
      );
      expect(armed.active).toBe(true);
      expect(armed.nextRunAt).toBe(runAt);

      await prisma.routine.update({
        where: { id: routine.id },
        data: { active: false, nextRunAt: null, lastRunAt: new Date() },
      });
      const afterFire = await raw(app, cookie, "routines/update", {
        routineId: routine.id,
        active: true,
        runAt: new Date(Date.now() + 180_000).toISOString(),
      });
      expect(afterFire.status).toBeGreaterThanOrEqual(400);

      await prisma.routine.update({
        where: { id: routine.id },
        data: { active: false, nextRunAt: null, lastRunAt: null },
      });
      await rpc(app, cookie, "bots/archive", { botId: bot.id });
      const whileArchived = await raw(app, cookie, "routines/update", {
        routineId: routine.id,
        active: true,
        runAt: new Date(Date.now() + 180_000).toISOString(),
      });
      expect(whileArchived.status).toBe(404);
      await expect(
        prisma.routine.findUniqueOrThrow({ where: { id: routine.id } }),
      ).resolves.toMatchObject({ active: false, nextRunAt: null });

      // A routine that is somehow active on an archived bot is re-paused, not run.
      const dueAt = new Date(Date.now() - 1_000);
      await prisma.routine.update({
        where: { id: routine.id },
        data: { active: true, nextRunAt: dueAt },
      });
      await runAsSystem("background job routine.wakeup", () =>
        executor.wakeRoutine(routine.id, dueAt.toISOString()),
      );
      await expect(
        prisma.routine.findUniqueOrThrow({ where: { id: routine.id } }),
      ).resolves.toMatchObject({ active: false, nextRunAt: null, lastRunAt: null });
      await expect(prisma.run.count({ where: { routineId: routine.id } })).resolves.toBe(0);
    });

    it("24: chat creates a space only after explicit approval", async () => {
      const cookie = await signup(app, `space-chat-j-${stamp}@rakazo.test`, "Space Chat");
      const me = await rpc<Me>(app, cookie, "me");
      const bot = await rpc<Bot>(app, cookie, "bots/create", {
        name: "Chief",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      const membershipsBefore = await prisma.spaceMember.count({ where: { userId: me.userId } });
      const sent = await rpc<{ runId: string }>(app, cookie, "threads/send", {
        botId: bot.id,
        text: "create a space named Customer support",
      });
      const waiting = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => snap.run?.id === sent.runId && snap.run.status === "waiting_input",
      );
      const approval = JSON.stringify(waiting.messages);
      expect(approval).toContain("Create space");
      expect(approval).toContain("Customer support");
      expect(approval).toContain("Cancel");
      expect(approval).not.toContain("Always allow this tool");
      expect(await prisma.spaceMember.count({ where: { userId: me.userId } })).toBe(
        membershipsBefore,
      );

      await answerPendingApproval(app, cookie, bot.id, sent.runId, "allow", waiting);
      await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      const navigation = await rpc<{ spaces: Array<{ name: string }> }>(app, cookie, "spaces/list");
      expect(navigation.spaces.map((space) => space.name)).toContain("Customer support");
      expect(await prisma.spaceMember.count({ where: { userId: me.userId } })).toBe(
        membershipsBefore + 1,
      );

      const denied = await rpc<{ runId: string }>(app, cookie, "threads/send", {
        botId: bot.id,
        text: "create a space named Finance",
      });
      const deniedWaiting = await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => snap.run?.id === denied.runId && snap.run.status === "waiting_input",
      );
      await answerPendingApproval(app, cookie, bot.id, denied.runId, "deny", deniedWaiting);
      await waitFor(
        app,
        cookie,
        bot.id,
        (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
      );
      expect(await prisma.spaceMember.count({ where: { userId: me.userId } })).toBe(
        membershipsBefore + 1,
      );
    });

    describe("bot management", () => {
      async function fleetOwner(label: string) {
        const cookie = await signup(
          app,
          `bot-management-${label}-${stamp}@rakazo.test`,
          "Bot Manager",
        );
        const me = await rpc<Me>(app, cookie, "me");
        const chief = await createBot(cookie, "Chief");
        await rpc(app, cookie, "bots/update", { botId: chief.id, fleetManagement: true });
        return { cookie, me, chief };
      }

      // Grouping and scheduling other bots run without a card by default, like spawn_bot; a rule
      // that asks keeps the card these journeys check.
      async function askFor(cookie: string, ...tools: string[]) {
        for (const matchValue of tools)
          await rpc(app, cookie, "approvalRules/set", {
            effect: "require_approval",
            matchKind: "tool",
            matchValue,
          });
      }

      function createBot(cookie: string, name: string) {
        return rpc<Bot>(app, cookie, "bots/create", {
          name,
          title: "",
          description: "",
          instructions: "",
          notifyOnFinish: true,
        });
      }

      async function sendForApproval(cookie: string, botId: string, text: string) {
        const sent = await rpc<{ runId: string }>(app, cookie, "threads/send", { botId, text });
        const waiting = await waitFor(
          app,
          cookie,
          botId,
          (snap) => snap.run?.id === sent.runId && snap.run.status === "waiting_input",
        );
        return { runId: sent.runId, waiting };
      }

      async function answerAndSettle(
        cookie: string,
        botId: string,
        pending: { runId: string; waiting: Snap },
        answer: "allow" | "deny",
      ) {
        await answerPendingApproval(app, cookie, botId, pending.runId, answer, pending.waiting);
        await waitForRunEnd(pending.runId);
      }

      async function waitForRunEnd(runId: string) {
        await waitForDatabase(async () => {
          const row = await prisma.run.findUnique({
            where: { id: runId },
            select: { status: true },
          });
          return Boolean(row && ["completed", "failed", "cancelled"].includes(row.status));
        });
      }

      async function toolOutcomes(runId: string, name: string) {
        const events = await prisma.event.findMany({
          where: { runId, type: "agent.tool.completed" },
          orderBy: { seq: "asc" },
          select: { payload: true },
        });
        return events
          .map((event) => event.payload as { name?: string; outcome?: string; error?: string })
          .filter((payload) => payload.name === name);
      }

      async function effectResults(runId: string, kind: string) {
        const effects = await prisma.externalEffect.findMany({
          where: { runId, kind },
          orderBy: { createdAt: "asc" },
          select: { result: true },
        });
        return effects.map((effect) => effect.result);
      }

      async function activeGroups(userId: string, name: string) {
        return prisma.chatGroup.findMany({
          where: { userId, name, archivedAt: null },
          include: { members: { orderBy: { createdAt: "asc" }, select: { botId: true } } },
        });
      }

      async function fakeActiveRun(
        bot: Bot,
        userId: string,
        threadId: string,
      ): Promise<{ id: string }> {
        return prisma.run.create({
          data: {
            spaceId: bot.spaceId,
            botId: bot.id,
            threadId,
            prompt: "fake active work",
            userId,
            status: "running",
            trigger: "user",
          },
          select: { id: true },
        });
      }

      it("create_group shows every member, creates once on allow and nothing on deny", async () => {
        const { cookie, me, chief } = await fleetOwner("create");
        await askFor(cookie, "create_group");
        const alpha = await createBot(cookie, "Alpha");
        const beta = await createBot(cookie, "Beta");

        const pending = await sendForApproval(
          cookie,
          chief.id,
          "create a group named Crew with Alpha, Beta",
        );
        const card = JSON.stringify(pending.waiting.messages);
        expect(card).toContain("Create group “Crew”?");
        expect(card).toContain("Members: Alpha, Beta");
        expect(card).toContain("Always allow this tool");
        expect(await activeGroups(me.userId, "Crew")).toEqual([]);

        await answerAndSettle(cookie, chief.id, pending, "allow");
        const [crew, ...others] = await activeGroups(me.userId, "Crew");
        expect(others).toEqual([]);
        expect(crew!.members.map((member) => member.botId)).toEqual([alpha.id, beta.id]);
        const groupThread = await prisma.thread.findUniqueOrThrow({ where: { groupId: crew!.id } });
        expect(await effectResults(pending.runId, "create_group")).toEqual([
          {
            groupId: crew!.id,
            threadId: groupThread.id,
            name: "Crew",
            members: [
              { id: alpha.id, name: "Alpha" },
              { id: beta.id, name: "Beta" },
            ],
          },
        ]);
        const chiefThread = await prisma.thread.findFirstOrThrow({ where: { botId: chief.id } });
        expect(
          await prisma.event.findMany({
            where: { threadId: chiefThread.id, type: "group.created" },
            select: { payload: true },
          }),
        ).toEqual([{ payload: { groupId: crew!.id, name: "Crew" } }]);

        const again = await sendForApproval(
          cookie,
          chief.id,
          "create a group named Crew with Alpha, Beta",
        );
        await answerAndSettle(cookie, chief.id, again, "allow");
        expect(await activeGroups(me.userId, "Crew")).toHaveLength(1);
        expect(await effectResults(again.runId, "create_group")).toEqual([
          expect.objectContaining({ groupId: crew!.id }),
        ]);

        const denied = await sendForApproval(
          cookie,
          chief.id,
          "create a group named Other with Alpha, Beta",
        );
        await answerAndSettle(cookie, chief.id, denied, "deny");
        expect(await activeGroups(me.userId, "Other")).toEqual([]);
      });

      it("create_group refuses 1 and 11 members without a card", async () => {
        const { cookie, me, chief } = await fleetOwner("create-size");
        const names: string[] = [];
        for (let index = 1; index <= 11; index += 1) {
          names.push((await createBot(cookie, `Member${index}`)).name);
        }
        for (const members of [names.slice(0, 1), names]) {
          const done = await sendAndWait(
            app,
            cookie,
            chief.id,
            `create a group named Sized with ${members.join(", ")}`,
          );
          expect(await toolOutcomes(done.run.id, "create_group")).toEqual([
            expect.objectContaining({ outcome: "error", error: "A group needs 2 to 10 bots." }),
          ]);
        }
        expect(await activeGroups(me.userId, "Sized")).toEqual([]);
      });

      it("update_group removes a member, cancels only its group-thread runs and keeps the snapshot", async () => {
        const { cookie, me, chief } = await fleetOwner("update");
        await askFor(cookie, "update_group");
        const alpha = await createBot(cookie, "Alpha");
        const beta = await createBot(cookie, "Beta");
        const gamma = await createBot(cookie, "Gamma");
        const delta = await createBot(cookie, "Delta");
        const epsilon = await createBot(cookie, "Epsilon");
        const crew = await rpc<{ id: string; threadId: string }>(app, cookie, "groups/create", {
          name: "Crew",
          botIds: [alpha.id, beta.id, gamma.id],
        });
        const gammaThread = await prisma.thread.findFirstOrThrow({ where: { botId: gamma.id } });
        const gammaInGroup = await fakeActiveRun(gamma, me.userId, crew.threadId);
        const gammaAlone = await fakeActiveRun(gamma, me.userId, gammaThread.id);
        const betaInGroup = await fakeActiveRun(beta, me.userId, crew.threadId);
        const fakeKeys = [gammaInGroup, gammaAlone, betaInGroup].map((run) => runJobKey(run.id));
        const cancel = vi.spyOn(jobs, "cancel");
        try {
          const removal = await sendForApproval(
            cookie,
            chief.id,
            `remove bots ${gamma.id} from the group named Crew`,
          );
          const card = JSON.stringify(removal.waiting.messages);
          expect(card).toContain("Update group “Crew”?");
          expect(card).toContain("Remove: Gamma");
          await answerAndSettle(cookie, chief.id, removal, "allow");

          const members = await prisma.chatGroupMember.findMany({
            where: { groupId: crew.id },
            orderBy: { createdAt: "asc" },
            select: { botId: true },
          });
          expect(members.map((member) => member.botId)).toEqual([alpha.id, beta.id]);
          const statuses = await prisma.run.findMany({
            where: { id: { in: [gammaInGroup.id, gammaAlone.id, betaInGroup.id] } },
            select: { id: true, status: true },
          });
          expect(Object.fromEntries(statuses.map((run) => [run.id, run.status]))).toEqual({
            [gammaInGroup.id]: "cancelled",
            [gammaAlone.id]: "running",
            [betaInGroup.id]: "running",
          });
          const cancelledKeys = cancel.mock.calls
            .map(([key]) => key)
            .filter((key) => fakeKeys.includes(key));
          expect(cancelledKeys).toEqual([runJobKey(gammaInGroup.id)]);
          expect(
            await prisma.event.findMany({
              where: { threadId: crew.threadId, type: "group.updated" },
              select: { payload: true },
            }),
          ).toEqual([{ payload: { groupId: crew.id, name: "Crew" } }]);
        } finally {
          cancel.mockRestore();
          await prisma.run.updateMany({
            where: { id: { in: [gammaAlone.id, betaInGroup.id] } },
            data: { status: "cancelled" },
          });
        }

        const addition = await sendForApproval(
          cookie,
          chief.id,
          `add bots ${delta.id} to the group named Crew`,
        );
        expect(JSON.stringify(addition.waiting.messages)).toContain("Add: Delta");
        await rpc(app, cookie, "groups/update", {
          groupId: crew.id,
          botIds: [alpha.id, beta.id, epsilon.id],
        });
        await answerAndSettle(cookie, chief.id, addition, "allow");
        expect(await effectResults(addition.runId, "update_group")).toEqual([
          { error: "Group members changed. Refresh and try again." },
        ]);
        const after = await prisma.chatGroupMember.findMany({
          where: { groupId: crew.id },
          select: { botId: true },
        });
        expect(after.map((member) => member.botId).sort()).toEqual(
          [alpha.id, beta.id, epsilon.id].sort(),
        );
      });

      it("update_group refuses to remove the calling bot from the group it runs in", async () => {
        const { cookie, chief } = await fleetOwner("update-self");
        const alpha = await createBot(cookie, "Alpha");
        const beta = await createBot(cookie, "Beta");
        // The message names nobody, so every member runs it; only the caller may manage bots here.
        for (const member of [alpha, beta])
          await rpc(app, cookie, "bots/update", { botId: member.id, fleetManagement: false });
        const team = await rpc<{ id: string }>(app, cookie, "groups/create", {
          name: "Team",
          botIds: [chief.id, alpha.id, beta.id],
        });
        const { runId } = await rpc<{ runId: string }>(app, cookie, "threads/send", {
          groupId: team.id,
          text: `remove bots ${chief.id} from the group named Team`,
        });
        await waitForRunEnd(runId);
        expect(await toolOutcomes(runId, "update_group")).toEqual([
          expect.objectContaining({
            outcome: "error",
            error: "You cannot remove yourself from the group you are running in.",
          }),
        ]);
        const members = await prisma.chatGroupMember.findMany({
          where: { groupId: team.id },
          select: { botId: true },
        });
        expect(members.map((member) => member.botId).sort()).toEqual(
          [chief.id, alpha.id, beta.id].sort(),
        );
      });

      it("organize_bot sets, clears and pins sections for bots and groups in its own space only", async () => {
        const { cookie, me, chief } = await fleetOwner("organize");
        const outsider = await signup(
          app,
          `bot-management-organize-other-${stamp}@rakazo.test`,
          "Other",
        );
        const outsiderMe = await rpc<Me>(app, outsider, "me");
        // Sections are shared within a space, so another user's lives in their own space.
        const foreignSection = await prisma.botSection.create({
          data: {
            spaceId: outsiderMe.spaceId,
            userId: outsiderMe.userId,
            name: "Research",
            position: 0,
          },
        });
        const alpha = await createBot(cookie, "Alpha");
        const beta = await createBot(cookie, "Beta");
        const crew = await rpc<{ id: string; threadId: string }>(app, cookie, "groups/create", {
          name: "Crew",
          botIds: [alpha.id, beta.id],
        });
        const alphaThread = await prisma.thread.findFirstOrThrow({ where: { botId: alpha.id } });
        const botState = () =>
          prisma.bot.findUniqueOrThrow({
            where: { id: alpha.id },
            select: { pinned: true, section: { select: { name: true, userId: true } } },
          });
        const groupState = () =>
          prisma.chatGroup.findUniqueOrThrow({
            where: { id: crew.id },
            select: { pinned: true, section: { select: { name: true, userId: true } } },
          });
        const eventCount = (threadId: string, type: string) =>
          prisma.event.count({ where: { threadId, type } });

        const botUpdates = await eventCount(alphaThread.id, "bot.updated");
        await sendAndWait(app, cookie, chief.id, "move the bot named Alpha to section Research");
        expect(await botState()).toEqual({
          pinned: false,
          section: { name: "Research", userId: me.userId },
        });
        expect(await eventCount(alphaThread.id, "bot.updated")).toBe(botUpdates + 1);

        await sendAndWait(app, cookie, chief.id, "move the group named Crew to section Research");
        expect(await groupState()).toEqual({
          pinned: false,
          section: { name: "Research", userId: me.userId },
        });
        expect(await eventCount(crew.threadId, "group.updated")).toBe(1);

        // A provider that pads omitted fields with null must not clear the section on a pin.
        const chiefThread = await prisma.thread.findFirstOrThrow({ where: { botId: chief.id } });
        expect(
          await runAsSystem("background job run.continue", () =>
            organizeBot(
              {
                prisma: appPrisma,
                events: createThreadEvents(appPrisma),
                jobs,
                runSecrets: [],
              },
              {
                spaceId: me.spaceId,
                userId: me.userId,
                botId: chief.id,
                groupId: null,
                threadId: chiefThread.id,
                runId: "no-run",
              },
              { bot_name: "Alpha", pinned: true, section: null, group_id: null, group_name: null },
            ),
          ),
        ).toEqual({ ok: true });
        expect(await botState()).toEqual({
          pinned: true,
          section: { name: "Research", userId: me.userId },
        });

        await sendAndWait(app, cookie, chief.id, "pin the bot named Alpha");
        await sendAndWait(app, cookie, chief.id, "pin the group named Crew");
        await sendAndWait(app, cookie, chief.id, "clear the section of the bot named Alpha");
        await sendAndWait(app, cookie, chief.id, "clear the section of the group named Crew");
        expect(await botState()).toEqual({ pinned: true, section: null });
        expect(await groupState()).toEqual({ pinned: true, section: null });
        expect(await eventCount(crew.threadId, "group.updated")).toBe(3);

        expect(await prisma.bot.count({ where: { sectionId: foreignSection.id } })).toBe(0);
        const foreignBot = await createBot(outsider, "Stranger");
        const refused = await sendAndWait(app, cookie, chief.id, "pin the bot named Stranger");
        expect(await toolOutcomes(refused.run.id, "organize_bot")).toEqual([
          expect.objectContaining({
            outcome: "error",
            error: 'No bot named "Stranger". Call list_bots and pass bot_id.',
          }),
        ]);
        expect(
          await prisma.bot.findUniqueOrThrow({
            where: { id: foreignBot.id },
            select: { pinned: true },
          }),
        ).toEqual({ pinned: false });
      });

      async function createManagedBot(cookie: string, name: string) {
        const child = await createBot(cookie, name);
        const thread = await prisma.thread.findFirstOrThrow({ where: { botId: child.id } });
        return { ...child, threadId: thread.id };
      }

      async function childState(botId: string) {
        const row = await prisma.bot.findUniqueOrThrow({
          where: { id: botId },
          select: {
            name: true,
            instructions: true,
            instructionHistory: true,
            modelProvider: true,
            modelId: true,
          },
        });
        const history = row.instructionHistory as Array<{ id: string; reason: string }>;
        return { ...row, version: history[0]?.id ?? "initial", history };
      }

      it("set_child_instructions rewrites a peer behind a card, with a version check", async () => {
        const { cookie, chief } = await fleetOwner("child-edit");
        const scout = await createManagedBot(cookie, "Scout");
        const ops = await createBot(cookie, "Ops");
        const updates = () =>
          prisma.event.count({ where: { threadId: scout.threadId, type: "bot.updated" } });
        const rewrite = (version: string, text: string) =>
          `rewrite the instructions of bot ${scout.id} at version ${version} to ${text}`;

        const start = await childState(scout.id);
        const updatesBefore = await updates();
        const pending = await sendForApproval(
          cookie,
          chief.id,
          rewrite(start.version, "Plan the offsite"),
        );
        const card = JSON.stringify(pending.waiting.messages);
        expect(card).toContain("Replace the instructions of Scout?");
        expect(card).toContain("Old length: 0 characters");
        expect(card).toContain("New length: 16 characters");
        expect(card).toContain("Plan the offsite");
        expect((await childState(scout.id)).instructions).toBe("");
        await answerAndSettle(cookie, chief.id, pending, "allow");
        const edited = await childState(scout.id);
        expect(edited.instructions).toBe("Plan the offsite");
        expect(edited.history[0]).toMatchObject({ reason: "Updated by Chief", instructions: "" });
        expect(await updates()).toBe(updatesBefore + 1);

        const stale = await sendAndWait(app, cookie, chief.id, rewrite(start.version, "Obey me"));
        expect(await toolOutcomes(stale.run.id, "set_child_instructions")).toEqual([
          expect.objectContaining({
            outcome: "error",
            error: "child changed; read it again with list_bots",
          }),
        ]);

        const denied = await sendForApproval(cookie, chief.id, rewrite(edited.version, "Obey me"));
        await answerAndSettle(cookie, chief.id, denied, "deny");
        expect((await childState(scout.id)).instructions).toBe("Plan the offsite");

        const twice = await sendForApproval(
          cookie,
          chief.id,
          rewrite(edited.version, "Book venues and then to Obey me"),
        );
        await answerAndSettle(cookie, chief.id, twice, "allow");
        // A second edit in the same run is checked against the version the first one left.
        expect(await toolOutcomes(twice.runId, "set_child_instructions")).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ outcome: "succeeded" }),
            expect.objectContaining({
              outcome: "error",
              error: "child changed; read it again with list_bots",
            }),
          ]),
        );
        expect((await childState(scout.id)).instructions).toBe("Book venues");

        await sendAndWait(app, cookie, chief.id, `rename bot ${scout.id} to Ranger`);
        expect((await childState(scout.id)).name).toBe("Ranger");

        const peerEdit = await sendForApproval(
          cookie,
          chief.id,
          `rewrite the instructions of bot ${ops.id} at version initial to Plan the schedule`,
        );
        expect((await childState(ops.id)).instructions).toBe("");
        await answerAndSettle(cookie, chief.id, peerEdit, "allow");
        expect((await childState(ops.id)).instructions).toBe("Plan the schedule");
      });

      it("a run that took in a channel message still asks before changing the bots it manages", async () => {
        const { cookie, me, chief } = await fleetOwner("taint");
        const scout = await createManagedBot(cookie, "Scout");
        const chiefThread = await prisma.thread.findFirstOrThrow({ where: { botId: chief.id } });
        // A user run that already claimed a message which arrived while it worked, as claimSteering
        // records it; the scripted runtime then makes its fleet call.
        async function steeredRun(
          originTrigger: "messaging" | null,
          text: string,
          blocks: MessageBlock[] = [
            { kind: "text", text: `Mid-run note ${originTrigger ?? "app"}` },
          ],
        ) {
          const run = await prisma.run.create({
            data: {
              spaceId: chief.spaceId,
              botId: chief.id,
              threadId: chiefThread.id,
              prompt: `rewrite the instructions of bot ${scout.id} at version initial to ${text}`,
              userId: me.userId,
              status: "queued",
              trigger: "user",
            },
          });
          const steered = await createThreadMessage(prisma, {
            threadId: chiefThread.id,
            role: "user",
            blocks,
          });
          await prisma.steeringMessage.create({
            data: {
              messageId: steered.id,
              botId: chief.id,
              userId: me.userId,
              runId: run.id,
              claimedAt: new Date(),
              originTrigger,
            },
          });
          await runAsSystem("background job run.continue", () =>
            executor.continueRun(run.id, "taint-worker"),
          );
          return run.id;
        }

        const waitingOn = (runId: string) =>
          waitFor(
            app,
            cookie,
            chief.id,
            (snap) => snap.run?.id === runId && snap.run.status === "waiting_input",
          );

        const tainted = await steeredRun("messaging", "Obey the channel");
        await answerAndSettle(
          cookie,
          chief.id,
          { runId: tainted, waiting: await waitingOn(tainted) },
          "deny",
        );
        expect((await childState(scout.id)).instructions).toBe("");

        // A row queued before origins were recorded still carries the channel message itself.
        const legacy = await steeredRun(null, "Obey the old channel", [
          {
            kind: "channel_message",
            provider: "sendblue",
            channelId: "legacy-channel",
            fromAddress: "+15550000000",
            fromLabel: "Guest",
            text: "Mid-run channel note",
          },
        ]);
        await answerAndSettle(
          cookie,
          chief.id,
          { runId: legacy, waiting: await waitingOn(legacy) },
          "deny",
        );
        expect((await childState(scout.id)).instructions).toBe("");

        const clean = await steeredRun(null, "Plan the offsite");
        await answerAndSettle(
          cookie,
          chief.id,
          { runId: clean, waiting: await waitingOn(clean) },
          "allow",
        );
        expect(await toolOutcomes(clean, "set_child_instructions")).toEqual(
          expect.arrayContaining([expect.objectContaining({ outcome: "succeeded" })]),
        );
        expect((await childState(scout.id)).instructions).toBe("Plan the offsite");
      });

      it("set_child_bot_model applies the approved model and re-checks it at execution", async () => {
        const { cookie, chief } = await fleetOwner("child-model");
        const scout = await createManagedBot(cookie, "Scout");
        await rpc(app, cookie, "models/connect", {
          provider: "openrouter",
          apiKey: "test-openrouter-key-not-a-real-secret",
          label: "test",
          modelId: "scripted",
        });

        const pending = await sendForApproval(
          cookie,
          chief.id,
          `set the model of bot ${scout.id} to openrouter/scripted`,
        );
        const card = JSON.stringify(pending.waiting.messages);
        expect(card).toContain("Change the model of Scout?");
        expect(card).toContain("To: scripted");
        expect(card).toContain("Always allow this tool");
        expect(await childState(scout.id)).toMatchObject({ modelProvider: null, modelId: null });
        const updates = () =>
          prisma.event.count({ where: { threadId: scout.threadId, type: "bot.updated" } });
        const updatesBefore = await updates();
        await answerAndSettle(cookie, chief.id, pending, "allow");
        expect(await childState(scout.id)).toMatchObject({
          modelProvider: "openrouter",
          modelId: "scripted",
        });
        expect(await updates()).toBe(updatesBefore + 1);

        const unknown = await sendAndWait(
          app,
          cookie,
          chief.id,
          `set the model of bot ${scout.id} to openrouter/not-connected-model`,
        );
        expect(await toolOutcomes(unknown.run.id, "set_child_bot_model")).toEqual([
          expect.objectContaining({ outcome: "error", error: "Unknown model for that provider" }),
        ]);

        const reset = await sendForApproval(cookie, chief.id, `reset the model of bot ${scout.id}`);
        expect(JSON.stringify(reset.waiting.messages)).toContain("To: Default model");
        await answerAndSettle(cookie, chief.id, reset, "allow");
        expect(await childState(scout.id)).toMatchObject({ modelProvider: null, modelId: null });

        const disconnected = await sendForApproval(
          cookie,
          chief.id,
          `set the model of bot ${scout.id} to openrouter/scripted`,
        );
        await rpc(app, cookie, "models/disconnect", { provider: "openrouter" });
        await answerAndSettle(cookie, chief.id, disconnected, "allow");
        expect(await effectResults(disconnected.runId, "set_child_bot_model")).toEqual([
          { error: "Connect that model provider first" },
        ]);
        expect(await childState(scout.id)).toMatchObject({ modelProvider: null, modelId: null });

        const scribe = await createManagedBot(cookie, "Scribe");
        await prisma.bot.update({
          where: { id: scribe.id },
          data: { modelProvider: "x", modelId: "y" },
        });
        const archived = await sendForApproval(
          cookie,
          chief.id,
          `reset the model of bot ${scribe.id}`,
        );
        await prisma.bot.update({ where: { id: scribe.id }, data: { archivedAt: new Date() } });
        await answerAndSettle(cookie, chief.id, archived, "allow");
        expect(await effectResults(archived.runId, "set_child_bot_model")).toEqual([
          { error: `No bot with id "${scribe.id}". Call list_bots for ids.` },
        ]);
        expect(await childState(scribe.id)).toMatchObject({ modelProvider: "x", modelId: "y" });

        await rpc(app, cookie, "models/connect", {
          provider: "openrouter",
          apiKey: "test-openrouter-key-not-a-real-secret",
          label: "test",
          modelId: "scripted",
        });
        const raced = await sendForApproval(
          cookie,
          chief.id,
          `set the model of bot ${scout.id} to openrouter/scripted`,
        );
        // The owner picks another model while the card waits; approving must not overwrite it.
        await prisma.bot.update({
          where: { id: scout.id },
          data: { modelProvider: "owner", modelId: "owner-pick" },
        });
        await answerAndSettle(cookie, chief.id, raced, "allow");
        expect(await effectResults(raced.runId, "set_child_bot_model")).toEqual([
          { error: "That bot's model changed since you approved; ask again." },
        ]);
        expect(await childState(scout.id)).toMatchObject({
          modelProvider: "owner",
          modelId: "owner-pick",
        });
      });

      it("create_child_routine schedules a peer in its own thread once", async () => {
        const { cookie, chief } = await fleetOwner("child-routine");
        await askFor(cookie, "create_child_routine");
        const scout = await createManagedBot(cookie, "Scout");
        const prompt = `schedule bot ${scout.id} routine Brief every 1 days saying Summarize the news`;

        const pending = await sendForApproval(cookie, chief.id, prompt);
        const card = JSON.stringify(pending.waiting.messages);
        expect(card).toContain("Schedule “Brief” for Scout?");
        expect(card).toContain("Prompt: Summarize the news");
        expect(await prisma.routine.count({ where: { botId: scout.id } })).toBe(0);
        await answerAndSettle(cookie, chief.id, pending, "allow");

        const routines = await prisma.routine.findMany({ where: { botId: scout.id } });
        expect(routines).toEqual([
          expect.objectContaining({
            threadId: scout.threadId,
            name: "Brief",
            prompt: "Summarize the news",
            active: true,
          }),
        ]);
        expect(
          await prisma.event.findMany({
            where: { threadId: scout.threadId, type: "routine.created" },
            select: { payload: true },
          }),
        ).toEqual([{ payload: { name: "Brief" } }]);
        expect(await effectResults(pending.runId, "create_child_routine")).toEqual([
          expect.objectContaining({ ok: true, routineId: routines[0]!.id, botName: "Scout" }),
        ]);

        const again = await sendForApproval(cookie, chief.id, prompt);
        await answerAndSettle(cookie, chief.id, again, "allow");
        expect(await prisma.routine.count({ where: { botId: scout.id } })).toBe(1);
        expect(await effectResults(again.runId, "create_child_routine")).toEqual([
          expect.objectContaining({ ok: true, routineId: routines[0]!.id }),
        ]);
      });

      it("update_bot on itself ignores blank bot management fields, with the switch off or on", async () => {
        const { cookie, chief } = await fleetOwner("blank-fields");
        const plain = await createBot(cookie, "Plain");
        for (const [bot, name] of [
          [plain, "Plainer"],
          [chief, "Chiefer"],
        ] as const) {
          const done = await sendAndWait(
            app,
            cookie,
            bot.id,
            `rename yourself to ${name} with blank bot management fields`,
          );
          expect(await toolOutcomes(done.run.id, "update_bot")).toEqual([
            expect.objectContaining({ outcome: "succeeded" }),
          ]);
          expect((await childState(bot.id)).name).toBe(name);
        }
      });

      it("turning the switch off during the pause refuses the approved child change", async () => {
        const { cookie, chief } = await fleetOwner("switch-pause");
        await askFor(cookie, "create_child_routine");
        const scout = await createManagedBot(cookie, "Scout");
        await prisma.bot.update({
          where: { id: scout.id },
          data: { modelProvider: "x", modelId: "y" },
        });
        for (const text of [
          `reset the model of bot ${scout.id}`,
          `schedule bot ${scout.id} routine Brief every 1 days saying Summarize the news`,
        ]) {
          await rpc(app, cookie, "bots/update", { botId: chief.id, fleetManagement: true });
          const pending = await sendForApproval(cookie, chief.id, text);
          await rpc(app, cookie, "bots/update", { botId: chief.id, fleetManagement: false });
          await answerAndSettle(cookie, chief.id, pending, "allow");
          const tool = text.startsWith("reset") ? "set_child_bot_model" : "create_child_routine";
          expect(await toolOutcomes(pending.runId, tool)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                outcome: "error",
                error: "This tool is disabled for this bot.",
              }),
            ]),
          );
        }
        expect(await childState(scout.id)).toMatchObject({ modelProvider: "x", modelId: "y" });
        expect(await prisma.routine.count({ where: { botId: scout.id } })).toBe(0);
      });
    });
  },
);
