import { MEDIA_JOB_KIND, recoverAbandonedBoot } from "@rakazo/adapters";
import type { ThreadPromptSuggestion, ThreadSnapshot } from "@rakazo/contracts";
import { promptSuggestionFromPayload } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  BACKGROUND_RUN_TRIGGERS,
  groupRunHeadline,
  isToolQuestionOpen,
  projectMessages,
  runFailureError,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  botRunStatuses,
  isPrivateBot,
  lockRows,
  memberComputerScopeKey,
  Prisma,
  spaceIsShared,
} from "@rakazo/db";
import { resolveComputerWork, toComputerStatus } from "../computers/computer-status.js";
import { THREAD_INITIAL_PAGE_SIZE } from "../routes/shared.js";
import { loadMessagePage } from "./thread-message-pages.js";
import { findRetryableReplySource } from "./thread-retry.js";
import type { ThreadTarget } from "./thread-target.js";

// Generic plans can use runs_thread_terminal_idx only with literal trigger exclusions.
// Extending the catalog requires a corresponding SQL literal and an index migration.
const hiddenTriggers = ["bot_message", ...BACKGROUND_RUN_TRIGGERS] as const;
const triggerLiterals = {
  bot_message: Prisma.sql`'bot_message'`,
  tickets: Prisma.sql`'tickets'`,
} satisfies Record<(typeof hiddenTriggers)[number], Prisma.Sql>;
const hiddenTriggerSql = Prisma.join(hiddenTriggers.map((trigger) => triggerLiterals[trigger]));

const PENDING_VIDEO_STATUSES = ["media_submitting", "media_pending", "media_polling"] as const;

async function loadPendingVideos(tx: Prisma.TransactionClient, threadId: string) {
  if (!tx.externalEffect?.findMany) return [];
  const rows = await tx.externalEffect.findMany({
    where: {
      kind: MEDIA_JOB_KIND,
      status: { in: [...PENDING_VIDEO_STATUSES] },
      request: { path: ["tool"], equals: "generate_video" },
      run: { threadId, trigger: { notIn: [...hiddenTriggers] } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      createdAt: true,
      run: { select: { botId: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    botId: row.run.botId,
    createdAt: row.createdAt.toISOString(),
  }));
}

function loadLiveEvents(tx: Prisma.TransactionClient, threadId: string, runs: { id: string }[]) {
  if (!runs.length) return [];
  return tx.event.findMany({
    where: {
      threadId,
      runId: { in: runs.map((run) => run.id) },
      type: {
        in: [
          "thread.progress",
          "thread.subagent",
          "run.started",
          "run.waiting_input",
          "computer.takeover.requested",
          "agent.tool.called",
        ],
      },
    },
    orderBy: { seq: "asc" },
  });
}

export async function threadSnapshot(
  deps: { prisma: PrismaClient; events?: ThreadEvents },
  target: ThreadTarget,
  viewerId?: string,
): Promise<ThreadSnapshot> {
  // Lock the thread row so the event cursor and every field a thread event can change are read
  // from one consistent commit: clients ignore events at or below the cursor, so a field read
  // before the lock could stay stale. A torn Promise.all can otherwise advance the client cursor
  // past thread.message.created while the ask message page still omits it — leaving
  // waiting_input with no AskCard.
  if (target.kind === "bot") {
    // A private bot's chat is the viewer's own, and so is the computer it works on.
    const privateBot = isPrivateBot(target.bot);
    const sharedComputer = privateBot ? null : target.bot.computer;
    const sharedComputerId = sharedComputer?.id;
    const core = await deps.prisma.$transaction(
      async (tx) => {
        await lockRows(tx, { threads: target.threadId }, { mode: "share" });
        const [
          messagePage,
          last,
          activeRuns,
          newestTerminal,
          shared,
          computer,
          sharedWork,
          pendingVideos,
        ] = await Promise.all([
          loadMessagePage(tx, target.threadId, undefined, THREAD_INITIAL_PAGE_SIZE),
          tx.event.findFirst({
            where: { threadId: target.threadId },
            orderBy: { seq: "desc" },
            select: { seq: true },
          }),
          tx.run.findMany({
            where: {
              botId: target.botId,
              status: { in: [...ACTIVE_RUN_STATUSES] },
              OR: [
                { trigger: { notIn: [...BACKGROUND_RUN_TRIGGERS] } },
                { status: { in: ["waiting_input", "waiting_takeover"] } },
              ],
              AND: [
                {
                  OR: [
                    { threadId: target.threadId },
                    {
                      trigger: BACKGROUND_HELPER_TRIGGER,
                      status: "waiting_input",
                      sourceMessage: { threadId: target.threadId },
                    },
                  ],
                },
              ],
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            include: { routine: { select: { name: true } } },
          }),
          // A failure only surfaces while it is still the newest terminal run, or a stale
          // failure would reappear on every load. Reading the single newest terminal run
          // handles both failure lookup and supersession in one query.
          tx.run.findFirst({
            where: {
              botId: target.botId,
              threadId: target.threadId,
              // Background ticket work stays silent; waiting is handled above.
              trigger: { notIn: [...BACKGROUND_RUN_TRIGGERS] },
              status: { in: ["failed", "completed", "cancelled"] },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          }),
          !privateBot && spaceIsShared(tx, target.bot.spaceId),
          privateBot
            ? viewerId
              ? tx.computer.findUnique({
                  where: { scopeKey: memberComputerScopeKey(target.botId, viewerId) },
                })
              : null
            : sharedComputerId
              ? tx.computer.findUnique({ where: { id: sharedComputerId } })
              : null,
          !privateBot
            ? resolveComputerWork(tx, {
                computer: sharedComputer,
                botId: target.botId,
                botName: target.bot.name,
              })
            : null,
          loadPendingVideos(tx, target.threadId),
        ]);
        const work =
          sharedWork ??
          (await resolveComputerWork(tx, {
            computer,
            botId: target.botId,
            botName: target.bot.name,
          }));
        const primary = pickPrimaryPrivateActiveRun(activeRuns);
        const failure = newestTerminal?.status === "failed" ? newestTerminal : null;
        // A question left unanswered can wait for days; it must not hide a later reply's failure.
        // Its run may be older than the question, so compare with when it began to wait.
        const failedSince =
          primary?.status === "waiting_input" &&
          failure &&
          (failure.completedAt ?? failure.createdAt) > primary.updatedAt;
        const currentRun = failedSince ? failure : (primary ?? failure);
        const liveRuns = activeRuns.filter((run) => run.trigger !== "bot_message");
        const suggestionRunId =
          activeRuns.length === 0 &&
          newestTerminal?.status === "completed" &&
          newestTerminal.trigger === "user" &&
          messagePage.messages.at(-1)?.runId === newestTerminal.id
            ? newestTerminal.id
            : null;
        const [liveEvents, helperQuestionRuns, suggestionEvent] = await Promise.all([
          loadLiveEvents(tx, target.threadId, liveRuns),
          loadPendingToolQuestionHelperRuns(tx, target.threadId, messagePage.messages, activeRuns),
          suggestionRunId
            ? tx.event.findFirst({
                where: { runId: suggestionRunId, type: "thread.meta" },
                orderBy: { seq: "desc" },
                select: { payload: true },
              })
            : null,
        ]);
        const parsedSuggestion = suggestionEvent
          ? promptSuggestionFromPayload(suggestionEvent.payload)
          : null;
        const promptSuggestion: ThreadPromptSuggestion | null =
          suggestionRunId && parsedSuggestion
            ? { runId: suggestionRunId, text: parsedSuggestion.text }
            : null;
        return {
          messagePage,
          last,
          run: currentRun ? await mapRunWithRetryEligibility(tx, currentRun, viewerId) : null,
          activeRuns: [...activeRuns, ...helperQuestionRuns],
          liveEvents,
          shared,
          computer,
          work,
          pendingVideos,
          promptSuggestion,
        };
      },
      { timeout: 15_000, maxWait: 5_000 },
    );
    let computer = core.computer;
    if (await recoverAbandonedBoot({ prisma: deps.prisma, events: deps.events }, computer)) {
      computer = await deps.prisma.computer.findUnique({ where: { id: computer!.id } });
    }
    return {
      botId: target.botId,
      threadId: target.threadId,
      cursor: core.last?.seq ?? -1,
      messages: messagesWithLiveEvents(core.messagePage.messages, core.liveEvents, core.activeRuns),
      olderCursor: core.messagePage.olderCursor,
      run: core.run,
      activeRuns: core.activeRuns.map(mapRun),
      computer: toComputerStatus(target.botId, computer, core.work, core.shared, viewerId),
      ...(core.pendingVideos.length ? { pendingVideos: core.pendingVideos } : {}),
      ...(core.promptSuggestion ? { promptSuggestion: core.promptSuggestion } : {}),
    };
  }

  const core = await deps.prisma.$transaction(
    async (tx) => {
      await lockRows(tx, { threads: target.threadId }, { mode: "share" });
      const [messagePage, last, activeRuns, [terminalRun], memberStatuses, pendingVideos] =
        await Promise.all([
          loadMessagePage(tx, target.threadId, undefined, THREAD_INITIAL_PAGE_SIZE),
          tx.event.findFirst({
            where: { threadId: target.threadId },
            orderBy: { seq: "desc" },
            select: { seq: true },
          }),
          tx.run.findMany({
            where: {
              AND: [
                {
                  OR: [
                    { threadId: target.threadId },
                    {
                      trigger: BACKGROUND_HELPER_TRIGGER,
                      status: "waiting_input",
                      sourceMessage: { threadId: target.threadId },
                    },
                  ],
                },
              ],
              status: { in: [...ACTIVE_RUN_STATUSES] },
              // Waiting peer and ticket asks stay answerable. Busy ticket runs stay off
              // the transcript; only their waiting_input / waiting_takeover states surface.
              OR: [
                { trigger: { notIn: [...hiddenTriggers] } },
                { status: { in: ["waiting_input", "waiting_takeover"] } },
              ],
            },
            orderBy: { createdAt: "desc" },
            include: { routine: { select: { name: true } } },
          }),
          // A late metadata write must not change which run ended last. Older cancellations
          // lack a completion timestamp, so rank them by creation time in the same query.
          tx.$queryRaw<Array<Parameters<typeof mapRunWithRetryEligibility>[1]>>`
          SELECT id, "userId", "botId", "threadId", "taskId", status, trigger, "routineId",
                 "modelProvider", "modelId", error, "startedAt", "completedAt", "createdAt", "sourceMessageId"
          FROM runs
          WHERE "threadId" = ${target.threadId}
            AND trigger NOT IN (${hiddenTriggerSql})
            AND status IN ('failed', 'completed', 'cancelled')
          ORDER BY COALESCE("completedAt", "createdAt") DESC, "createdAt" DESC, id DESC
          LIMIT 1`,
          botRunStatuses(tx, target.memberBotIds, viewerId),
          loadPendingVideos(tx, target.threadId),
        ]);
      const [liveEvents, helperQuestionRuns] = await Promise.all([
        loadLiveEvents(tx, target.threadId, activeRuns),
        loadPendingToolQuestionHelperRuns(tx, target.threadId, messagePage.messages, activeRuns),
      ]);
      return {
        messagePage,
        last,
        activeRuns,
        helperQuestionRuns,
        latestTerminal: terminalRun && {
          id: terminalRun.id,
          createdAt: terminalRun.createdAt.toISOString(),
          completedAt: terminalRun.completedAt?.toISOString() ?? null,
        },
        failedRun:
          terminalRun?.status === "failed" &&
          !activeRuns.some((run) => run.retryOfRunId === terminalRun.id)
            ? await mapRunWithRetryEligibility(
                tx,
                terminalRun,
                target.memberBotIds.includes(terminalRun.botId) ? viewerId : undefined,
              )
            : null,
        liveEvents,
        memberStatuses,
        pendingVideos,
      };
    },
    { timeout: 15_000, maxWait: 5_000 },
  );
  const primaryActiveRuns = core.activeRuns.map(mapRun);
  const activeRuns = [...primaryActiveRuns, ...core.helperQuestionRuns.map(mapRun)];
  return {
    groupId: target.groupId,
    groupName: target.groupName,
    members: target.members.map((member) => ({
      ...member,
      status: core.memberStatuses.get(member.botId) ?? "idle",
    })),
    threadId: target.threadId,
    cursor: core.last?.seq ?? -1,
    messages: messagesWithLiveEvents(core.messagePage.messages, core.liveEvents, core.activeRuns),
    olderCursor: core.messagePage.olderCursor,
    run: groupRunHeadline(primaryActiveRuns, core.failedRun),
    latestTerminal: core.latestTerminal,
    activeRuns,
    ...(core.pendingVideos.length ? { pendingVideos: core.pendingVideos } : {}),
  };
}

/**
 * Running background helpers that posted a pending tool_question card in this thread. Included in
 * activeRuns so the card is answerable, without promoting the helper to the thread's primary run.
 */
function loadPendingToolQuestionHelperRuns(
  tx: Prisma.TransactionClient,
  threadId: string,
  messages: ThreadSnapshot["messages"],
  activeRuns: readonly { id: string }[],
) {
  const known = new Set(activeRuns.map((run) => run.id));
  const missingIds = [
    ...new Set(
      messages.flatMap((message) =>
        message.runId &&
        !known.has(message.runId) &&
        message.blocks.some((block) => isToolQuestionOpen(block))
          ? [message.runId]
          : [],
      ),
    ),
  ];
  if (missingIds.length === 0) return Promise.resolve([]);
  return tx.run.findMany({
    where: {
      id: { in: missingIds },
      trigger: BACKGROUND_HELPER_TRIGGER,
      status: "running",
      sourceMessage: { threadId },
    },
    include: { routine: { select: { name: true } } },
  });
}

/** Private threads prioritize takeover, then live work, while pending cards stay active. */
function pickPrimaryPrivateActiveRun<T extends { status: string }>(
  runs: readonly T[],
): T | undefined {
  return (
    runs.find((run) => run.status === "waiting_takeover") ??
    runs.find((run) => run.status === "running") ??
    runs.find((run) => run.status === "leased") ??
    runs[0]
  );
}

function messagesWithLiveEvents(
  persisted: ThreadSnapshot["messages"],
  liveEvents: Parameters<typeof projectMessages>[0],
  runs: NonNullable<Parameters<typeof projectMessages>[1]>,
) {
  const live = projectMessages(liveEvents, runs).filter((message) => {
    if (
      message.blocks.some(
        (block) => block.kind === "progress" || block.kind === "steps" || block.kind === "thinking",
      )
    ) {
      return true;
    }
    if (!message.id.startsWith("subagent:")) return false;
    return !persisted.some((row) =>
      row.blocks.some(
        (block) => block.kind === "subagent" && message.id === `subagent:${block.agentId}`,
      ),
    );
  });
  return [...persisted, ...live];
}

async function mapRunWithRetryEligibility(
  tx: Prisma.TransactionClient,
  run: Parameters<typeof mapRun>[0] & { sourceMessageId: string | null },
  viewerId: string | undefined,
) {
  const mapped = mapRun(run);
  if (await findRetryableReplySource(tx, run, viewerId)) {
    return { ...mapped, retryable: true };
  }
  return mapped;
}

function mapRun(run: {
  id: string;
  userId: string;
  botId: string;
  threadId: string;
  taskId: string;
  status: string;
  trigger: string;
  routineId: string | null;
  routine?: { name: string } | null;
  modelProvider: string | null;
  modelId: string | null;
  error: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: run.id,
    userId: run.userId,
    botId: run.botId,
    threadId: run.threadId,
    taskId: run.taskId,
    status: run.status as never,
    trigger: run.trigger as never,
    routineId: run.routineId ?? null,
    ...(run.routine ? { routineName: run.routine.name } : {}),
    modelProvider: run.modelProvider,
    modelId: run.modelId,
    // Same display clamp as live run.failed events so a huge stored error cannot bypass it.
    error:
      run.status === "failed"
        ? runFailureError({ type: "run.failed", payload: { error: run.error } })
        : run.error,
    startedAt: run.startedAt?.toISOString() ?? null,
    completedAt: run.completedAt?.toISOString() ?? null,
    createdAt: run.createdAt.toISOString(),
  };
}
