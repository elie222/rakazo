import { AGENT_IMPORT_ASK_ACTION_ID, FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import { displayName, redactSecrets, TAKEOVER_COMPUTER_PENDING_STATE } from "@rakazo/core";
import { otherPhoneChoices, savePhoneChoice, storedMessageBlocks } from "@rakazo/db";
import { MAX_APPROVAL_DETAIL_LENGTH, truncate } from "../../approvals/approval-ask.js";
import { scheduleComputerSleep } from "../../computers/computer-idle.js";
import { holdComputerExecutionLeaseForTakeover } from "../../computers/computer-lifecycle.js";
import { phoneOptions, phoneRequestKey } from "../../devices/tools/phone-choice.js";
import { reportBotMessageWait } from "../../messaging/bot-messages.js";
import { scheduleRunSecretsExpiry } from "../../secrets/run-secrets-expiry.js";
import type { RunContext } from "../assembly/run-context.js";
import { persistTurnCheckpoint } from "../assembly/run-context.js";
import { publishMessage } from "../assembly/run-messages.js";
import { enqueueSteeringContinuation, renewRunLease } from "../lifecycle/run-lifecycle.js";
import { notifyRun } from "../lifecycle/run-notifications.js";
import {
  canPublishDurableNarration,
  publishInterimMessage,
  publishMidTurnNarration,
  publishNarrationBeforeAsk,
} from "../lifecycle/run-progress.js";
import { clampUserProgressMessage } from "../lifecycle/user-progress.js";
import { wakeRun } from "../wakeups/wake-run.js";
import type { RuntimeEvent } from "./run-turn.js";

/** The resume prompt can use ordinary private labels, but a one-time fix expires with the turn. */
export function resumeActions(
  actions: RuntimeEvent<"ask">["actions"],
  coordinates?: string[],
  ctx?: RunContext,
  selectPhone = false,
  request?: string,
  compareWith?: string[],
) {
  const option = selectPhone && ctx && actions && phoneOptions(ctx, actions, request, compareWith);
  return actions?.map(({ id, label }) => {
    const text = coordinates?.length ? redactSecrets(label, coordinates) : label;
    const phone =
      option && ctx && text === label && redactSecrets(label, ctx.secrets) === label
        ? option(label)
        : undefined;
    return { id, label: text, ...(phone ? { phone } : {}) };
  });
}

export async function pauseForAnswer(ctx: RunContext, event: RuntimeEvent<"ask">) {
  const { deps, run, runId, bot, thread, workerId, fence } = ctx;
  if (!(await renewRunLease(deps, runId, workerId, fence))) return;
  await publishNarrationBeforeAsk(ctx);
  const safeText = redactSecrets(event.text, ctx.secrets);
  // The bot's own words under its question, capped like an approval card's detail.
  const safeDetail = event.detail
    ? truncate(redactSecrets(event.detail, ctx.secrets), MAX_APPROVAL_DETAIL_LENGTH)
    : event.detail;
  const safeActions = event.actions?.map((action) => ({
    id: action.id,
    label: redactSecrets(action.label, ctx.secrets),
  }));
  await ctx.computer.checkpoint.flush();
  await persistTurnCheckpoint(ctx, event.executionId);
  await ctx.settleRunningHelpers();
  const scheduleExpiry = scheduleRunSecretsExpiry(deps.jobs, runId);
  const request = event.phoneRequest && phoneRequestKey(runId, event.phoneRequest);
  const paused = await deps.events.pauseRunForInput({
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId,
    attemptId: ctx.attempt.id,
    leaseOwner: workerId,
    leaseFence: fence,
    onPaused: async (tx) => {
      // Hide the last answer on the next card. Keep confirmed requests until
      // an actual selection replaces one, including when the reply is free text.
      const choice = ctx.state.phoneChoice;
      if (choice) {
        const [other, ...previous] = otherPhoneChoices(choice);
        const keep = event.selectPhone && !request ? other && { ...other, previous } : choice;
        await savePhoneChoice(
          tx,
          { runId, spaceId: run.spaceId },
          keep && { ...keep, choiceId: null },
        );
      }
      await scheduleExpiry(tx);
    },
    blocks: [
      {
        kind: "ask",
        text: safeText,
        detail: safeDetail,
        // A runtime ask's detail is prose the bot wrote, never tool arguments.
        ...(safeDetail ? { detailFormat: "text" as const } : {}),
        ...(safeDetail && event.detailMarkdown ? { detailMarkdown: true as const } : {}),
        status: "pending",
        actions: (await isFirstBotOpening(ctx))
          ? [...(safeActions ?? []), IMPORT_ACTION]
          : safeActions,
      },
    ],
    offeredActions: resumeActions(
      event.actions,
      ctx.state.locationSecrets,
      ctx,
      event.selectPhone,
      request,
      event.phoneRequest?.compare_with,
    ),
  });
  if (!paused) return;
  await enqueueSteeringContinuation(deps, paused.continuationRunId);
  await reportBotMessageWait(deps, run, bot, safeText, ctx.attempt.id);
  await notifyRun(deps, run, {
    kind: "help",
    title: `${displayName(bot.name, "Bot")} needs an answer`,
    body: safeText,
    botId: bot.id,
    threadId: thread.id,
  });
}

const IMPORT_ACTION = { id: AGENT_IMPORT_ASK_ACTION_ID, label: "Move from another assistant" };

/** The first question the bot a new account starts with asks, as it introduces itself. */
async function isFirstBotOpening({ deps, run, bot }: RunContext): Promise<boolean> {
  if (run.trigger !== "created" || bot.spawnKey !== FIRST_BOT_SPAWN_KEY) return false;
  // A new bot's chat holds only its introduction so far, so the whole thread is a short read.
  const messages = await deps.prisma.message.findMany({
    where: { threadId: run.threadId },
    select: { id: true, role: true, blocks: true },
  });
  return !messages.some(
    (message) =>
      message.role === "user" || storedMessageBlocks(message).some((block) => block.kind === "ask"),
  );
}

export async function pauseForTakeover(ctx: RunContext, event: RuntimeEvent<"takeover">) {
  const { deps, run, runId, bot, thread, workerId, fence } = ctx;
  const { reply } = ctx.state;
  if (!(await renewRunLease(deps, runId, workerId, fence))) return;
  // The user takes over the computer's screen, so it must be up before the run waits.
  await ctx.computer.get("takeover");
  const safeReason = redactSecrets(event.reason, ctx.secrets);
  // Publish pending narration as tagged mid-turn progress so reconciliation
  // does not treat pre-takeover text as the delegated final result.
  await publishMidTurnNarration(ctx);
  if (reply.assembled.trim()) {
    const narration = clampUserProgressMessage(redactSecrets(reply.assembled, ctx.secrets));
    if (narration && canPublishDurableNarration(ctx)) {
      await publishInterimMessage(ctx, narration);
    } else if (narration) {
      reply.discardedMidTurnNarration = true;
      reply.lastDiscardedMidTurnNarration = narration;
    }
    reply.assembled = "";
    reply.hasStreamedText = false;
    reply.pendingProgress = "";
  }
  // Give the user a full idle period to answer before the computer may suspend.
  scheduleComputerSleep(deps.jobs, ctx.computer.stored.id);
  // The workspace is not saved here: a save closes the browsers and can make the computer refuse
  // control, and the user is about to need both. The resumed run saves it.
  await ctx.settleRunningHelpers();
  // A heartbeat renewal landing after the hold would shorten it to an ordinary lease.
  await ctx.pauseComputerLeaseRenewal();
  if (!(await holdComputerExecutionLeaseForTakeover(deps.prisma, ctx.computer.lease))) {
    throw new Error("Computer lease expired before takeover");
  }
  // The card lets the user take over at once, so the hold comes first; an answer before the pause finds it.
  await publishMessage(
    deps,
    run,
    "bot",
    [{ kind: "computer", state: TAKEOVER_COMPUTER_PENDING_STATE, text: safeReason }],
    true,
  );
  // A restart resumes past the saved request, so the card must already be posted.
  await persistTurnCheckpoint(ctx, event.executionId);
  const paused = await deps.events.pauseRunForTakeover({
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId,
    attemptId: ctx.attempt.id,
    leaseOwner: workerId,
    leaseFence: fence,
    reason: safeReason,
  });
  if (!paused) return;
  ctx.stopHeartbeatAfterCompletion();
  if (typeof paused === "object" && !paused.waiting) {
    await wakeRun(deps.jobs, paused.continuationRunId);
    return;
  }
  ctx.state.lease.retainComputer = true;
  await notifyRun(deps, run, {
    kind: "takeover",
    title: `${displayName(bot.name, "Bot")} needs you on the screen`,
    body: safeReason,
    botId: bot.id,
    threadId: thread.id,
  });
  if (typeof paused === "object") {
    await wakeRun(deps.jobs, paused.continuationRunId);
  }
}
