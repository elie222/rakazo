import { describe, expect, it } from "vitest";
import { SELF_ARCHIVED_NOTE } from "../../runs/tools/run-tools-fleet.prompt.js";
import {
  endsStage,
  SkillNudgeTracker,
  skillWriteSucceeded,
  toolCallsRemain,
} from "./pi-runtime-skill-nudge.js";

describe("skill nudge tracker", () => {
  it("counts a call completed while restoring a paused turn", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 0 });

    tracker.completed("read_file", {}, {}, false);

    expect(tracker.checkpoint().toolCallsSinceSkill).toBe(10);
    expect(tracker.due(true)).toBe(true);
  });

  it("counts the tools a script ran instead of the script itself", () => {
    const tracker = new SkillNudgeTracker({ toolCallsSinceSkill: 5, nudgesSent: 1 });

    tracker.completed("read_file", {}, {}, false);
    tracker.completed("read_file", {}, {}, false);
    tracker.started("script", "code_mode", { code: "" });
    tracker.ended("script", false, {});
    expect(tracker.checkpoint().toolCallsSinceSkill).toBe(7);

    tracker.completed("skill_update", { name: "Saved" }, { details: { ok: true } }, false);
    tracker.started("script", "code_mode", { code: "" });
    tracker.ended("script", false, {});
    expect(tracker.checkpoint()).toEqual({ toolCallsSinceSkill: 0, nudgesSent: 1 });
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

    tracker.completed("read_file", {}, { details: { skipped: true } }, false);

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

    tracker.completed(
      "skill_update",
      { name: "Saved" },
      { details: { approval: "paused" } },
      false,
    );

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

describe("when a reminder can still be followed", () => {
  it("ends the stage only when the bot archived itself or handed its group stage on", () => {
    expect(endsStage("archive_bot", {}, { details: { note: SELF_ARCHIVED_NOTE } })).toBe(true);
    expect(endsStage("archive_bot", {}, { details: { ok: true, botId: "child" } })).toBe(false);
    expect(endsStage("handoff_to_bot", {}, { details: { ok: true, handedOff: true } })).toBe(true);
    expect(endsStage("handoff_to_bot", {}, { details: { ok: true } })).toBe(false);
  });

  it("stops reminding after a wrapped handoff or a self-archive restored on resume", () => {
    const wrapped = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 0 });
    wrapped.started("call-1", "use_tool", { name: "handoff_to_bot" });
    wrapped.ended("call-1", false, { details: { ok: true, handedOff: true } });
    expect(wrapped.take(true)).toBe(false);

    const resumed = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 0 });
    resumed.completed("archive_bot", {}, { details: { note: SELF_ARCHIVED_NOTE } }, false);
    expect(resumed.take(true)).toBe(false);
  });

  it("keeps an ended stage across a checkpoint", () => {
    const before = new SkillNudgeTracker({ toolCallsSinceSkill: 9, nudgesSent: 0 });
    before.completed("handoff_to_bot", {}, { details: { ok: true, handedOff: true } }, false);
    const after = new SkillNudgeTracker(before.checkpoint());
    expect(after.take(true)).toBe(false);
  });

  it("leaves no call for a skill save after the turn's last permitted call", () => {
    expect(toolCallsRemain({ limit: 10, count: 10, exceeded: false })).toBe(false);
    expect(toolCallsRemain({ limit: 10, count: 9, exceeded: false })).toBe(true);
    // A helper told to wrap up runs no more tools, whatever the general budget allows.
    expect(toolCallsRemain({ limit: 0, count: 60, exceeded: false }, 60)).toBe(false);
    expect(toolCallsRemain({ limit: 0, count: 50, exceeded: false })).toBe(true);
  });
});
