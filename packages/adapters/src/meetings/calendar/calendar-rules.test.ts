import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { loadBookingSafety, matchCalendarRule, meetingBookingKey } from "./calendar-rules.js";

it("uses an explicit skip or event selection before the recurring preference", () => {
  const rule = { targetId: "series-a", scope: "series", botId: "bot-a" };
  expect(matchCalendarRule([rule], { id: "event-a", seriesId: "series-a" })).toEqual(rule);

  const skip = { targetId: "event-b", scope: "event", botId: null };
  expect(matchCalendarRule([rule, skip], { id: "event-b", seriesId: "series-a" })).toEqual(skip);
  expect(matchCalendarRule([rule, skip], { id: "event-c", seriesId: "series-a" })).toEqual(rule);
});

it("deduplicates copies of an occurrence while isolating spaces, bots, and repeats", () => {
  const time = new Date("2026-11-18T10:00:00Z");
  const key = meetingBookingKey("space-a", "bot-a", "conference-a", time);
  expect(meetingBookingKey("space-a", "bot-a", "conference-a", new Date(time))).toBe(key);
  expect(meetingBookingKey("space-b", "bot-a", "conference-a", time)).not.toBe(key);
  expect(meetingBookingKey("space-a", "bot-b", "conference-a", time)).not.toBe(key);
  expect(
    meetingBookingKey("space-a", "bot-a", "conference-a", new Date("2026-11-25T10:00:00Z")),
  ).not.toBe(key);
});

it("offers meeting controls only on reservations the member owns", async () => {
  const findMany = vi.fn(async () => [{ id: "session-own", safety: { muted: true } }]);
  const prisma = { meetingSession: { findMany } } as unknown as PrismaClient;
  const owner = { spaceId: "space-a", userId: "user-a" };
  const safety = await loadBookingSafety(prisma, owner, [
    { eventId: "event-own", sessionId: "session-own" },
    // Another member booked this meeting first, so the reservation is theirs.
    { eventId: "event-shared", sessionId: "session-shared" },
  ]);
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: { in: ["session-own", "session-shared"] }, ...owner },
    }),
  );
  expect([...safety.keys()]).toEqual(["event-own", "event-shared"]);
  expect(safety.get("event-shared")).toEqual({});
  expect(safety.get("event-own")).toMatchObject({
    sessionId: "session-own",
    safety: { muted: true, cameraOff: false },
  });
});
