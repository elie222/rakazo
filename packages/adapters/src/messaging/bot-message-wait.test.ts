import { describe, expect, it } from "vitest";
import {
  clampBotMessageWaitSeconds,
  formatBotMessageWaitResult,
  MAX_BOT_MESSAGE_WAIT_SECONDS,
} from "./bot-message-wait.js";

describe("clampBotMessageWaitSeconds", () => {
  it("returns null when omitted and clamps valid integers to the cap", () => {
    expect(clampBotMessageWaitSeconds(undefined)).toBeNull();
    expect(clampBotMessageWaitSeconds(null)).toBeNull();
    expect(clampBotMessageWaitSeconds(30)).toBe(30);
    expect(clampBotMessageWaitSeconds(999)).toBe(MAX_BOT_MESSAGE_WAIT_SECONDS);
    expect(clampBotMessageWaitSeconds(60, 45)).toBe(45);
  });

  it("rejects zero, negative, or non-integer values", () => {
    expect(() => clampBotMessageWaitSeconds(0)).toThrow(/wait_s/);
    expect(() => clampBotMessageWaitSeconds(-5)).toThrow(/wait_s/);
    expect(() => clampBotMessageWaitSeconds(1.5)).toThrow(/wait_s/);
  });
});

describe("formatBotMessageWaitResult", () => {
  it("suppresses auto-return only when a final outcome is delivered inline", () => {
    expect(formatBotMessageWaitResult({ state: "completed", runId: "r1", reply: "42" })).toEqual({
      ok: true,
      runId: "r1",
      reply: "42",
      suppressAutoReturn: true,
    });
    expect(formatBotMessageWaitResult({ state: "waiting_input", runId: "r1" })).toEqual({
      ok: true,
      runId: "r1",
      waitingInput: true,
      suppressAutoReturn: false,
    });
    expect(formatBotMessageWaitResult({ state: "timeout", runId: "r1" })).toEqual({
      ok: true,
      runId: "r1",
      pending: true,
      suppressAutoReturn: false,
    });
    expect(formatBotMessageWaitResult({ state: "failed", runId: "r1", error: "boom" })).toEqual({
      ok: false,
      runId: "r1",
      status: "failed",
      error: "boom",
      suppressAutoReturn: true,
    });
    expect(formatBotMessageWaitResult({ state: "cancelled", runId: "r1" })).toEqual({
      ok: false,
      runId: "r1",
      status: "cancelled",
      suppressAutoReturn: true,
    });
  });
});
