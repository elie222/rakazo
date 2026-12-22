import { ACTIVE_RUN_STATUSES, BACKGROUND_HELPER_TRIGGER, redactSecrets } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks, THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import type { RunContext } from "../runs/assembly/run-context.js";
import { markReadOutsideContent } from "../runs/assembly/run-context.js";
import { PASSED_EFFECT_STATUSES } from "../runs/lifecycle/run-effects.js";
import { cancelThreadRuns, finishThreadStop } from "../runs/lifecycle/thread-stop.js";
import type { StoppedHelperStep } from "./background-helpers.prompt.js";
import {
  helperFinishedNote,
  stoppedHelperNote,
  unknownHelperError,
} from "./background-helpers.prompt.js";

const MAX_STEPS = 20;
const MAX_STEP_REQUEST_CHARS = 300;

/** The bot's background helpers still at work for this chat, named by their card's message. */
export async function runningHelpers(
  prisma: PrismaClient,
  chat: { threadId: string; botId: string },
): Promise<{ id: string; name: string; task: string }[]> {
  const runs = await prisma.run.findMany({
    where: {
      botId: chat.botId,
      trigger: BACKGROUND_HELPER_TRIGGER,
      status: { in: [...ACTIVE_RUN_STATUSES] },
      sourceMessage: { threadId: chat.threadId },
    },
    orderBy: { createdAt: "asc" },
    select: { sourceMessage: { select: { id: true, blocks: true } } },
  });
  return runs.flatMap(({ sourceMessage }) => {
    const card =
      sourceMessage &&
      storedMessageBlocks(sourceMessage).find((block) => block.kind === "subagent");
    return card ? [{ id: sourceMessage.id, name: card.name, task: card.task }] : [];
  });
}

/** Stops one background helper of this chat and says what it had already done. */
export async function stopBackgroundHelper(ctx: RunContext, id: string) {
  const { deps, run, bot, thread } = ctx;
  const helper = id
    ? await deps.prisma.run.findFirst({
        where: {
          botId: bot.id,
          trigger: BACKGROUND_HELPER_TRIGGER,
          sourceMessageId: id,
          sourceMessage: { threadId: thread.id },
        },
        select: { id: true },
      })
    : null;
  if (!helper) {
    const running = await runningHelpers(deps.prisma, { threadId: thread.id, botId: bot.id });
    return { error: unknownHelperError(running) };
  }
  const target = { kind: "bot" as const, botId: bot.id, threadId: thread.id };
  const stop = await deps.prisma.$transaction(
    cancelThreadRuns(run, target, undefined, id),
    THREAD_LOCK_TRANSACTION_OPTIONS,
  );
  await finishThreadStop(deps, run, target, stop);
  // Read after the stop, so a retried call still reports the work of a helper it stopped before.
  const { status } = await deps.prisma.run.findUniqueOrThrow({
    where: { id: helper.id },
    select: { status: true },
  });
  if (status !== "cancelled") return { stopped: false, note: helperFinishedNote };
  const effects = await deps.prisma.externalEffect.findMany({
    where: { runId: helper.id, status: { in: PASSED_EFFECT_STATUSES } },
    orderBy: { createdAt: "desc" },
    take: MAX_STEPS,
    select: { kind: true, status: true, request: true },
  });
  const alreadyDone = effects.reverse().map(
    (effect): StoppedHelperStep => ({
      tool: effect.kind,
      request: redactSecrets(JSON.stringify(effect.request), ctx.secrets).slice(
        0,
        MAX_STEP_REQUEST_CHARS,
      ),
      finished: effect.status === "completed",
    }),
  );
  // A helper's requests can repeat what it read outside the chat.
  if (alreadyDone.length) await markReadOutsideContent(ctx, alreadyDone);
  return { stopped: true, already_done: alreadyDone, note: stoppedHelperNote(alreadyDone) };
}
