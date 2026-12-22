import { isSkillWriteCall, MAX_SKILL_NUDGES_PER_RUN, skillNudgeDue } from "@rakazo/core";
import { SKILL_NUDGE_PROMPT } from "../../runs/assembly/skill-nudge.prompt.js";
import { SELF_ARCHIVED_NOTE } from "../../runs/tools/run-tools-fleet.prompt.js";

/** The reminder as the user turn steered into the model's next request. */
function skillNudgeMessage() {
  return { role: "user" as const, content: SKILL_NUDGE_PROMPT, timestamp: Date.now() };
}

/** Steers one due reminder into the model's next request, if the run has earned another. */
export function steerSkillNudge(
  agent: { steer(message: ReturnType<typeof skillNudgeMessage>): void },
  nudges: SkillNudgeTracker,
  skillToolsAvailable: boolean,
): boolean {
  if (!nudges.take(skillToolsAvailable)) return false;
  agent.steer(skillNudgeMessage());
  return true;
}

type SkillNudgeState = {
  toolCallsSinceSkill: number;
  nudgesSent: number;
  stageEnded?: true;
};

function resultDetails(result: unknown): Record<string, unknown> | undefined {
  const details = (result as { details?: unknown } | null | undefined)?.details;
  return details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
}

/** A call that paused or ended the turn before it produced a result to count. */
function unfinished(result: unknown): boolean {
  if ((result as { terminate?: unknown } | null | undefined)?.terminate === true) return true;
  const details = resultDetails(result);
  return (
    details?.skipped === true || details?.approval === "paused" || details?.secret === "paused"
  );
}

/**
 * A call after which this bot may run no more tools: archiving itself, or handing a group stage
 * to another bot. Archiving another bot, or a refused archive, leaves the run going.
 */
export function endsStage(toolName: string, args: unknown, result: unknown): boolean {
  const details = resultDetails(result);
  const inner = (args as { name?: unknown } | null | undefined)?.name;
  if (toolName === "use_tool" && typeof inner === "string") toolName = inner;
  if (toolName === "archive_bot") return details?.note === SELF_ARCHIVED_NOTE;
  if (toolName === "handoff_to_bot") return details?.handedOff === true;
  return false;
}

/** Whether the turn may still run the skill save a reminder asks for. */
export function toolCallsRemain(
  budget: { limit: number; count: number; exceeded: boolean },
  wrapUpAfter?: number,
) {
  if (wrapUpAfter && budget.count >= wrapUpAfter) return false;
  return !budget.exceeded && (budget.limit <= 0 || budget.count < budget.limit);
}

/**
 * Skill tools report a refusal as `{ error }` in their details rather than by throwing, and a
 * write waiting on approval or stopped by a pause has not happened yet, so a successful write is
 * not the same as a completed call.
 */
export function skillWriteSucceeded(result: unknown): boolean {
  if ((result as { terminate?: unknown } | null | undefined)?.terminate === true) return false;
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
  /** A reminder steered but not yet seen by a model request, so a handoff cannot lose it. */
  #pending = false;
  /** The bot archived itself or handed its stage on, so it cannot follow a reminder. */
  #stageEnded = false;
  readonly #calls = new Map<string, { name: string; args: unknown }>();

  constructor(state?: Partial<SkillNudgeState> | null) {
    this.#toolCallsSinceSkill = count(state?.toolCallsSinceSkill);
    this.#nudgesSent = count(state?.nudgesSent, MAX_SKILL_NUDGES_PER_RUN);
    this.#stageEnded = state?.stageEnded === true;
  }

  checkpoint(): SkillNudgeState {
    return {
      toolCallsSinceSkill: this.#toolCallsSinceSkill,
      nudgesSent: this.#nudgesSent,
      ...(this.#stageEnded ? { stageEnded: true as const } : {}),
    };
  }

  /** Records a call, counted only once it ends: a pause may stop it before it runs. */
  started(toolCallId: string, name: string, args: unknown): void {
    this.#calls.set(toolCallId, { name, args });
  }

  ended(toolCallId: string, isError: boolean, result: unknown): void {
    const call = this.#calls.get(toolCallId);
    this.#calls.delete(toolCallId);
    if (!call || unfinished(result)) return;
    this.#counted(call.name, call.args, result, isError);
  }

  /**
   * A call that finished outside the agent's own tool events: restored when a paused turn
   * resumes, or run inside a code_mode script.
   */
  completed(name: string, args: unknown, result: unknown, isError: boolean): void {
    if (unfinished(result)) return;
    this.#counted(name, args, result, isError);
  }

  #counted(name: string, args: unknown, result: unknown, isError: boolean): void {
    // Each tool a script runs counts on its own, so the script itself does not.
    if (name === "code_mode") return;
    this.#toolCallsSinceSkill += 1;
    if (isError) return;
    if (endsStage(name, args, result)) this.#stageEnded = true;
    this.#resets(name, args, result);
  }

  due(skillToolsAvailable: boolean): boolean {
    return skillNudgeDue({
      toolCallsSinceSkill: this.#toolCallsSinceSkill,
      nudgesSent: this.#nudgesSent,
      skillToolsAvailable,
    });
  }

  /**
   * Takes one due reminder so callers can deliver it once. It counts only after `consumed()`,
   * so a handoff before the next model request leaves the interval and cap untouched.
   */
  take(skillToolsAvailable: boolean): boolean {
    if (this.#pending || this.#stageEnded || !this.due(skillToolsAvailable)) return false;
    this.#pending = true;
    return true;
  }

  /** The reminder reached the next model request, or its tool result. */
  consumed(): void {
    if (!this.#pending) return;
    this.#pending = false;
    this.#toolCallsSinceSkill = 0;
    this.#nudgesSent += 1;
  }

  #resets(name: string, args: unknown, result: unknown): void {
    if (isSkillWriteCall(name, args) && skillWriteSucceeded(result)) {
      this.#toolCallsSinceSkill = 0;
    }
  }
}
