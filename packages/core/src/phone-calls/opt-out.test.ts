import { describe, expect, it } from "vitest";
import { detectCallOptOut } from "./opt-out.js";

describe("detectCallOptOut", () => {
  it.each([
    "Stop calling me!",
    "Please stop calling this number.",
    "Don’t call me again.",
    "Do not call here.",
    "Do not call me!",
    "Never call us again",
    "Take me off your list right now",
    "Take my number off the calling list",
    "Put me on your do-not-call list",
    "Add this number to your DNC list",
    "Remove my phone number from your system",
    "Please opt me out",
    "No more calls, thank you",
    "Do not call me back",
    "Who is this? Stop calling me.",
    "No, don't ever call us again, thank you.",
    "Unsubscribe me from these calls",
  ])("detects opt-out phrase: %s", (line) => {
    expect(detectCallOptOut(line)).toMatchObject({ matched: true });
  });

  it.each([
    "",
    "   ",
    "Hello, Corner Bistro, how can I help you?",
    "Can you call me back tomorrow at 3pm?",
    "Don't call me before 9am, please.",
    "Do not call me at work, use my personal number.",
    "Don't call me on weekends.",
    "Please hold while I transfer your call.",
    "Stop by our store anytime before 6.",
    "We do not have availability tonight.",
    "I'm not on a do-not-call list.",
    "Are you calling from the do not call registry?",
    "Don't call me again until tomorrow.",
    "Stop calling me so late.",
    "Never call me before noon.",
    "Don't call me, call my wife instead.",
    "I didn't say stop calling me.",
    "Can you remove my number from the reservation?",
  ])("ignores non-opt-out speech: %s", (line) => {
    expect(detectCallOptOut(line)).toEqual({ matched: false });
  });
});
