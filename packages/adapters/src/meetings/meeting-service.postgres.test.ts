import { randomUUID } from "node:crypto";
import type { MeetingProvider } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import { createDb, createThreadEvents, runAsSystem, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { MeetingEmulator } from "../providers/meeting/emulator/meeting-emulator.js";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { createArtifactStore } from "../storage/artifact-store-factory.js";
import { listChatTranscripts, readChatMeeting, recentChatMeetings } from "./meeting-chat.js";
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

  it("queues one recap in the chat of who sent the bot, for shared speech only", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const provider = new MeetingEmulator();
    const service = new MeetingService({
      prisma,
      jobs,
      provider,
      events: createThreadEvents(prisma),
    });
    const [organizationId, userId, spaceId, botId] = [1, 2, 3, 4].map(() => randomUUID()) as [
      string,
      string,
      string,
      string,
    ];
    const email = `${userId}@meeting.example.test`;
    const actor = { userId, spaceId, email, isDeploymentOwner: false };
    try {
      const shared = await runAsSystem("seed meeting recap fixture", async () => {
        const createdAt = new Date();
        const role = "owner";
        await prisma.user.create({ data: { id: userId, email, name: "Fixture" } });
        await prisma.organization.create({
          data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Fixture" } });
        await prisma.member.create({
          data: { id: randomUUID(), organizationId, userId, role, createdAt },
        });
        await prisma.spaceMember.create({
          data: { id: randomUUID(), organizationId, userId, spaceId, role, createdAt },
        });
        await prisma.bot.create({
          data: { id: botId, userId, spaceId, color: "ink", name: "Atlas" },
        });
        return prisma.thread.create({ data: { spaceId, botId, userId } });
      });
      const attend = async (share = true) => {
        await service.join(actor, botId, "https://meet.google.com/abc-defg-hij", share);
        const { id } = (await service.list(actor, botId)).meetings[0]!;
        await service.leave(actor, id);
        const work = { sessionId: id, action: "transcript" } as const;
        await service.work(work);
        await service.work(work);
        expect((await service.transcript(actor, id)).turns).toBeDefined();
        return prisma.run.findMany({
          where: { clientNonce: `meeting-recap:${id}` },
          select: { threadId: true, userId: true, trigger: true, status: true },
        });
      };
      await runAsTenant(actor, async () => {
        const recap = { userId, trigger: "meeting", status: "queued" };
        expect(await attend()).toEqual([{ ...recap, threadId: shared.id }]);
        expect(await attend(false)).toEqual([]);

        const silent = vi.spyOn(provider, "downloadTranscript").mockResolvedValue([]);
        expect(await attend()).toEqual([]);
        silent.mockRestore();

        const bot = { where: { id: botId } };
        await prisma.bot.update({
          ...bot,
          data: { disabledBuiltinTools: ["read_meeting_transcript"] },
        });
        expect(await attend()).toEqual([]);

        await prisma.bot.update({
          ...bot,
          data: { disabledBuiltinTools: [], conversationMode: "private" },
        });
        const [own] = await attend();
        expect(
          await prisma.thread.findUniqueOrThrow({ where: { id: own!.threadId } }),
        ).toMatchObject({ memberBotId: botId, memberUserId: userId });
      });
    } finally {
      await jobs.close();
      await pool.end();
    }
  });
});
