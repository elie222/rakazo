import { redactSecrets, textEditsGiven, writesRoutinePrompt } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { reviewOwnerMessages } from "../../approvals/review-owner-messages.js";
import { outsideOnlyTargets, taskPromptIsOutside } from "../../approvals/review-target-sources.js";
import { findRoutinesTarget } from "../../routines/routine-target.js";
import { editText } from "../../tools/text-edits.js";
import type { RunContext } from "../assembly/run-context.js";

/**
 * What Auto Review is told beyond the call: the owner's earlier messages, and the call's targets
 * that only outside content this run read named. A new site and a memory save are judged by their
 * own rules and send nothing to a party, so they get no targets.
 */
export async function reviewOwnerContext(
  ctx: RunContext,
  reviewArgs: Record<string, unknown>,
  withTargets: boolean,
) {
  // Extra context only: a failed lookup drops it and never fails the review.
  const earlier =
    (await bestEffort("auto_review.owner_messages", ctx.trust.loadEarlierOwnerMessages())) ?? [];
  const ownerMessages = reviewOwnerMessages(
    earlier.map((text) => redactSecrets(text, ctx.secrets)),
  );
  const targets = withTargets
    ? outsideOnlyTargets(reviewArgs, {
        ownerWords: [
          await ctx.trust.loadOwnerWords(),
          ...earlier,
          // Only a task that cannot hold outside text counts as the owner's words.
          ...(taskPromptIsOutside(
            ctx.run,
            ctx.source.ownerStartedRun && !ctx.source.senderUnverified,
            ctx.task.prompt,
          )
            ? []
            : [ctx.task.prompt]),
        ],
        outsideText: ctx.state.outsideText,
      })
    : [];
  return {
    ...(ownerMessages.length ? { ownerMessages } : {}),
    ...(targets.length ? { outsideOnlyTargets: targets } : {}),
  };
}

/** Use the pinned prompt for partial edits so the reviewer sees what the save can apply. */
export async function routinePromptsForReview(
  ctx: RunContext,
  toolName: string,
  args: Record<string, unknown>,
  pinnedPrompt?: string,
): Promise<{ current?: string; edited?: string }> {
  if (toolName !== "schedule_update" || !writesRoutinePrompt(args)) return {};
  if (textEditsGiven(args.promptEdits)) {
    if (pinnedPrompt === undefined) return {};
    const edited = editText(pinnedPrompt, args.promptEdits, "promptEdits", "the prompt");
    return {
      current: redactSecrets(pinnedPrompt, ctx.secrets),
      ...(edited.ok ? { edited: redactSecrets(edited.text, ctx.secrets) } : {}),
    };
  }
  const routineId = typeof args.routineId === "string" ? args.routineId.trim() : "";
  if (!routineId) return {};
  const routine = await bestEffort(
    "auto_review.routine_prompt",
    findRoutinesTarget(
      { prisma: ctx.deps.prisma, fleetRun: ctx.fleetRun, botId: ctx.bot.id, thread: ctx.thread },
      toolName,
      args,
    ).then((target) =>
      "error" in target
        ? null
        : ctx.deps.prisma.routine.findFirst({
            where: {
              id: routineId,
              spaceId: ctx.run.spaceId,
              botId: target.botId,
              ...(target.groupThreadId ? { threadId: target.groupThreadId } : {}),
            },
            select: { prompt: true },
          }),
    ),
  );
  return routine ? { current: redactSecrets(routine.prompt, ctx.secrets) } : {};
}
