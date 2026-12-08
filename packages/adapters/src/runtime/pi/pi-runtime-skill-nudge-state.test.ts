import { describe, expect, it } from "vitest";
import { SkillNudgeTracker, skillWriteSucceeded } from "./pi-runtime-skill-nudge.js";

describe("skill nudge tracker", () => {
  it("counts a call completed while restoring a paused turn", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 0 });

    tracker.replayed("read_file", {}, {}, false);

    expect(tracker.checkpoint().toolCallsSinceSkill).toBe(10);
    expect(tracker.due(true)).toBe(true);
  });

  it("resets on a successful write reached through use_tool", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 1 });

    tracker.started("call", "use_tool", { name: "skill_update" });
    tracker.ended("call", false, { details: { ok: true } });

    expect(tracker.checkpoint()).toEqual({ toolCallsSinceSkill: 0, nudgesSent: 1 });
  });

  it("ignores malformed stored counters instead of losing every later reminder", () => {
    const state = {
      toolCallsSinceSkill: Number.NaN,
      nudgesSent: undefined,
    } as unknown as { toolCallsSinceSkill: number; nudgesSent: number };

    expect(new SkillNudgeTracker(state).checkpoint()).toEqual({
      toolCallsSinceSkill: 0,
      nudgesSent: 0,
    });
  });

  it("counts a taken reminder only once a model request has seen it", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 10, nudgesSent: 0 });

    expect(tracker.take(true)).toBe(true);
    expect(tracker.take(true)).toBe(false);
    // A handoff before the request keeps the interval, so the resumed run reminds again.
    expect(tracker.checkpoint()).toEqual({ toolCallsSinceSkill: 10, nudgesSent: 0 });
    expect(tracker.due(true)).toBe(true);

    tracker.consumed();
    expect(tracker.checkpoint()).toEqual({ toolCallsSinceSkill: 0, nudgesSent: 1 });
    expect(tracker.take(true)).toBe(false);
  });

  it("does not count a skipped call replayed after a pause", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 0 });

    tracker.replayed("read_file", {}, { details: { skipped: true } }, false);

    expect(tracker.checkpoint().toolCallsSinceSkill).toBe(9);
  });

  it("keeps counting when the write reports an error", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 8, nudgesSent: 0 });

    tracker.started("call", "skill_create", { name: "Saved" });
    tracker.ended("call", false, { details: { error: "Name already exists." } });

    expect(tracker.checkpoint().toolCallsSinceSkill).toBe(9);
  });

  it("does not count a call a pause skipped before it ran", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 0 });

    tracker.started("call", "read_file", {});
    tracker.ended("call", false, { details: { skipped: true }, terminate: true });

    expect(tracker.checkpoint().toolCallsSinceSkill).toBe(9);
    expect(tracker.due(true)).toBe(false);
  });

  it("does not count a call that paused before it produced a result", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 8, nudgesSent: 0 });

    tracker.started("skipped", "skill_update", { name: "Saved" });
    tracker.ended("skipped", false, { details: { skipped: true }, terminate: true });
    tracker.started("paused", "skill_update", { name: "Saved" });
    tracker.ended("paused", false, { details: { approval: "paused" } });
    tracker.started("question", "ask_user", {});
    tracker.ended("question", false, { terminate: true });
    tracker.started("secret", "request_secret", {});
    tracker.ended("secret", false, { details: { secret: "paused" } });

    expect(tracker.checkpoint().toolCallsSinceSkill).toBe(8);
  });

  it("does not count a paused call replayed after a pause", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 0 });

    tracker.replayed("skill_update", { name: "Saved" }, { details: { approval: "paused" } }, false);

    expect(tracker.checkpoint().toolCallsSinceSkill).toBe(9);
  });
});

describe("skill write result", () => {
  it("treats an error in the tool details as a failed write", () => {
    expect(skillWriteSucceeded({ details: { ok: true } })).toBe(true);
    expect(skillWriteSucceeded({ details: { error: "Name already exists." } })).toBe(false);
    expect(skillWriteSucceeded({ details: { error: "  " } })).toBe(true);
    expect(skillWriteSucceeded({ details: { ok: true }, terminate: true })).toBe(false);
    expect(skillWriteSucceeded(undefined)).toBe(true);
  });
});
