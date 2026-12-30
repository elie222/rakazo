import { expect, it } from "vitest";
import { isInternalMeeting, matchCalendarRule, meetingBookingKey } from "./calendar-rules.js";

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

it("uses the calendar default only for meetings without a choice or skip", () => {
  const all = { scope: "calendar", targetId: "*", botId: "default" };
  const series = { scope: "series", targetId: "weekly", botId: "other" };
  const skip = { scope: "event", targetId: "today", botId: null };
  const rules = [all, series, skip];
  expect(matchCalendarRule(rules, { id: "today", seriesId: "weekly" })).toBe(skip);
  expect(matchCalendarRule(rules, { id: "next", seriesId: "weekly" })).toBe(series);
  expect(matchCalendarRule(rules, { id: "new", seriesId: null })).toBe(all);
});

it("limits a provider rejection to the rejected default bot", () => {
  const rejected = { scope: "rejected", targetId: "today", botId: "old" };
  const event = { id: "today", seriesId: null };
  const all = { scope: "calendar", targetId: "*", botId: "old" };
  expect(matchCalendarRule([all, rejected], event)?.botId).toBeNull();
  expect(matchCalendarRule([{ ...all, botId: "new" }, rejected], event)?.botId).toBe("new");
});

it("requires the organizer and every guest to be organization members", () => {
  const members = new Set(["owner@example.test", "team@example.test"]);
  expect(isInternalMeeting(["Owner@example.test", "team@example.test"], members)).toBe(true);
  for (const emails of [
    undefined,
    [],
    ["owner@example.test"],
    ["owner@example.test", ""],
    ["outside@example.test", "team@example.test"],
    ["owner@example.test", "team@example.test", "guest@example.test"],
  ]) {
    expect(isInternalMeeting(emails, members)).toBe(false);
  }
});
