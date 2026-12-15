import { MeetingCalendarScheduleRejected } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem, runAsTenant, withLease } from "@rakazo/db";
import { expect, vi } from "vitest";
import type { RecallCalendarEmulator } from "../../providers/meeting/recall/calendar-emulator.js";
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
  const another = events.find((event) => event.automatic && event.scheduled)!;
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
  expect(emulator.scheduled(another.id)).toBeTruthy();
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
