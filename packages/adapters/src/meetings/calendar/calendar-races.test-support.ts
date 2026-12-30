import type { MeetingCalendarProvider } from "@rakazo/adapter-kit";
import { MeetingCalendarScheduleRejected } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem, runAsTenant, withLease } from "@rakazo/db";
import { expect, vi } from "vitest";
import type { RecallCalendarEmulator } from "../../providers/meeting/recall/calendar-emulator.js";
import { reconcileStartedBooking } from "./calendar-bookings.js";
import type { MeetingCalendarService } from "./calendar-service.js";

export async function verifyAutoJoinRaces(
  prisma: PrismaClient,
  service: MeetingCalendarService,
  emulator: RecallCalendarEmulator,
  owner: { spaceId: string; userId: string },
  botId: string,
  connectionId: string,
) {
  const upcoming = async () =>
    (await runAsTenant(owner, () => service.upcoming(owner, botId))).events;
  let picked = "";
  const schedule = vi.spyOn(emulator.provider, "schedule").mockImplementationOnce(async (id) => {
    picked = id;
    await runAsTenant(owner, () => service.updateSelection(owner, botId, id, "once"));
    throw new MeetingCalendarScheduleRejected("Rejected");
  });
  await runAsTenant(owner, () => service.setAutoJoin(owner, botId, true));
  schedule.mockRestore();
  await service.sync(connectionId);
  expect(emulator.scheduled(picked)).toBeTruthy();
  const events = await upcoming();
  expect(events.find((event) => event.id === picked)?.automatic).toBeFalsy();
  const another = events.find((event) => event.automatic && event.scheduled && !event.recurring)!;
  const booking = await runAsTenant(owner, () =>
    prisma.meetingCalendarBooking.findUniqueOrThrow({
      where: { connectionId_eventId: { connectionId, eventId: another.id } },
    }),
  );
  expect(booking.seriesId).toBeNull();
  const event = await emulator.provider.getEvent(another.id, new AbortController().signal);
  const check = () =>
    runAsSystem("check the pending provider admission", () =>
      withLease(prisma, `meeting-calendar:${connectionId}`, { ttlMs: 30_000 }, (lease) =>
        reconcileStartedBooking(
          prisma,
          emulator.provider,
          { ...owner, id: connectionId },
          event!.calendarId,
          booking,
          new Set(),
          lease,
        ),
      ),
    );
  expect(await check()).toBe(false);
  emulator.revision(another.id, { meeting_url: "https://meet.google.com/xyz-abcd-efg" });
  expect(await check()).toBe(true);
  emulator.revision(another.id, { meeting_url: event!.meetingUrl! });
  const sessionId = await runAsSystem(
    "simulate a withdrawn booking with a bot still leaving",
    async () => {
      const booking = await prisma.meetingCalendarBooking.delete({
        where: { connectionId_eventId: { connectionId, eventId: another.id } },
      });
      await prisma.meetingSession.update({
        where: { id: booking.sessionId },
        data: { status: "leaving" },
      });
      return booking.sessionId;
    },
  );
  await emulator.provider.unschedule(another.id, new AbortController().signal);
  await expect(service.sync(connectionId)).rejects.toMatchObject({ delayMs: 30000 });
  expect((await upcoming()).find((event) => event.id === another.id)).toMatchObject({
    automatic: true,
    scheduled: false,
  });
  await runAsSystem("finish leaving the withdrawn call", () =>
    prisma.meetingSession.update({
      where: { id: sessionId },
      data: { status: "ended", closedAt: new Date(another.startsAt - 1), activeKey: null },
    }),
  );
  await service.sync(connectionId);
  const accepted = emulator.scheduled(another.id);
  expect(accepted).toBeTruthy();
  await runAsSystem("report a provider join failure after scheduling", () =>
    prisma.meetingSession.updateMany({
      where: { spaceId: owner.spaceId, externalId: accepted },
      data: { status: "failed", activeKey: null, closedAt: new Date(another.startsAt - 1) },
    }),
  );
  await service.sync(connectionId);
  expect(
    await runAsTenant(owner, () =>
      prisma.meetingCalendarRule.findFirstOrThrow({
        where: { connectionId, targetId: another.id },
      }),
    ),
  ).toMatchObject({ scope: "rejected", botId });
}

export async function verifySeriesPrivacy(
  prisma: PrismaClient,
  service: MeetingCalendarService,
  owner: { spaceId: string; userId: string },
  botId: string,
  connectionId: string,
  {
    externalId,
    startsAt,
    laterId,
    now,
    setClock,
  }: {
    externalId: string | undefined;
    startsAt: number;
    laterId: string;
    now: Date;
    setClock: (date: Date) => void;
  },
) {
  expect(externalId).toBeTruthy();
  const { id } = await runAsTenant(owner, () =>
    prisma.meetingSession.findFirstOrThrow({ where: { externalId, status: "scheduled" } }),
  );
  const earlierSession = () =>
    runAsTenant(owner, () => prisma.meetingSession.findUniqueOrThrow({ where: { id } }));
  const changeStatus = (status: string, closedAt: Date | null) =>
    runAsTenant(owner, () =>
      prisma.meetingSession.update({ where: { id }, data: { status, closedAt } }),
    );
  for (const processing of [false, true]) {
    expect((await earlierSession()).shareTranscript).toBe(true);
    if (processing) {
      const clock = new Date(startsAt + 1);
      setClock(clock);
      await changeStatus("processing", clock);
      await service.sync(connectionId);
    }
    await runAsSystem("delay reconciliation during a private series selection", () =>
      withLease(prisma, `meeting-calendar:${connectionId}`, { ttlMs: 30_000 }, () =>
        runAsTenant(owner, () => service.updateSelection(owner, botId, laterId, "series")),
      ),
    );
    expect((await earlierSession()).shareTranscript).toBe(false);
    setClock(now);
    if (processing) await changeStatus("scheduled", null);
    await runAsTenant(owner, () => service.updateSelection(owner, botId, laterId, "series", true));
  }
}

export async function verifyPrivateAttachment(
  prisma: PrismaClient,
  service: MeetingCalendarService,
  first: { spaceId: string; userId: string },
  owner: { spaceId: string; userId: string },
  botId: string,
  connectionId: string,
  firstEventId: string,
  eventId: string,
  emulator: RecallCalendarEmulator,
) {
  await runAsTenant(first, () =>
    service.updateSelection(first, botId, firstEventId, "series", true),
  );
  const externalId = emulator.scheduled(firstEventId);
  expect(externalId).toBeTruthy();
  const session = () =>
    runAsSystem("inspect another calendar's reservation", () =>
      prisma.meetingSession.findFirstOrThrow({
        where: { spaceId: owner.spaceId, botId, externalId, status: "scheduled" },
      }),
    );
  expect((await session()).shareTranscript).toBe(true);
  const partial = vi.spyOn(emulator.provider, "listEvents").mockImplementationOnce(async function* (
    _,
    filter: Parameters<MeetingCalendarProvider["listEvents"]>[1],
  ) {
    filter.onIncomplete?.((id) => id === eventId);
    yield* [];
  });
  await expect(
    runAsTenant(owner, () => service.updateSelection(owner, botId, eventId, "series")),
  ).rejects.toMatchObject({ kind: "CONFLICT" });
  partial.mockRestore();
  await runAsSystem("hold the private calendar before its first sync", () =>
    withLease(prisma, `meeting-calendar:${connectionId}`, { ttlMs: 30_000 }, () =>
      runAsTenant(owner, () => service.updateSelection(owner, botId, eventId, "once")),
    ),
  );
  expect((await session()).shareTranscript).toBe(false);
  await service.sync(connectionId);
  await runAsTenant(first, () => service.updateSelection(first, botId, firstEventId, "series"));
}

export async function verifyWithdrawnBookings(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  externalId: string | undefined,
  emulator: RecallCalendarEmulator,
  connectionId: string,
  eventId: string,
) {
  expect(externalId).toBeTruthy();
  const event = await emulator.provider.getEvent(eventId, new AbortController().signal);
  expect(event).toBeTruthy();
  await runAsTenant(owner, async () => {
    const admitted = await prisma.meetingSession.findFirstOrThrow({
      where: { ...owner, externalId, closedAt: null },
    });
    expect(admitted.shareTranscript).toBe(false);
    await prisma.meetingSession.update({ where: { id: admitted.id }, data: { status: "joined" } });
    const booking = await prisma.meetingCalendarBooking.findUniqueOrThrow({
      where: { connectionId_eventId: { connectionId, eventId } },
    });
    const processing = await prisma.meetingSession.update({
      where: { id: booking.sessionId },
      data: { status: "processing", closedAt: event!.endsAt, activeKey: null },
    });
    expect(processing.shareTranscript).toBe(false);
    expect(
      await withLease(prisma, `meeting-calendar:${connectionId}`, { ttlMs: 30_000 }, (lease) =>
        reconcileStartedBooking(
          prisma,
          emulator.provider,
          { ...owner, id: connectionId },
          event!.calendarId,
          booking,
          new Set(),
          lease,
        ),
      ),
    ).toBe(true);
  });
}
