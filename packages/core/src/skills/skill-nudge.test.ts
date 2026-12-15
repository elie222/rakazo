import { describe, expect, it } from "vitest";
import {
  isSkillWriteCall,
  isSkillWriteTool,
  MAX_SKILL_NUDGES_PER_RUN,
  SKILL_NUDGE_INTERVAL_TOOL_CALLS,
  skillNudgeDue,
} from "./skill-nudge.js";

const due = (overrides: Partial<Parameters<typeof skillNudgeDue>[0]> = {}) =>
  skillNudgeDue({
    toolCallsSinceSkill: SKILL_NUDGE_INTERVAL_TOOL_CALLS,
    nudgesSent: 0,
    skillToolsAvailable: true,
    ...overrides,
  });

describe("skill nudge", () => {
  it("waits until the interval has passed", () => {
    expect(due({ toolCallsSinceSkill: SKILL_NUDGE_INTERVAL_TOOL_CALLS - 1 })).toBe(false);
    expect(due()).toBe(true);
  });

  it("stays quiet when the run has no skill tools", () => {
    expect(due({ skillToolsAvailable: false })).toBe(false);
  });

  it("caps reminders per run", () => {
    expect(due({ nudgesSent: MAX_SKILL_NUDGES_PER_RUN - 1 })).toBe(true);
    expect(due({ nudgesSent: MAX_SKILL_NUDGES_PER_RUN })).toBe(false);
  });

  it("treats creating or updating a skill as the reset the reminder asks for", () => {
    expect(isSkillWriteTool("skill_create")).toBe(true);
    expect(isSkillWriteTool("skill_update")).toBe(true);
    for (const toolName of ["skill_read", "skill_delete", "write_file", "shell"])
      expect(isSkillWriteTool(toolName)).toBe(false);
  });

  it("recognizes a skill write reached through use_tool", () => {
    expect(isSkillWriteCall("use_tool", { name: "skill_create" })).toBe(true);
    expect(isSkillWriteCall("use_tool", { name: "skill_update" })).toBe(true);
    expect(isSkillWriteCall("use_tool", { name: "read_file" })).toBe(false);
    expect(isSkillWriteCall("read_file", { name: "skill_create" })).toBe(false);
  });
});
