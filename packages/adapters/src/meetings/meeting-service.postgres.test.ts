import { randomUUID } from "node:crypto";
import type { MeetingProvider } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import { createDb, createThreadEvents, runAsSystem, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { MeetingEmulator } from "../providers/meeting/emulator/meeting-emulator.js";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { createArtifactStore } from "../storage/artifact-store-factory.js";
import { meetingCalendarScope } from "./calendar/calendar-notifications.js";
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

  it("keeps every meeting control and retries a camera change the provider missed", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const provider = new MeetingEmulator();
    const events = createThreadEvents(prisma);
    const publish = vi.spyOn(events, "publishSpaceChange");
    const service = new MeetingService({ prisma, jobs, provider, events });
    const organizationId = randomUUID();
    const userId = randomUUID();
    const spaceId = randomUUID();
    const botId = randomUUID();
    const email = "controls@meeting.example.test";
    const actor = { userId, spaceId, email, isDeploymentOwner: false };
    const cameraJob = async (id: string) =>
      (
        await pool.query("SELECT 1 FROM graphile_worker.jobs WHERE key = $1", [
          `meeting:${id}:camera`,
        ])
      ).rowCount;
    try {
      await runAsSystem("seed meeting controls fixture", async () => {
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
      await runAsTenant(actor, async () => {
        await service.join(actor, botId, "https://meet.google.com/abc-defg-hij");
        const id = (await service.list(actor, botId)).meetings[0]!.id;
        const saved = () =>
          prisma.meetingSession
            .findUniqueOrThrow({ where: { id }, select: { safety: true } })
            .then(({ safety }) => safety);

        // Two controls at once each keep the other's change.
        await Promise.all([
          service.control(actor, id, "disableInteractivity"),
          service.control(actor, id, "turnOffCamera"),
        ]);
        expect(await saved()).toMatchObject({ muted: true, cameraOff: true });
        expect(await cameraJob(id)).toBe(0);

        const missed = vi
          .spyOn(provider, "disableCamera")
          .mockRejectedValueOnce(new Error("provider unavailable"));
        await service.control(actor, id, "turnOffCamera");
        expect(missed).toHaveBeenCalledTimes(1);
        // The saved setting stands, and Graphile holds the retry.
        expect(await cameraJob(id)).toBe(1);
        await service.work({ sessionId: id, action: "camera" });
        expect(missed).toHaveBeenLastCalledWith(id, expect.any(AbortSignal));
        expect(missed).toHaveBeenCalledTimes(2);
        expect(publish).not.toHaveBeenCalledWith(
          meetingCalendarScope(spaceId, userId),
          "meetingCalendar",
        );
      });

      const scheduled = randomUUID();
      await runAsSystem("seed a calendar reservation", () =>
        prisma.meetingSession.create({
          data: {
            id: scheduled,
            spaceId,
            userId,
            botId,
            provider: provider.describe().id,
            platform: "google_meet",
            status: "scheduled",
            activeKey: `calendar:${scheduled}`,
            expiresAt: new Date(Date.now() + 3 * 60 * 60_000),
            scheduledFor: new Date(Date.now() + 60 * 60_000),
            requestedAt: new Date(),
          },
        }),
      );
      await runAsTenant(actor, async () => {
        await service.control(actor, scheduled, "disableInteractivity");
        // The upcoming calendar list shows the controls, so it hears about the change too.
        expect(publish).toHaveBeenCalledWith(
          meetingCalendarScope(spaceId, userId),
          "meetingCalendar",
        );
        expect(await cameraJob(scheduled)).toBe(0);
      });
      const teammate = { ...actor, userId: randomUUID() };
      await runAsTenant(teammate, () =>
        expect(service.control(teammate, scheduled, "turnOffCamera")).rejects.toMatchObject({
          kind: "NOT_FOUND",
        }),
      );
    } finally {
      await jobs.close();
      await pool.end();
    }
  });
});
