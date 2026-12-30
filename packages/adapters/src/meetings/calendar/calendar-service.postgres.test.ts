import { randomUUID } from "node:crypto";
import type {
  JobPublisher,
  MeetingCalendarProvider,
  MeetingJoinRequest,
} from "@rakazo/adapter-kit";
import { meetingCalendarActions } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import {
  createDb,
  createThreadEvents,
  leaveSpace,
  runAsSystem,
  runAsTenant,
  setBotAccess,
  withLease,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { releaseCalendarAutoJoin } from "../../bots/bot-lifecycle.js";
import { MeetingEmulator } from "../../providers/meeting/emulator/meeting-emulator.js";
import { RecallCalendarEmulator } from "../../providers/meeting/recall/calendar-emulator.js";
import { countSpaceMeetingsForDay, countSpaceMeetingsInPastDay } from "../meeting-quota.js";
import { MeetingService } from "../meeting-service.js";
import {
  verifyAutoJoinRaces,
  verifyPrivateAttachment,
  verifySeriesPrivacy,
  verifyWithdrawnBookings,
} from "./calendar-races.test-support.js";
import { MeetingCalendarService } from "./calendar-service.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

postgres("meeting calendar reconciliation (PostgreSQL)", () => {
  it("reconciles series, occurrence overrides, edits, deduplication, and disconnects", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const org = randomUUID();
    const spaceId = randomUUID();
    const botId = randomUUID();
    const first = { spaceId, userId: randomUUID() };
    const second = { spaceId, userId: randomUUID() };
    const now = new Date("2026-11-18T10:00:00Z");
    let clock = now;
    const emulator = new RecallCalendarEmulator(now);
    const resolved = async () => {};
    const jobs: JobPublisher = {
      enqueue: vi.fn(resolved),
      enqueueIn: vi.fn(resolved),
      enqueueManyIn: vi.fn(resolved),
      cancel: vi.fn(resolved),
      cancelIn: vi.fn(resolved),
      close: vi.fn(resolved),
    };
    const publish = vi.fn(resolved);
    const buildJoin = vi.fn((input: MeetingJoinRequest) => Promise.resolve(input));
    const provider = new MeetingEmulator();
    const leave = vi.spyOn(provider, "leave");
    const left = () => leave.mock.calls.map(([id]) => id);
    const service = new MeetingCalendarService({
      meetings: new MeetingService({ prisma, jobs, provider, events: createThreadEvents(prisma) }),
      prisma,
      provider: emulator.provider,
      jobs,
      webOrigin: "https://rakazo.example.test",
      oauthStateKey: "offline-fixture-key",
      enabled: (space) => space === spaceId,
      buildJoin,
      publish,
      now: () => clock,
    });
    try {
      await runAsSystem("seed calendar integration fixture", async () => {
        await prisma.organization.create({
          data: { id: org, name: "Calendar test", slug: org, createdAt: now },
        });
        await prisma.space.create({
          data: { id: spaceId, name: "Calendar test", organizationId: org },
        });
        for (const { userId } of [first, second]) {
          await prisma.user.create({
            data: { id: userId, name: "Calendar fixture", email: `${userId}@rakazo.test` },
          });
          await prisma.member.create({
            data: { id: randomUUID(), organizationId: org, userId, role: "member", createdAt: now },
          });
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              organizationId: org,
              spaceId,
              userId,
              role: "member",
              createdAt: now,
            },
          });
        }
        await prisma.bot.create({
          data: { id: botId, spaceId, userId: first.userId, name: "Atlas", color: "ink" },
        });
      });

      const start = await runAsTenant(first, () =>
        service.authorization.begin(first, "web", { botId }),
      );
      const firstCode = new URL(start.authorizationUrl).searchParams.get("code")!;
      await expect(
        service.authorization.completeFromBrowser(second.userId, start.state, firstCode),
      ).rejects.toMatchObject({
        kind: "BAD_REQUEST",
      });
      await expect(
        service.authorization.completeFromBrowser(first.userId, start.state, firstCode),
      ).resolves.toBe(botId);
      const startSecond = await runAsTenant(second, () =>
        service.authorization.begin(second, "web"),
      );
      await service.authorization.completeFromBrowser(
        second.userId,
        startSecond.state,
        new URL(startSecond.authorizationUrl).searchParams.get("code")!,
      );

      const listing = (owner: typeof first) =>
        runAsTenant(owner, () => service.upcoming(owner, botId));
      const firstEvents = (await listing(first)).events;
      const secondEvents = (await listing(second)).events;
      const firstReview = firstEvents[0]!;
      const secondReview = secondEvents[0]!;
      const lastReview = firstEvents.at(-1)!;

      await expect(
        runAsTenant(second, () => service.updateSelection(second, botId, firstReview.id, "once")),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
      const otherBot = randomUUID();
      await runAsSystem("seed another calendar bot", () =>
        prisma.bot.create({
          data: { id: otherBot, spaceId, userId: first.userId, name: "Notes", color: "ink" },
        }),
      );
      const secondCalendar = await runAsTenant(second, () =>
        prisma.meetingCalendarConnection.findFirstOrThrow({ where: second }),
      );
      await verifyAutoJoinRaces(prisma, service, emulator, second, otherBot, secondCalendar.id);
      expect(emulator.scheduled(secondReview.id)).toBeTruthy();
      const cleaned = deferred();
      await runAsTenant(first, () =>
        setBotAccess(
          prisma,
          first,
          { botId: otherBot, access: "selected", members: [] },
          async (tx, retained) => {
            const sync = await releaseCalendarAutoJoin(
              tx,
              otherBot,
              { jobs, meetingCalendar: service },
              retained,
            );
            return async () => {
              await sync?.();
              cleaned.resolve();
            };
          },
        ),
      );
      await cleaned.promise;
      expect(emulator.scheduled(secondReview.id)).toBeUndefined();
      await expect(
        runAsTenant(second, () => service.setAutoJoin(second, otherBot, true)),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
      await runAsTenant(second, () => service.setAutoJoin(second, otherBot, false));

      // A calendar lease can keep the disable request from reaching the provider until after start.
      await runAsTenant(second, () => service.setAutoJoin(second, botId, true));
      await runAsSystem("hold the calendar during cancellation", () =>
        withLease(prisma, `meeting-calendar:${secondCalendar.id}`, { ttlMs: 30_000 }, () =>
          runAsTenant(second, () => service.setAutoJoin(second, botId, false)),
        ),
      );
      expect(emulator.scheduled(secondReview.id)).toBeTruthy();
      const cleanupJob = vi.mocked(jobs.enqueue).mock.calls.at(-1)?.[0];
      if (cleanupJob?.name !== "meeting.calendar-sync")
        throw new Error("Expected calendar cleanup job");
      const lateJoin = emulator.scheduled(secondReview.id);
      await verifyWithdrawnBookings(
        prisma,
        second,
        lateJoin,
        emulator,
        secondCalendar.id,
        secondEvents.at(-1)!.id,
      );
      clock = new Date(secondReview.startsAt + 1);
      await service.sync(cleanupJob.payload.connectionId);
      expect(left()).toContain(lateJoin);
      expect(emulator.scheduled(secondReview.id)).toBeUndefined();
      clock = now;

      await runAsTenant(second, () => service.setAutoJoin(second, botId, true));
      const live = emulator.scheduled(secondReview.id);
      const invitation = {
        summary: "Design review",
        recurringEventId: "design-review",
        organizer: { email: `${first.userId}@rakazo.test` },
        attendees: [
          { email: `${second.userId}@rakazo.test`, self: true, responseStatus: "accepted" },
        ],
      };
      const audience = () =>
        runAsTenant(second, () =>
          prisma.meetingCalendarBooking.findUniqueOrThrow({
            where: {
              connectionId_eventId: { connectionId: secondCalendar.id, eventId: secondReview.id },
            },
            select: { internalMeeting: true },
          }),
        );
      emulator.revision(secondReview.id, { raw: invitation });
      await service.sync(secondCalendar.id);
      expect((await audience()).internalMeeting).toBe(true);
      emulator.revision(secondReview.id, { raw: { ...invitation, attendeesOmitted: true } });
      await service.sync(secondCalendar.id);
      expect((await audience()).internalMeeting).toBe(false);
      expect(emulator.scheduled(secondReview.id)).toBe(live);
      const pendingZoom = secondEvents.find((event) => event.platform === "zoom")!;
      const cancelled = emulator.scheduled(pendingZoom.id);
      expect(cancelled).toBeTruthy();
      clock = new Date(pendingZoom.startsAt + 1);
      emulator.revision(pendingZoom.id, { is_deleted: true });
      const lookup = emulator.provider.getEvent.bind(emulator.provider);
      const unavailableEvent = vi
        .spyOn(emulator.provider, "getEvent")
        .mockImplementation(async (id, signal) => {
          if (id === secondReview.id) throw new Error("event unavailable");
          return lookup(id, signal);
        });
      await expect(service.sync(secondCalendar.id)).rejects.toThrow("event unavailable");
      unavailableEvent.mockRestore();
      expect(left()).toContain(cancelled);
      emulator.revision(pendingZoom.id, { is_deleted: false });
      await runAsSystem("admit a bot before opting out of future calls", () =>
        prisma.meetingSession.updateMany({
          where: { spaceId, externalId: live, closedAt: null },
          data: { status: "joined" },
        }),
      );
      emulator.revision(secondReview.id, { raw: invitation });
      await service.sync(secondCalendar.id);
      expect((await audience()).internalMeeting).toBe(true);
      emulator.revision(secondReview.id, {
        raw: {
          ...invitation,
          attendees: [
            ...invitation.attendees,
            { email: "guest@example.test", self: false, responseStatus: "accepted" },
          ],
        },
      });
      await service.sync(secondCalendar.id);
      expect((await audience()).internalMeeting).toBe(false);
      expect(left()).not.toContain(live);
      await runAsTenant(second, () => service.setAutoJoin(second, botId, false));
      await service.sync(cleanupJob.payload.connectionId);
      expect(left()).not.toContain(live);
      await runAsSystem("finish the live call before replaying the calendar", () =>
        prisma.meetingSession.updateMany({
          where: { spaceId, externalId: live, closedAt: null },
          data: { status: "ended", closedAt: clock, activeKey: null },
        }),
      );
      clock = now;
      await runAsTenant(second, () => service.setAutoJoin(second, botId, false));
      await runAsTenant(second, () => service.setAutoJoin(second, botId, true));
      const firstCalendar = await runAsTenant(first, () =>
        prisma.meetingCalendarConnection.findFirstOrThrow({ where: first }),
      );
      await runAsTenant(first, () => service.setAutoJoin(first, botId, true));
      const waiting = emulator.scheduled(secondReview.id);
      expect(waiting).toBeTruthy();
      expect(emulator.scheduled(firstReview.id)).toBe(waiting);
      clock = new Date(secondReview.startsAt + 60_000);
      const cancel = emulator.provider.unschedule.bind(emulator.provider);
      const cancellation = vi
        .spyOn(emulator.provider, "unschedule")
        .mockImplementation(async (id, signal) => {
          if (id === secondReview.id || id === firstReview.id) throw new Error("offline");
          return cancel(id, signal);
        });
      await runAsTenant(second, () => service.setAutoJoin(second, botId, false));
      expect(left()).not.toContain(waiting);
      await runAsTenant(first, () =>
        prisma.meetingSession.findFirstOrThrow({
          where: { externalId: waiting, userId: first.userId },
        }),
      );
      await runAsSystem("hold the shared bot in the waiting room", () =>
        prisma.meetingSession.updateMany({
          where: { spaceId, externalId: waiting, closedAt: null },
          data: { status: "waiting" },
        }),
      );
      await runAsTenant(first, () => service.setAutoJoin(first, botId, false));
      expect(left()).toContain(waiting);
      expect(emulator.scheduled(secondReview.id)).toBe(waiting);
      await runAsTenant(first, () => service.updateSelection(first, botId, lastReview.id, "once"));
      expect(emulator.scheduled(lastReview.id)).toBeTruthy();
      cancellation.mockRestore();
      await runAsTenant(first, () => service.updateSelection(first, botId, lastReview.id, "skip"));
      await service.sync(firstCalendar.id);
      await service.sync(secondCalendar.id);
      expect(emulator.scheduled(secondReview.id)).toBeUndefined();
      clock = now;

      await runAsTenant(first, () => service.setAutoJoin(first, otherBot, true));
      expect((await listing(first)).autoJoin).toBe("another_bot");
      await expect(
        runAsTenant(first, () => service.setAutoJoin(first, botId, true)),
      ).rejects.toMatchObject({ kind: "CONFLICT" });
      await runAsTenant(first, () =>
        service.updateSelection(first, botId, firstReview.id, "series"),
      );
      await runAsTenant(first, () =>
        service.updateSelection(first, botId, firstReview.id, "removeSeries"),
      );
      expect((await listing(first)).events[0]?.selection).toBe("another_bot");
      await verifySeriesPrivacy(prisma, service, first, otherBot, firstCalendar.id, {
        externalId: emulator.scheduled(firstReview.id),
        startsAt: firstReview.startsAt,
        laterId: lastReview.id,
        now,
        setClock(date) {
          clock = date;
        },
      });
      // Two provider events for one meeting share a single recording.
      emulator.revision(lastReview.id, {
        start_time: new Date(firstReview.startsAt).toISOString(),
        end_time: new Date(firstReview.endsAt).toISOString(),
      });
      const sharing = async () => {
        const externalId = emulator.scheduled(firstReview.id);
        expect(externalId).toBeTruthy();
        expect(emulator.scheduled(lastReview.id)).toBe(externalId);
        return runAsTenant(
          first,
          async () =>
            (
              await prisma.meetingSession.findFirstOrThrow({
                where: { botId: otherBot, externalId, status: "scheduled" },
              })
            ).shareTranscript,
        );
      };
      await runAsTenant(first, () =>
        service.updateSelection(first, otherBot, firstReview.id, "once"),
      );
      expect(await sharing()).toBe(false);
      await runAsTenant(first, () =>
        service.updateSelection(first, otherBot, firstReview.id, "once", true),
      );
      expect(await sharing()).toBe(true);
      await runAsTenant(first, () =>
        service.updateSelection(first, otherBot, lastReview.id, "once"),
      );
      expect(await sharing()).toBe(false);
      emulator.revision(lastReview.id, {
        start_time: new Date(lastReview.startsAt).toISOString(),
        end_time: new Date(lastReview.endsAt).toISOString(),
      });
      await runAsTenant(first, () =>
        prisma.meetingSession.updateMany({
          where: { botId: otherBot, status: "scheduled" },
          data: { status: "ended", activeKey: null, closedAt: now },
        }),
      );
      const sync = await runAsTenant(second, () =>
        prisma.$transaction(async (tx) => {
          await tx.bot.update({ where: { id: otherBot }, data: { archivedAt: now } });
          return releaseCalendarAutoJoin(tx, otherBot, { jobs, meetingCalendar: service });
        }),
      );
      await runAsTenant(first, () => service.setAutoJoin(first, botId, true));
      await sync?.();
      expect(emulator.scheduled(firstReview.id)).toBeTruthy();
      await runAsTenant(first, () => service.setAutoJoin(first, botId, false));
      expect(emulator.scheduled(firstReview.id)).toBeUndefined();
      await expect(
        runAsTenant(first, () => service.setAutoJoin(first, otherBot, true)),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
      await expect(
        runAsTenant(first, () =>
          service.updateSelection(first, otherBot, firstReview.id, "series"),
        ),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
      await runAsTenant(first, () =>
        prisma.bot.update({ where: { id: otherBot }, data: { archivedAt: null } }),
      );
      expect((await listing(first)).autoJoin).toBe("off");
      expect((await listing(first)).events[0]?.selection).toBe("none");
      // Rules have no bot foreign key. A stale series must yield to a new calendar owner.
      await runAsTenant(first, () => service.setAutoJoin(first, otherBot, true));
      await runAsTenant(first, () =>
        service.updateSelection(first, otherBot, firstReview.id, "series"),
      );
      await runAsSystem("delete the calendar owner bot", () =>
        prisma.bot.delete({ where: { id: otherBot } }),
      );
      expect((await listing(first)).autoJoin).toBe("off");
      await runAsTenant(first, () => service.setAutoJoin(first, botId, true));
      expect((await listing(first)).autoJoin).toBe("this_bot");
      expect((await listing(first)).events[0]?.selection).toBe("once");
      expect((await listing(second)).autoJoin).toBe("off");
      expect(emulator.scheduled(firstReview.id)).toBeTruthy();
      expect(emulator.scheduled(lastReview.id)).toBeTruthy();
      await runAsTenant(first, () => service.updateSelection(first, botId, firstReview.id, "skip"));
      expect(emulator.scheduled(firstReview.id)).toBeUndefined();
      expect(emulator.scheduled(lastReview.id)).toBeTruthy();
      await runAsTenant(first, () => service.setAutoJoin(first, botId, false));
      expect(emulator.scheduled(lastReview.id)).toBeUndefined();
      const teamsLink =
        "https://teams.microsoft.com/l/meetup-join/19%3Ameeting_Fake%2Bthread%40thread.v2/0?context=%7B%22Tid%22%3A%22fake-tenant%22%7D";
      emulator.revision(lastReview.id, { meeting_url: teamsLink });
      expect((await listing(first)).events.find(({ id }) => id === lastReview.id)).toMatchObject({
        platform: "microsoft_teams",
      });
      await runAsTenant(first, () => service.updateSelection(first, botId, lastReview.id, "once"));
      expect(emulator.scheduledLink(lastReview.id)).toBe(teamsLink);
      await runAsTenant(first, () =>
        service.updateSelection(first, botId, firstReview.id, "series"),
      );
      expect(emulator.scheduled(firstReview.id)).toBeTruthy();
      expect(emulator.scheduled(lastReview.id)).toBeTruthy();
      await runAsTenant(first, () =>
        service.updateSelection(first, botId, firstReview.id, "removeSeries"),
      );
      expect(emulator.scheduled(firstReview.id)).toBeUndefined();
      expect(emulator.scheduled(lastReview.id)).toBeUndefined();
      await verifyPrivateAttachment(
        prisma,
        service,
        first,
        second,
        botId,
        secondCalendar.id,
        firstReview.id,
        secondReview.id,
        emulator,
      );
      const scheduledReview = emulator.scheduled(lastReview.id);
      await runAsSystem("delay sync while changing calendar defaults", () =>
        withLease(prisma, `meeting-calendar:${firstCalendar.id}`, { ttlMs: 30_000 }, () =>
          runAsTenant(first, () => service.setAutoJoin(first, botId, false)),
        ),
      );
      const readBooking = () =>
        runAsTenant(first, () =>
          prisma.meetingCalendarBooking.findUniqueOrThrow({
            where: {
              connectionId_eventId: { connectionId: firstCalendar.id, eventId: lastReview.id },
            },
          }),
        );
      expect(await readBooking()).toMatchObject({ seriesId: expect.any(String), withdrawn: false });
      await service.sync(firstCalendar.id);
      expect((await readBooking()).withdrawn).toBe(false);
      expect(emulator.scheduled(lastReview.id)).toBe(scheduledReview);
      publish.mockClear();
      await service.sync(firstCalendar.id);
      expect(publish).not.toHaveBeenCalled();
      expect(emulator.scheduled(firstReview.id)).toBeTruthy();
      expect(emulator.scheduled(firstReview.id)).toBe(emulator.scheduled(secondReview.id));
      expect(emulator.scheduled(lastReview.id)).toBeTruthy();
      const reservation = emulator.scheduled(firstReview.id);
      const ownReservation = () =>
        runAsTenant(first, () =>
          prisma.meetingSession.findFirstOrThrow({
            where: { provider: emulator.provider.id, externalId: reservation },
          }),
        );
      expect((await ownReservation()).shareTranscript).toBe(false);
      await runAsTenant(second, () =>
        service.updateSelection(second, botId, secondReview.id, "once", true),
      );
      expect((await ownReservation()).shareTranscript).toBe(false);
      const scheduleOnSharingChange = vi.spyOn(emulator.provider, "schedule");
      await runAsTenant(first, () =>
        service.updateSelection(first, botId, firstReview.id, "series", true),
      );
      expect((await ownReservation()).shareTranscript).toBe(true);
      await runAsTenant(second, () =>
        service.updateSelection(second, botId, secondReview.id, "once", false),
      );
      expect((await ownReservation()).shareTranscript).toBe(false);
      await runAsTenant(second, () =>
        service.updateSelection(second, botId, secondReview.id, "once", true),
      );
      expect((await ownReservation()).shareTranscript).toBe(true);
      expect(emulator.scheduled(firstReview.id)).toBe(reservation);
      expect(scheduleOnSharingChange).not.toHaveBeenCalled();
      scheduleOnSharingChange.mockRestore();
      expect(jobs.enqueueIn).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          name: "meeting.work",
          payload: expect.objectContaining({ action: "expire" }),
        }),
      );

      await runAsTenant(first, () => service.updateSelection(first, botId, firstReview.id, "skip"));
      expect(emulator.scheduled(firstReview.id)).toBeUndefined();
      expect(emulator.scheduled(secondReview.id)).toBeTruthy();

      const shared = await runAsTenant(second, () =>
        prisma.meetingSession.findFirst({
          where: {
            provider: emulator.provider.id,
            externalId: emulator.scheduled(secondReview.id),
          },
        }),
      );
      expect(shared?.userId).toBe(second.userId);
      expect(shared?.shareTranscript).toBe(true);
      expect(
        await runAsTenant(first, () =>
          prisma.meetingSession.findFirst({
            where: { id: shared?.id },
          }),
        ),
      ).toBeNull();

      const old = emulator.scheduled(lastReview.id);
      emulator.revision(lastReview.id, {
        start_time: new Date(lastReview.startsAt + 60_000).toISOString(),
        end_time: new Date(lastReview.endsAt + 60_000).toISOString(),
      });
      const owner = await runAsTenant(first, () =>
        prisma.meetingCalendarConnection.findFirstOrThrow({ where: first }),
      );
      await service.sync(owner.id);
      expect(emulator.scheduled(lastReview.id)).toBeTruthy();
      expect(emulator.scheduled(lastReview.id)).not.toBe(old);
      const laterDate = now.getTime() + 15 * 24 * 60 * 60_000;
      emulator.revision(lastReview.id, {
        start_time: new Date(laterDate).toISOString(),
        end_time: new Date(laterDate + 30 * 60_000).toISOString(),
      });
      await service.sync(owner.id);
      expect(emulator.scheduled(lastReview.id)).toBeUndefined();
      expect((await listing(first)).events.some(({ id }) => id === lastReview.id)).toBe(false);
      clock = new Date(now.getTime() + 2 * 24 * 60 * 60_000);
      await service.sync(owner.id);
      expect(emulator.scheduled(lastReview.id)).toBeTruthy();
      clock = now;
      emulator.revision(lastReview.id, { is_deleted: true });
      await service.sync(owner.id);
      expect(emulator.scheduled(lastReview.id)).toBeUndefined();

      const zoom = firstEvents.find(({ platform }) => platform === "zoom")!;
      const fullDay = new Date(zoom.startsAt);
      // The canceled Zoom admission already consumed one slot.
      const quotaSessions = Array.from({ length: 19 }, () => randomUUID());
      await runAsSystem("seed completed meetings on the calendar event's UTC day", () =>
        prisma.meetingSession.createMany({
          data: quotaSessions.map((id) => ({
            id,
            spaceId,
            userId: second.userId,
            botId,
            platform: "zoom",
            provider: emulator.provider.id,
            status: "ended",
            createdAt: fullDay,
            expiresAt: fullDay,
          })),
        }),
      );

      const afterMidnight = new Date(
        Date.UTC(fullDay.getUTCFullYear(), fullDay.getUTCMonth(), fullDay.getUTCDate() + 1, 0, 1),
      );
      await runAsSystem("compare the UTC day and rolling meeting usage", async () => {
        expect(await countSpaceMeetingsForDay(prisma, spaceId, afterMidnight)).toBe(0);
        expect(await countSpaceMeetingsInPastDay(prisma, spaceId, afterMidnight)).toBe(20);
      });

      await runAsTenant(first, () => service.updateSelection(first, botId, zoom.id, "once"));
      expect(emulator.scheduled(zoom.id)).toBeUndefined();
      expect((await listing(first)).events.find(({ id }) => id === zoom.id)).toMatchObject({
        selection: "once",
        scheduled: false,
        quotaReached: true,
      });
      // Give the second calendar one free slot and two different events on the same day.
      const automatic = secondEvents.find((event) => event.platform === "zoom")!;
      const picked = secondEvents.at(-1)!;
      emulator.revision(picked.id, {
        start_time: new Date(automatic.startsAt + 60_000).toISOString(),
        end_time: new Date(automatic.endsAt).toISOString(),
      });
      await runAsSystem("release one meeting slot", () =>
        prisma.meetingSession.delete({ where: { id: quotaSessions[0]! } }),
      );
      await runAsTenant(second, () => service.setAutoJoin(second, botId, true));
      const covered = (await listing(second)).events.find(({ id }) => id === automatic.id)!;
      expect(meetingCalendarActions(covered)).toEqual(["once", "skip"]);
      expect(emulator.scheduled(automatic.id)).toBeTruthy();
      expect(emulator.scheduled(picked.id)).toBeUndefined();
      // A rejected explicit request returns capacity to the displaced event in this same pass.
      emulator.denyNextSchedule(400);
      await runAsTenant(second, () => service.updateSelection(second, botId, picked.id, "once"));
      expect(emulator.scheduled(picked.id)).toBeUndefined();
      const displacedBot = emulator.scheduled(automatic.id);
      expect(displacedBot).toBeTruthy();
      let admittedBeforeRemoval = false;
      const observeRemoval = vi
        .spyOn(emulator.provider, "unschedule")
        .mockImplementationOnce(async (id) => {
          expect(id).toBe(automatic.id);
          admittedBeforeRemoval = Boolean(
            await prisma.meetingCalendarBooking.findFirst({
              where: { connectionId: secondCalendar.id, eventId: picked.id },
            }),
          );
          throw new Error("failed to cancel displaced booking");
        });
      await runAsTenant(second, () => service.updateSelection(second, botId, picked.id, "once"));
      observeRemoval.mockRestore();
      expect(admittedBeforeRemoval).toBe(true);
      expect(left()).toContain(displacedBot);
      expect(
        await runAsTenant(second, () =>
          prisma.meetingSession.findFirstOrThrow({
            where: { externalId: displacedBot, botId },
          }),
        ),
      ).toMatchObject({ shareTranscript: false });
      await service.sync(secondCalendar.id);
      expect(emulator.scheduled(automatic.id)).toBeUndefined();
      expect(emulator.scheduled(picked.id)).toBeTruthy();
      await runAsTenant(second, () => service.setAutoJoin(second, botId, false));
      await runAsTenant(second, () => service.updateSelection(second, botId, picked.id, "skip"));
      emulator.revision(picked.id, {
        start_time: new Date(picked.startsAt).toISOString(),
        end_time: new Date(picked.endsAt).toISOString(),
      });
      await runAsSystem("free calendar capacity", () =>
        prisma.meetingSession.deleteMany({ where: { id: { in: quotaSessions } } }),
      );
      await service.sync(owner.id);
      const originalBot = emulator.scheduled(zoom.id);
      expect(originalBot).toBeTruthy();
      expect((await listing(first)).events.find(({ id }) => id === zoom.id)).toMatchObject({
        scheduled: true,
        quotaReached: false,
      });
      const revisedLink = "https://zoom.us/j/12345678901?pwd=changed-fixture-password";
      emulator.revision(zoom.id, { meeting_url: revisedLink });
      await service.sync(owner.id);
      expect(emulator.scheduled(zoom.id)).toBe(originalBot);
      expect(emulator.scheduledLink(zoom.id)).toBe(revisedLink);
      emulator.revision(zoom.id, {
        meeting_url: "https://zoom.us/j/12345678901?pwd=retry-fixture",
      });
      emulator.denyNextSchedule(503);
      await expect(service.sync(owner.id)).rejects.toThrow();
      expect(emulator.scheduled(zoom.id)).toBe(originalBot);
      emulator.denyNextSchedule(400);
      await service.sync(owner.id);
      expect(emulator.scheduled(zoom.id)).toBeUndefined();
      expect((await listing(first)).events.find(({ id }) => id === zoom.id)?.selection).toBe(
        "skipped",
      );
      await runAsTenant(first, () => service.updateSelection(first, botId, zoom.id, "once"));
      expect(emulator.scheduled(zoom.id)).toBeTruthy();

      await runAsSystem("deactivate the calendar owner", () =>
        prisma.user.update({ where: { id: first.userId }, data: { deactivatedAt: now } }),
      );
      await service.sync(owner.id);
      expect(emulator.scheduled(zoom.id)).toBeUndefined();
      expect((await listing(first)).connected).toBe(false);
      await runAsTenant(second, () => service.disconnect(second));
      expect(emulator.scheduled(secondReview.id)).toBeUndefined();
      expect((await listing(second)).connected).toBe(false);
      const authorize = async () => {
        const began = await runAsTenant(second, () => service.authorization.begin(second, "web"));
        const code = new URL(began.authorizationUrl).searchParams.get("code")!;
        return {
          complete: () =>
            service.authorization.completeFromBrowser(second.userId, began.state, code),
        };
      };
      const unavailable = await authorize();
      emulator.failNextOAuthExchange(503);
      await expect(unavailable.complete()).rejects.toMatchObject({ kind: "SERVICE_UNAVAILABLE" });
      expect((await listing(second)).connecting).toBe(false);

      const sessionId = randomUUID();
      await runAsSystem("register desktop test session", () =>
        prisma.session.create({
          data: {
            id: sessionId,
            userId: second.userId,
            token: randomUUID(),
            expiresAt: new Date(clock.getTime() + 60 * 60_000),
          },
        }),
      );
      const desktop = await runAsTenant(second, () =>
        service.authorization.begin(second, "desktop", {
          loopbackPort: 52_133,
          sessionId,
        }),
      );
      const launch = new URL(desktop.authorizationUrl);
      const loopback = await service.authorization.desktopHandoff(desktop.state);
      expect(loopback?.href).toBe("http://127.0.0.1:52133/meeting-calendar/callback");
      expect(launch.searchParams.get("redirect_uri")).toBe(loopback?.href);
      const providerUrl = await service.authorization.launchDesktop(desktop.state);
      expect(providerUrl).toBeTruthy();
      const desktopCode = new URL(providerUrl!).searchParams.get("code")!;
      await expect(
        runAsTenant(second, () =>
          service.authorization.complete(second, desktop.state, desktopCode, "other-session"),
        ),
      ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
      await runAsTenant(second, () =>
        service.authorization.complete(second, desktop.state, desktopCode, sessionId),
      );
      expect(await service.authorization.desktopHandoff(desktop.state)).toBeNull();

      const connected = await runAsTenant(second, () =>
        prisma.meetingCalendarConnection.findFirstOrThrow({ where: second }),
      );
      expect(jobs.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "meeting.calendar-sync",
          replaceKey: expect.stringContaining(`meeting-calendar:refresh:${connected.id}:`),
        }),
      );
      const events = (await listing(second)).events;
      const review = events[0]!;
      const lateReview = events.at(-1)!;
      emulator.denyNextSchedule(400);
      await runAsTenant(second, () => service.updateSelection(second, botId, review.id, "series"));
      expect(emulator.scheduled(review.id)).toBeUndefined();
      expect(emulator.scheduled(lateReview.id)).toBeTruthy();
      expect((await listing(second)).events.find(({ id }) => id === review.id)?.selection).toBe(
        "skipped",
      );

      const race = events.find(({ platform }) => platform === "zoom")!;
      const preparing = deferred();
      const prepared = deferred();
      buildJoin.mockImplementationOnce(async (input) => {
        preparing.resolve();
        await prepared.promise;
        return input;
      });
      const schedule = vi.spyOn(emulator.provider, "schedule");
      const preparingSchedule = runAsTenant(second, () =>
        service.updateSelection(second, botId, race.id, "once"),
      );
      try {
        await preparing.promise;
        await runAsTenant(second, () => service.updateSelection(second, botId, race.id, "skip"));
      } finally {
        prepared.resolve();
        await preparingSchedule;
      }
      expect(schedule).not.toHaveBeenCalled();
      schedule.mockRestore();

      const latePrivacy = deferred<void>();
      emulator.holdNextScheduleReply(latePrivacy.promise);
      const sharedSchedule = runAsTenant(second, () =>
        service.updateSelection(second, botId, race.id, "once", true),
      );
      try {
        await vi.waitFor(() => expect(emulator.scheduled(race.id)).toBeTruthy());
        await runAsTenant(second, () => service.updateSelection(second, botId, race.id, "once"));
        clock = new Date(race.startsAt + 1);
      } finally {
        latePrivacy.resolve();
        await sharedSchedule;
      }
      const privateBooking = await runAsTenant(second, () =>
        prisma.meetingCalendarBooking.findFirstOrThrow({ where: { eventId: race.id } }),
      );
      expect(privateBooking.shareTranscript).toBe(false);
      expect(
        await runAsTenant(second, () =>
          prisma.meetingSession.findUniqueOrThrow({
            where: { id: privateBooking.sessionId },
          }),
        ),
      ).toMatchObject({ shareTranscript: false });
      clock = now;
      await runAsTenant(second, () => service.updateSelection(second, botId, race.id, "skip"));

      const skippedDelivery = deferred<void>();
      emulator.holdNextScheduleReply(skippedDelivery.promise);
      const skippedScheduling = runAsTenant(second, () =>
        service.updateSelection(second, botId, race.id, "once"),
      );
      try {
        await vi.waitFor(() => expect(emulator.scheduled(race.id)).toBeTruthy());
        await runAsTenant(second, () => service.updateSelection(second, botId, race.id, "skip"));
      } finally {
        skippedDelivery.resolve();
        await skippedScheduling;
      }
      expect(emulator.scheduled(race.id)).toBeUndefined();
      expect((await listing(second)).events.find(({ id }) => id === race.id)).toMatchObject({
        selection: "skipped",
        scheduled: false,
      });

      const delivery = deferred<void>();
      emulator.holdNextScheduleReply(delivery.promise);
      const scheduling = runAsTenant(second, () =>
        service.updateSelection(second, botId, race.id, "once"),
      );
      let accepted: string | undefined;
      let leaving: string | undefined;
      try {
        await vi.waitFor(() => expect(emulator.scheduled(race.id)).toBeTruthy());
        accepted = emulator.scheduled(race.id);
        await Promise.all(
          Array.from({ length: 3 }, () => service.providerChanged(connected.externalCalendarId!)),
        );
        await vi.waitFor(() => {
          const catchups = vi
            .mocked(jobs.enqueue)
            .mock.calls.map(([job]) => job.replaceKey)
            .filter((key) => key?.startsWith("meeting-calendar:webhook-recheck:"));
          expect(catchups).toEqual(
            Array(3).fill(`meeting-calendar:webhook-recheck:${connected.id}`),
          );
        });
        const booking = await runAsTenant(second, () =>
          prisma.meetingCalendarBooking.findFirstOrThrow({
            where: { eventId: race.id },
          }),
        );
        leaving = booking.sessionId;
        await runAsTenant(second, () =>
          prisma.meetingSession.update({
            where: { id: booking.sessionId },
            data: { status: "leaving" },
          }),
        );
      } finally {
        delivery.resolve();
        await scheduling;
      }
      expect(emulator.scheduled(race.id)).toBeUndefined();
      const leavingSession = await runAsTenant(second, () =>
        prisma.meetingSession.findFirst({ where: { id: leaving } }),
      );
      expect(leavingSession?.externalId).toBe(accepted);
      expect((await listing(second)).events.find(({ id }) => id === race.id)?.selection).toBe(
        "skipped",
      );
      const pastBooking = await runAsTenant(second, () =>
        prisma.meetingCalendarBooking.findFirstOrThrow({ where: { eventId: lateReview.id } }),
      );
      const dayMs = 24 * 60 * 60_000;
      const movedReview = new Date(now.getTime() + 12 * dayMs);
      emulator.revision(review.id, {
        start_time: movedReview.toISOString(),
        end_time: new Date(movedReview.getTime() + 30 * 60_000).toISOString(),
      });
      clock = new Date(lateReview.startsAt - 1);
      const listEvents = emulator.provider.listEvents.bind(emulator.provider);
      const partial = vi
        .spyOn(emulator.provider, "listEvents")
        .mockImplementationOnce(async function* (...args) {
          const filter: Parameters<MeetingCalendarProvider["listEvents"]>[1] = args[1];
          filter.onIncomplete?.((id) => id === lateReview.id);
          for await (const event of listEvents(...args)) {
            if (event.id !== lateReview.id) yield event;
          }
        });
      await service.sync(connected.id);
      partial.mockRestore();
      expect(emulator.scheduled(lateReview.id)).toBeTruthy();
      const slowList = vi
        .spyOn(emulator.provider, "listEvents")
        .mockImplementationOnce(async function* (...args) {
          yield* listEvents(...args);
          clock = new Date(lateReview.startsAt + 1);
        });
      await service.sync(connected.id);
      slowList.mockRestore();
      const findBooking = () =>
        runAsTenant(second, () =>
          prisma.meetingCalendarBooking.findFirst({
            where: { eventId: lateReview.id },
          }),
        );
      expect(await findBooking()).not.toBeNull();
      expect(emulator.scheduled(lateReview.id)).toBeTruthy();
      await runAsTenant(second, () =>
        prisma.meetingSession.update({
          where: { id: pastBooking.sessionId },
          data: { status: "ended", closedAt: clock },
        }),
      );
      await service.sync(connected.id);
      expect(await findBooking()).toBeNull();
      clock = new Date(now.getTime() + 10 * dayMs);
      await service.sync(connected.id);
      await runAsTenant(second, async () => {
        const rules = await prisma.meetingCalendarRule.findMany({
          where: { connectionId: connected.id },
        });
        expect(rules.some(({ targetId }) => targetId === race.id)).toBe(false);
        expect(rules).toContainEqual(
          expect.objectContaining({ targetId: review.id, eventStartsAt: movedReview, botId: null }),
        );
        expect(rules.some(({ scope }) => scope === "series")).toBe(true);
      });
      expect(emulator.scheduled(review.id)).toBeUndefined();
      clock = now;

      emulator.failNextDisconnect(503);
      await expect(service.disconnectSpace(second.spaceId)).rejects.toThrow();
      expect(emulator.connectedCalendars()).toEqual([connected.externalCalendarId]);
      expect(
        await runAsTenant(second, () =>
          prisma.meetingCalendarConnection.findFirstOrThrow({ where: second }),
        ),
      ).toMatchObject({ disconnecting: true });
      await service.sync(connected.id);
      expect(emulator.connectedCalendars()).toEqual([]);

      const retry = await authorize();
      emulator.loseNextConnectionReply();
      await expect(retry.complete()).rejects.toMatchObject({ kind: "SERVICE_UNAVAILABLE" });
      expect((await listing(second)).connecting).toBe(true);
      const pending = await runAsTenant(second, () =>
        prisma.meetingCalendarConnection.findFirstOrThrow({ where: second }),
      );
      const [acceptedId] = emulator.connectedCalendars();
      expect(jobs.enqueueIn).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          name: "meeting.calendar-sync",
          payload: { connectionId: pending.id },
        }),
      );
      emulator.setCalendarStatus(acceptedId!, "connecting");
      await expect(service.sync(pending.id)).rejects.toMatchObject({ delayMs: 30_000 });
      emulator.setCalendarStatus(acceptedId!, "connected");
      await service.sync(pending.id);
      expect((await listing(second)).connected).toBe(true);
      emulator.failNextDisconnect(503);
      await runAsTenant(second, () => service.disconnect(second));
      expect(await listing(second)).toMatchObject({
        connected: false,
        connecting: false,
        disconnecting: true,
        events: [],
      });
      await expect(authorize()).rejects.toMatchObject({ kind: "CONFLICT" });
      await runAsTenant(second, () => service.disconnect(second));
      expect(emulator.connectedCalendars()).toEqual([]);
      expect((await listing(second)).disconnecting).toBe(false);

      const held = deferred<void>();
      const pendingDisconnect = await authorize();
      emulator.holdNextConnectionReply(held.promise);
      const completing = pendingDisconnect.complete();
      try {
        await vi.waitFor(() => expect(emulator.connectedCalendars()).toHaveLength(1));
        await runAsTenant(second, () => service.disconnect(second));
      } finally {
        held.resolve();
        await completing;
      }
      expect(emulator.connectedCalendars()).toEqual([]);
      expect((await listing(second)).connected).toBe(false);

      const stale = randomUUID();
      await runAsTenant(second, () =>
        prisma.meetingCalendarConnection.create({
          data: { ...second, id: stale, provider: emulator.provider.id, createdAt: clock },
        }),
      );
      clock = new Date(clock.getTime() + 11 * 60_000);
      await service.sync(stale);
      const restart = await authorize();
      emulator.loseNextConnectionReply();
      await expect(restart.complete()).rejects.toMatchObject({ kind: "SERVICE_UNAVAILABLE" });
      const [late] = emulator.connectedCalendars();
      // Simulate an acceptance after recovery pruned the local reservation.
      await runAsTenant(second, () =>
        prisma.meetingCalendarConnection.deleteMany({ where: second }),
      );
      const change = emulator.change(late!);
      expect(service.verifyChange(change.body, change.headers)).toMatchObject({
        kind: "events",
        calendarId: late,
      });
      await service.providerChanged(late!);
      expect(emulator.connectedCalendars()).toEqual([]);

      clock = now;
      const departing = await authorize();
      await departing.complete();
      const departureConnection = await runAsTenant(second, () =>
        prisma.meetingCalendarConnection.findFirstOrThrow({ where: second }),
      );
      const departureEvent = (await listing(second)).events[0]!;
      await runAsTenant(second, () =>
        service.updateSelection(second, botId, departureEvent.id, "once"),
      );
      expect(emulator.scheduled(departureEvent.id)).toBeTruthy();
      await runAsSystem("seed an owner for the departure fixture", () =>
        prisma.spaceMember.update({ where: { spaceId_userId: first }, data: { role: "owner" } }),
      );
      // Commit the departure without running its normal immediate provider cleanup.
      await runAsTenant(second, () =>
        leaveSpace({ prisma, jobs: { enqueueManyIn: async () => undefined } }, second),
      );
      await expect(
        runAsSystem("inspect the departed calendar", () =>
          prisma.meetingCalendarConnection.findUnique({ where: { id: departureConnection.id } }),
        ),
      ).resolves.toMatchObject({ disconnecting: true });
      const backup = await pool.query<{ task_identifier: string }>(
        "SELECT task_identifier FROM graphile_worker.jobs WHERE key = $1",
        [`meeting-calendar:disconnect:${departureConnection.id}`],
      );
      expect(backup.rows).toEqual([{ task_identifier: "meeting.calendar-sync" }]);
      await service.sync(departureConnection.id);
      expect(emulator.connectedCalendars()).toEqual([]);
      expect(emulator.scheduled(departureEvent.id)).toBeUndefined();
    } finally {
      await runAsSystem("clean calendar integration fixture", async () => {
        await prisma.meetingCalendarConnection.deleteMany({ where: { spaceId } });
        await prisma.organization.deleteMany({ where: { id: org } });
        await prisma.user.deleteMany({ where: { id: { in: [first.userId, second.userId] } } });
      });
      await pool.end();
    }
  });
});
