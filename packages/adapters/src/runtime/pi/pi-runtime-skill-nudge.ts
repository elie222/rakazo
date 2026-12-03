import { isSkillWriteCall, MAX_SKILL_NUDGES_PER_RUN, skillNudgeDue } from "@rakazo/core";
import { SKILL_NUDGE_PROMPT } from "../../runs/assembly/skill-nudge.prompt.js";

/** The reminder as the user turn steered into the model's next request. */
export function skillNudgeMessage() {
  return { role: "user" as const, content: SKILL_NUDGE_PROMPT, timestamp: Date.now() };
}

export type SkillNudgeState = {
  toolCallsSinceSkill: number;
  nudgesSent: number;
};

function resultDetails(result: unknown): Record<string, unknown> | undefined {
  const details = (result as { details?: unknown } | null | undefined)?.details;
  return details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
}

/** A call a pause stopped before it ran. */
function skipped(result: unknown): boolean {
  return resultDetails(result)?.skipped === true;
}

/**
 * Skill tools report a refusal as `{ error }` in their details rather than by throwing, and a
 * write waiting on approval or stopped by a pause has not happened yet, so a successful write is
 * not the same as a completed call.
 */
export function skillWriteSucceeded(result: unknown): boolean {
  const details = resultDetails(result);
  if (!details) return true;
  if (details.skipped === true || details.approval === "paused") return false;
  const error = details.error;
  return !(typeof error === "string" && error.trim().length > 0);
}

/**
 * Counts tool work since the last successful skill write and decides when to remind the model.
 * The counts travel in the turn checkpoint so a paused run keeps its interval and cap.
 */
function count(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.floor(value), max)
    : 0;
}

export class SkillNudgeTracker {
  #toolCallsSinceSkill: number;
  #nudgesSent: number;
  readonly #calls = new Map<string, { name: string; args: unknown }>();

  constructor(state?: Partial<SkillNudgeState> | null) {
    this.#toolCallsSinceSkill = count(state?.toolCallsSinceSkill);
    this.#nudgesSent = count(state?.nudgesSent, MAX_SKILL_NUDGES_PER_RUN);
  }

  checkpoint(): SkillNudgeState {
    return {
      toolCallsSinceSkill: this.#toolCallsSinceSkill,
      nudgesSent: this.#nudgesSent,
    };
  }

  started(toolCallId: string, name: string, args: unknown): void {
    this.#calls.set(toolCallId, { name, args });
    this.#toolCallsSinceSkill += 1;
  }

  ended(toolCallId: string, isError: boolean, result: unknown): void {
    const call = this.#calls.get(toolCallId);
    this.#calls.delete(toolCallId);
    if (!call) return;
    if (skipped(result)) {
      this.#toolCallsSinceSkill = Math.max(0, this.#toolCallsSinceSkill - 1);
      return;
    }
    if (!isError) this.#resets(call.name, call.args, result);
  }

  /** A call completed while restoring a paused turn. `counted` excludes the pending call. */
  replayed(name: string, args: unknown, result: unknown, isError: boolean, counted: boolean): void {
    if (!counted) this.#toolCallsSinceSkill += 1;
    if (!isError) this.#resets(name, args, result);
  }

  due(skillToolsAvailable: boolean): boolean {
    return skillNudgeDue({
      toolCallsSinceSkill: this.#toolCallsSinceSkill,
      nudgesSent: this.#nudgesSent,
      skillToolsAvailable,
    });
  }

  /** Takes one due reminder, if any, so callers can steer it exactly once. */
  take(skillToolsAvailable: boolean): boolean {
    if (!this.due(skillToolsAvailable)) return false;
    this.#toolCallsSinceSkill = 0;
    this.#nudgesSent += 1;
    return true;
  }

  #resets(name: string, args: unknown, result: unknown): void {
    if (isSkillWriteCall(name, args) && skillWriteSucceeded(result)) {
      this.#toolCallsSinceSkill = 0;
    }
  }
}
