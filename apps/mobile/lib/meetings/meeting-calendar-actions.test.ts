import { i18n } from "@lingui/core";
import { expect, it } from "vitest";
import { meetingCalendarRowActions } from "./meeting-calendar-actions";

i18n.activate("en");

const booked = {
  id: "event-1",
  title: "Weekly sync",
  startsAt: Date.UTC(2026, 11, 15, 10),
  endsAt: Date.UTC(2026, 11, 15, 11),
  platform: "google_meet" as const,
  recurring: true,
  selection: "series" as const,
  scheduled: true,
  sessionId: "session-1",
  safety: {
    muted: true,
    cameraOff: false,
    awaitingTrustConfirmation: true,
    initiatedByRoutine: false,
    trustConfirmed: false,
  },
};

it("gives a booked meeting all five actions, more than an Android alert can show", () => {
  const actions = meetingCalendarRowActions(booked).map(({ action }) => action);
  expect(actions).toEqual([
    { kind: "control", sessionId: "session-1", control: "enableInteractivity" },
    { kind: "control", sessionId: "session-1", control: "turnOffCamera" },
    { kind: "control", sessionId: "session-1", control: "confirmTrust" },
    { kind: "skip", eventId: "event-1" },
    { kind: "removeSeries", eventId: "event-1" },
  ]);
});

it("offers no controls for a meeting another member booked", () => {
  const { sessionId: _, safety: __, ...shared } = booked;
  expect(meetingCalendarRowActions(shared).map(({ action }) => action.kind)).toEqual([
    "skip",
    "removeSeries",
  ]);
});
