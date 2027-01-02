import { randomUUID } from "node:crypto";
import type { MeetingProvider } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import type { Prisma } from "@rakazo/db";
import { createDb, createThreadEvents, runAsSystem, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { MeetingEmulator } from "../providers/meeting/emulator/meeting-emulator.js";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { createArtifactStore } from "../storage/artifact-store-factory.js";
import {
  listChatTranscripts,
  meetingChatOf,
  readChatMeeting,
  recentChatMeetings,
} from "./meeting-chat.js";
import { ATTENDANCE_DEADLINE, MeetingService } from "./meeting-service.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

describe.skipIf(!databaseUrl)("meeting transcript recovery in PostgreSQL", () => {
  it("commits a pending transcript and its Graphile backup together", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const provider = new MeetingEmulator();
    const request = vi
      .spyOn(provider, "requestTranscript")
      .mockImplementation(async (recordingId) => ({
        id: `transcript-${recordingId}`,
        ready: false,
      }));
    const events = createThreadEvents(prisma);
    const publish = vi.spyOn(events, "publishSpaceChange");
    const service = new MeetingService({ prisma, jobs, provider, events });
    const organizationId = randomUUID();
    const userId = randomUUID();
    const spaceId = randomUUID();
    const botId = randomUUID();
    const email = "fixture@meeting.example.test";
    const actor = { userId, spaceId, email, isDeploymentOwner: false };
    const teammate = { spaceId, userId: randomUUID() };
    const outsider = { spaceId: randomUUID(), userId: randomUUID() };
    const artifactStore = createArtifactStore(".", prisma, {});
    try {
      await runAsSystem("seed meeting recovery fixture", async () => {
        const now = new Date();
        await prisma.user.create({ data: { id: userId, email, name: "Fixture" } });
        await prisma.organization.create({
          data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: now },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Fixture" } });
        await prisma.member.create({
          data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: now },
        });
        await prisma.spaceMember.create({
          data: {
            id: randomUUID(),
            organizationId,
            userId,
            spaceId,
            role: "owner",
            createdAt: now,
          },
        });
        await prisma.bot.create({
          data: { id: botId, userId, spaceId, color: "ink", name: "Atlas" },
        });
      });
      const sessionId = await runAsTenant(actor, async () => {
        await service.join(actor, botId, "https://meet.google.com/abc-defg-hij", true);
        const { meetings } = await service.list(actor, botId);
        const sessionId = meetings[0]!.id;
        await service.leave(actor, sessionId);
        expect(publish).not.toHaveBeenCalledWith(spaceId, "artifacts");
        const pending = await prisma.meetingSession.findUniqueOrThrow({ where: { id: sessionId } });
        expect(pending.transcriptId).toBe(`transcript-recording-${sessionId}`);
        expect(pending.status).toBe("processing");
        const recents = await recentChatMeetings(prisma, { ...actor, botId });
        expect(recents).toMatchObject([
          { id: sessionId, status: "processing", sharedArtifact: null },
        ]);
        expect(await readChatMeeting(prisma, { ...actor, botId }, sessionId, 0)).toBeNull();

        request.mockImplementation(async (recordingId) => ({
          id: `transcript-${recordingId}`,
          ready: true,
        }));
        // A completion webhook is optional once Graphile holds the deadline check.
        await service.work({ sessionId, action: "transcript-check" });
        expect(publish).toHaveBeenCalledWith(spaceId, "artifacts");
        const result = await service.transcript(actor, sessionId);
        expect(result.turns[0]?.speaker).toBe("Alex Rivera");
        // Jordan never speaks, so only the provider's attendance names them.
        expect(result.attendees?.map(({ name }) => name)).toContain("Jordan Lee");
        expect(result.attendeesComplete).toBe(true);
        return sessionId;
      });
      await runAsTenant(teammate, async () => {
        const recents = await recentChatMeetings(prisma, { ...teammate, botId });
        expect(recents).toMatchObject([{ id: sessionId, status: "ready" }]);
        const catalog = await listChatTranscripts(prisma, { ...teammate, botId });
        expect(catalog.meetings).toMatchObject([{ meeting_id: sessionId }]);
        await expect(
          listChatTranscripts(prisma, { ...teammate, botId }, catalog.meetings[0]),
        ).resolves.toEqual({ meetings: [], next_before: null });
        const result = await readChatMeeting(prisma, { ...teammate, botId }, sessionId, 0);
        expect(result?.attendees).toContainEqual({ name: "Jordan Lee", in_call: ["5:12-19:00"] });
        const artifact = await prisma.artifact.findUniqueOrThrow({
          where: { meetingSessionId: sessionId },
        });
        const bytes = await artifactStore.get(
          artifact.storageKey,
          createAdapterContext(teammate, botId, "read-meeting-file"),
        );
        expect(Buffer.from(bytes).toString("utf8")).toBe(result?.transcript);
        expect(result?.transcript).toContain("Alex Rivera");
        await expect(
          service.deleteTranscript({ ...actor, ...teammate }, sessionId),
        ).rejects.toMatchObject({ kind: "NOT_FOUND" });
      });
      await runAsTenant(outsider, async () => {
        await expect(listChatTranscripts(prisma, { ...outsider, botId })).resolves.toEqual({
          meetings: [],
          next_before: null,
        });
        await expect(
          prisma.meetingSession.findUnique({ where: { id: sessionId } }),
        ).resolves.toBeNull();
        await expect(
          prisma.artifact.findUnique({ where: { meetingSessionId: sessionId } }),
        ).resolves.toBeNull();
      });
      await runAsTenant(actor, async () => {
        await service.deleteTranscript(actor, sessionId);
        await expect(
          prisma.artifact.findUnique({ where: { meetingSessionId: sessionId } }),
        ).resolves.toBeNull();
        await expect(
          prisma.meetingSession.findUniqueOrThrow({
            where: { id: sessionId },
            select: { attendees: true },
          }),
        ).resolves.toEqual({ attendees: null });
        await expect(
          readChatMeeting(prisma, { ...actor, botId }, sessionId, 0),
        ).resolves.toBeNull();
      });
      // Attendance that never becomes ready costs only the attendees, never the transcript.
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const deadline = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => timeout(ms === ATTENDANCE_DEADLINE ? 50 : ms));
      const reader: Required<Pick<MeetingProvider, "downloadAttendees">> = provider;
      const slow = vi.spyOn(reader, "downloadAttendees").mockImplementation(
        (_, signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
      const privateSession = await runAsTenant(actor, async () => {
        await service.join(actor, botId, "https://meet.google.com/abc-defg-hij");
        const { meetings } = await service.list(actor, botId);
        const id = meetings[0]!.id;
        await service.leave(actor, id);
        const saved = await service.transcript(actor, id);
        expect(saved.artifactAvailable).toBe(false);
        expect(saved.turns[0]?.speaker).toBe("Alex Rivera");
        expect(saved.attendees).toBeUndefined();
        await expect(
          prisma.meetingSession.findUniqueOrThrow({ where: { id }, select: { attendees: true } }),
        ).resolves.toEqual({ attendees: null });
        deadline.mockRestore();
        slow.mockRestore();
        expect(await recentChatMeetings(prisma, { ...actor, botId })).toEqual([]);
        return id;
      });
      await runAsTenant(teammate, () =>
        expect(
          prisma.meetingSession.findUnique({ where: { id: privateSession } }),
        ).resolves.toBeNull(),
      );
      await runAsTenant(actor, async () => {
        await service.shareTranscript(actor, privateSession);
        await service.shareTranscript(actor, privateSession);
        expect(await prisma.artifact.count({ where: { meetingSessionId: privateSession } })).toBe(
          1,
        );
      });
      await runAsTenant(teammate, () =>
        expect(
          readChatMeeting(prisma, { ...teammate, botId }, privateSession, 0),
        ).resolves.toMatchObject({
          transcript: expect.stringContaining("Alex Rivera"),
        }),
      );
      await runAsTenant(teammate, () =>
        prisma.artifact.delete({ where: { meetingSessionId: privateSession } }),
      );
      await runAsTenant(actor, async () => {
        expect((await service.transcript(actor, privateSession)).artifactAvailable).toBe(false);
        await service.shareTranscript(actor, privateSession);
        expect((await service.transcript(actor, privateSession)).artifactAvailable).toBe(true);
      });
    } finally {
      await jobs.close();
      await pool.end();
    }
  });

  it("dates and orders meetings by when they took place", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const service = new MeetingService({ prisma, jobs, events: createThreadEvents(prisma) });
    const organizationId = randomUUID();
    const userId = randomUUID();
    const spaceId = randomUUID();
    const botId = randomUUID();
    const email = `${userId}@meeting.example.test`;
    const actor = { userId, spaceId, email, isDeploymentOwner: false };
    const day = (date: number) => new Date(Date.UTC(2026, 11, date, 12));
    const session = { spaceId, userId, botId, provider: "emulator", platform: "google_meet" };
    const byHand = { ...session, id: randomUUID(), status: "ready", createdAt: day(5) };
    const booked = { ...byHand, id: randomUUID(), createdAt: day(1), scheduledFor: day(10) };
    // The provider reported this one, then it was removed before its start.
    const removed = { ...booked, id: randomUUID(), status: "ended", scheduledFor: day(20) };
    try {
      await runAsSystem("seed meeting history fixture", async () => {
        await prisma.user.create({ data: { id: userId, email, name: "Fixture" } });
        await prisma.organization.create({
          data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: day(1) },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Fixture" } });
        await prisma.bot.create({
          data: { id: botId, userId, spaceId, color: "ink", name: "Atlas" },
        });
        await prisma.meetingSession.createMany({
          data: [
            { ...byHand, expiresAt: day(6) },
            { ...booked, receivedAt: day(11), expiresAt: day(11) },
            { ...removed, receivedAt: day(8), expiresAt: day(21) },
            // Enough newer starts to push the booked one out of a cut made by start alone.
            ...Array.from({ length: 49 }, () => ({
              ...removed,
              id: randomUUID(),
              receivedAt: day(4),
              expiresAt: day(21),
            })),
          ],
        });
      });
      const { meetings } = await runAsTenant(actor, () => service.list(actor, botId));
      expect(meetings).toHaveLength(50);
      expect(meetings.slice(0, 3)).toMatchObject([
        { id: booked.id, createdAt: day(10).getTime() },
        { id: removed.id, createdAt: day(8).getTime() },
        { id: byHand.id, createdAt: day(5).getTime() },
      ]);
    } finally {
      await jobs.close();
      await pool.end();
    }
  });

  it("sends one recap message with the transcript in the sender's chat, for shared speech only", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const provider = new MeetingEmulator();
    const events = createThreadEvents(prisma);
    const service = new MeetingService({ prisma, jobs, provider, events });
    const userId = randomUUID();
    const spaceId = randomUUID();
    const botId = randomUUID();
    const email = `${userId}@meeting.example.test`;
    const actor = { userId, spaceId, email, isDeploymentOwner: false };
    try {
      const shared = await runAsSystem("seed meeting recap fixture", async () => {
        const member = { organizationId: spaceId, userId, role: "owner", createdAt: new Date() };
        await prisma.user.create({ data: { id: userId, email, name: "Fixture" } });
        await prisma.organization.create({
          data: { id: spaceId, name: "Fixture", slug: spaceId, createdAt: new Date() },
        });
        await prisma.space.create({
          data: { id: spaceId, organizationId: spaceId, name: "Fixture" },
        });
        await prisma.member.create({ data: { ...member, id: randomUUID() } });
        await prisma.spaceMember.create({ data: { ...member, id: randomUUID(), spaceId } });
        await prisma.bot.create({
          data: { id: botId, userId, spaceId, color: "ink", name: "Atlas" },
        });
        return prisma.thread.create({ data: { spaceId, botId, userId } });
      });
      const attend = async (share: boolean, beforeLeave?: () => Promise<unknown>) => {
        await service.join(actor, botId, "https://meet.google.com/abc-defg-hij", share);
        const { id } = (await service.list(actor, botId)).meetings[0]!;
        await beforeLeave?.();
        await service.leave(actor, id);
        await service.work({ sessionId: id, action: "transcript" });
        await service.work({ sessionId: id, action: "transcript" });
        expect((await service.transcript(actor, id)).turns).toBeDefined();
        const messages = await prisma.message.findMany({
          where: { clientNonce: `meeting-recap:${id}` },
          select: { id: true, threadId: true, blocks: true },
        });
        const runs = messages.length
          ? await prisma.run.findMany({
              where: { sourceMessageId: { in: messages.map((m) => m.id) } },
            })
          : [];
        return { id, messages, runs };
      };
      await runAsTenant(actor, async () => {
        const first = await attend(true);
        expect(first.messages).toHaveLength(1);
        expect(first.messages[0]!.threadId).toBe(shared.id);
        expect(first.runs).toMatchObject([
          { userId, threadId: shared.id, trigger: "user", status: "queued" },
        ]);

        expect((await attend(false)).messages).toEqual([]);

        const silent = vi.spyOn(provider, "downloadTranscript").mockResolvedValue([]);
        expect((await attend(true)).messages).toEqual([]);
        silent.mockRestore();

        const setBot = (data: Prisma.BotUpdateInput) =>
          prisma.bot.update({ where: { id: botId }, data });
        await setBot({ disabledBuiltinTools: ["read_meeting_transcript"] });
        expect((await attend(true)).messages).toEqual([]);

        await setBot({ disabledBuiltinTools: [] });
        expect((await attend(true, () => setBot({ archivedAt: new Date() }))).messages).toEqual([]);

        await setBot({ archivedAt: null, conversationMode: "private" });
        const own = await attend(true);
        expect(own.runs).toHaveLength(1);
        const chat = await prisma.thread.findUniqueOrThrow({
          where: { id: own.runs[0]!.threadId },
        });
        expect(chat).toMatchObject({ memberBotId: botId, memberUserId: userId });

        // Private-chat transcript reads stay scoped to the person who sent the bot.
        const asking = { ...actor, botId, trigger: "user" };
        const mine = meetingChatOf(asking, chat, null)!;
        expect((await recentChatMeetings(prisma, mine))[0]?.id).toBe(own.id);
        expect((await readChatMeeting(prisma, mine, own.id, 0))?.transcript).toContain("Friday");
        const other = { ...asking, userId: randomUUID() };
        expect(meetingChatOf(other, chat, null)).toBeUndefined();
        const theirs = meetingChatOf(other, { ...chat, memberUserId: other.userId }, null)!;
        expect(await recentChatMeetings(prisma, theirs)).toEqual([]);
        expect((await listChatTranscripts(prisma, theirs)).meetings).toEqual([]);
        expect(await readChatMeeting(prisma, theirs, own.id, 0)).toBeNull();

        // Subscribed routines wake on meeting.transcript.ready for shared transcripts only.
        await setBot({ conversationMode: "shared" });
        await prisma.routine.create({
          data: {
            spaceId,
            userId,
            botId,
            name: "Post-meeting CRM sync",
            prompt: "Sync meeting outcomes to CRM",
            crons: [],
            subscriptions: [{ kind: "event", topic: "meeting.transcript.ready" }],
            active: true,
          },
        });
        const sharedEvent = await attend(true);
        const eventRuns = await prisma.run.findMany({
          where: { botId, trigger: "webhook" },
          omit: { prompt: false },
        });
        expect(eventRuns).toHaveLength(1);
        expect(eventRuns[0]!.prompt).toContain("meeting.transcript.ready");
        expect(eventRuns[0]!.prompt).toContain(sharedEvent.id);
        await attend(false);
        expect(await prisma.run.count({ where: { botId, trigger: "webhook" } })).toBe(1);
      });
    } finally {
      await jobs.close();
      await pool.end();
    }
  });
});
