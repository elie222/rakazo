import type { JobPublisher } from "@rakazo/adapter-kit";
import { appCardCheckJob } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { HELPER_RESULT_TRIGGER, truncatePlainText } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  changeMessageBlocks,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { loadRunOrigin } from "../runs/lifecycle/run-origin.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { appCardActionPrompt, appCardCheckPrompt } from "./mcp-app-follow-up.prompt.js";
import { McpAppToolRefusedError } from "./mcp-connector.js";
import { mapMcpResultImageData } from "./mcp-result-images.js";
import { MCP_IMAGE_NOT_ATTACHED } from "./mcp-result-images.prompt.js";

/**
 * After a person acts in an app card, the bot follows the work up in the chat the card is in, and
 * answers wherever that chat's answers go: the web app, or the chat app thread or channel the
 * request came from. Each turn is a result returned to the run that showed the card (the
 * background helpers' path), so it keeps that run's delivery and privacy and counts as outside
 * content from the start. A turn may ask for one more check later, up to APP_CARD_CHECKS_MAX. That
 * check is recorded only when it is due: a turn queued early would hold the chat, and take a
 * person's new message as its own until it woke.
 */

const NONCE_PREFIX = "app-check:";
/** The action's first turn and the checks after it. */
export const APP_CARD_CHECKS_MAX = 12;
/** The tool result a turn reads; the card keeps more for its view. */
const RESULT_MAX_CHARS = 8_000;

const CARD_UNAVAILABLE = "This app card isn't available here.";

type AppBlock = Extract<MessageBlock, { kind: "app" }>;
type Deps = {
  prisma: PrismaClient;
  jobs?: Pick<JobPublisher, "enqueue">;
};

type CardRef = { messageId: string; artifactId: string };

function checkNonce(card: CardRef, actionId: string, attempt: number) {
  return `${NONCE_PREFIX}${card.messageId}:${card.artifactId}:${actionId}:${attempt}`;
}

/** The card and action a follow-up turn checks on, from its nonce; null for any other run. */
function parseCheckNonce(clientNonce: string | null) {
  if (!clientNonce?.startsWith(NONCE_PREFIX)) return null;
  const [messageId, artifactId, actionId, attempt] = clientNonce
    .slice(NONCE_PREFIX.length)
    .split(":");
  const count = Number(attempt);
  if (!messageId || !artifactId || !actionId || !Number.isInteger(count) || count < 0) return null;
  return { messageId, artifactId, actionId, attempt: count };
}

/** A turn an app card's action started, which may ask for another check. */
export function isAppCardCheckRun(run: { trigger: string; clientNonce: string | null }): boolean {
  return run.trigger === HELPER_RESULT_TRIGGER && parseCheckNonce(run.clientNonce) !== null;
}

/**
 * A bot message's app card in `threadId`, read under the thread's lock, with the run that showed
 * it, when that run is `userId`'s: the card shows their call with their connection.
 */
async function lockedCard(
  tx: Prisma.TransactionClient,
  card: { spaceId: string; userId: string; threadId: string } & CardRef,
) {
  // Same lock order as clearing chat and returning a helper's result: thread first.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${card.threadId} FOR UPDATE`;
  const message = await tx.message.findFirst({
    where: { id: card.messageId, threadId: card.threadId, role: "bot", runId: { not: null } },
    select: { id: true, blocks: true, botId: true, runId: true },
  });
  const app = message
    ? storedMessageBlocks(message).find(
        (block): block is AppBlock => block.kind === "app" && block.artifactId === card.artifactId,
      )
    : undefined;
  if (!message?.botId || !message.runId || !app) return null;
  const run = await tx.run.findFirst({
    where: { id: message.runId, spaceId: card.spaceId, userId: card.userId },
    select: { id: true, trigger: true, delegatedFromRunId: true },
  });
  return run ? { message, botId: message.botId, app, run } : null;
}

/**
 * Keeps what an app card last told the bot about itself; empty clears it. Only follow-up turns
 * read it, so no thread event goes out: nothing on screen changes.
 */
export async function saveAppCardContext(
  deps: Pick<Deps, "prisma">,
  actor: { spaceId: string; userId: string },
  input: { threadId: string; context: string } & CardRef,
): Promise<void> {
  await deps.prisma.$transaction(async (tx) => {
    const card = await lockedCard(tx, { ...actor, ...input });
    if (!card) throw new McpAppToolRefusedError(CARD_UNAVAILABLE);
    const context = input.context || undefined;
    if (card.app.modelContext === context) return;
    const next = changeMessageBlocks(card.message, (block) =>
      block === card.app ? { ...card.app, modelContext: context } : block,
    );
    if (!next) throw new McpAppToolRefusedError(CARD_UNAVAILABLE);
    await tx.message.update({ where: { id: card.message.id }, data: { blocks: next.stored } });
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}

/**
 * Records one follow-up turn in the card's chat and wakes it. The turn is recorded once per nonce,
 * so a retried call finds the turn it already made. Nothing is recorded once the bot left the
 * Space or its group, the person left the Space, or the turn that showed the card was stopped.
 * `taskId` is a check's task, made when it was asked for; the turn takes it over.
 */
async function recordFollowUp(
  deps: Deps,
  card: { spaceId: string; userId: string; threadId: string } & CardRef,
  nonce: string,
  prompt: (app: AppBlock) => string,
  taskId?: string,
): Promise<string | null> {
  const recorded = await deps.prisma.$transaction(async (tx) => {
    const found = await lockedCard(tx, card);
    if (!found) return null;
    const existing = await tx.run.findUnique({
      where: { spaceId_clientNonce: { spaceId: card.spaceId, clientNonce: nonce } },
      select: { id: true },
    });
    if (existing) return { id: existing.id, fresh: false };
    const [member, bot, thread] = await Promise.all([
      tx.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: card.spaceId, userId: card.userId } },
        select: { id: true },
      }),
      tx.bot.findFirst({
        where: { id: found.botId, spaceId: card.spaceId, archivedAt: null },
        select: { id: true },
      }),
      tx.thread.findUnique({
        where: { id: card.threadId },
        select: {
          group: {
            select: {
              archivedAt: true,
              members: { where: { botId: found.botId }, select: { botId: true } },
            },
          },
        },
      }),
    ]);
    const group = thread?.group;
    if (!member || !bot || (group && (group.archivedAt || !group.members.length))) return null;
    // A card a result turn showed answers to the run that turn returned to.
    const origin =
      found.run.trigger === HELPER_RESULT_TRIGGER && found.run.delegatedFromRunId
        ? found.run.delegatedFromRunId
        : found.run.id;
    // A stopped turn withdraws the work it handed on, so its card's actions start no turn either.
    const authorized = await loadRunOrigin(tx, {
      id: origin,
      botId: found.botId,
      spaceId: card.spaceId,
      userId: card.userId,
      trigger: HELPER_RESULT_TRIGGER,
      delegatedFromRunId: origin,
    });
    if (!authorized) return null;
    const task = taskId
      ? await tx.task.update({ where: { id: taskId }, data: { prompt: prompt(found.app) } })
      : await tx.task.create({
          data: {
            spaceId: card.spaceId,
            botId: found.botId,
            threadId: card.threadId,
            userId: card.userId,
            prompt: prompt(found.app),
            status: "queued",
          },
        });
    const run = await tx.run.create({
      data: {
        spaceId: card.spaceId,
        botId: found.botId,
        threadId: card.threadId,
        taskId: task.id,
        userId: card.userId,
        status: "queued",
        trigger: HELPER_RESULT_TRIGGER,
        delegatedFromRunId: origin,
        clientNonce: nonce,
      },
      select: { id: true },
    });
    return { id: run.id, fresh: true };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!recorded) return null;
  if (recorded.fresh && deps.jobs) await wakeRun(deps.jobs, recorded.id);
  return recorded.id;
}

/**
 * A tool call the person just made from an app card. One that changed something and worked starts
 * a turn that follows its work up; a read, such as a card refreshing what it shows, starts none.
 */
export async function startAppCardFollowUp(
  deps: Deps,
  input: {
    spaceId: string;
    userId: string;
    threadId: string;
    messageId: string;
    artifactId: string;
    /** One per call the card made: a retry of the same call passes the same id. */
    actionId: string;
    tool: string;
    readOnly: boolean | undefined;
    result: Record<string, unknown>;
  },
): Promise<string | null> {
  if (input.readOnly === true || input.result.isError === true) return null;
  // An inline preview image would use up the budget before a job id or link after it.
  const readable = mapMcpResultImageData(input.result, () => MCP_IMAGE_NOT_ATTACHED);
  const result = truncatePlainText(JSON.stringify(readable), RESULT_MAX_CHARS);
  return recordFollowUp(deps, input, checkNonce(input, input.actionId, 0), (app) =>
    appCardActionPrompt({
      server: app.server,
      tool: input.tool,
      result,
      context: app.modelContext ?? "",
    }),
  );
}

/**
 * Queues the next check a follow-up turn asked for, `minutes` from now. Its note waits in the
 * check's task, stored as content is, not in the job. Null when the run is no follow-up or
 * nothing can run it; "last" when no checks are left.
 */
export async function scheduleAppCardCheck(
  deps: Deps,
  run: {
    id: string;
    spaceId: string;
    botId: string;
    threadId: string;
    userId: string;
    clientNonce: string | null;
  },
  check: { minutes: number; about: string },
): Promise<"scheduled" | "last" | null> {
  const current = parseCheckNonce(run.clientNonce);
  if (!current || !deps.jobs) return null;
  if (current.attempt + 1 >= APP_CARD_CHECKS_MAX) return "last";
  const task = await deps.prisma.task.create({
    data: {
      spaceId: run.spaceId,
      botId: run.botId,
      threadId: run.threadId,
      userId: run.userId,
      prompt: check.about,
      status: "queued",
    },
    select: { id: true },
  });
  await deps.jobs.enqueue(
    appCardCheckJob(run.id, task.id, new Date(Date.now() + check.minutes * 60_000)),
  );
  return "scheduled";
}

/** A queued check is due: records its turn, unless the card or its chat is gone. */
export async function recordAppCardCheck(
  deps: Deps,
  check: { runId: string; taskId: string },
): Promise<string | null> {
  const [run, task] = await Promise.all([
    deps.prisma.run.findUnique({
      where: { id: check.runId },
      select: { spaceId: true, userId: true, threadId: true, clientNonce: true, trigger: true },
    }),
    deps.prisma.task.findFirst({
      where: { id: check.taskId, runs: { none: {} } },
      select: { prompt: true, spaceId: true, threadId: true, userId: true },
    }),
  ]);
  const current = run && isAppCardCheckRun(run) ? parseCheckNonce(run.clientNonce) : null;
  const attempt = (current?.attempt ?? APP_CARD_CHECKS_MAX) + 1;
  const recorded =
    run &&
    current &&
    task &&
    task.spaceId === run.spaceId &&
    task.threadId === run.threadId &&
    task.userId === run.userId &&
    attempt < APP_CARD_CHECKS_MAX
      ? await recordFollowUp(
          deps,
          { ...run, messageId: current.messageId, artifactId: current.artifactId },
          checkNonce(current, current.actionId, attempt),
          (app) =>
            appCardCheckPrompt({
              server: app.server,
              about: task.prompt,
              context: app.modelContext ?? "",
              remaining: APP_CARD_CHECKS_MAX - 1 - attempt,
            }),
          check.taskId,
        )
      : null;
  // The task now belongs to the turn, or to no one: a check that started none leaves none behind.
  await deps.prisma.task.deleteMany({ where: { id: check.taskId, runs: { none: {} } } });
  return recorded;
}
