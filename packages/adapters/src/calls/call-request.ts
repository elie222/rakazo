import { randomUUID } from "node:crypto";
import type { JobPublisher, NotificationProvider } from "@rakazo/adapter-kit";
import { callExpireJob, callPickupBackupKey } from "@rakazo/adapter-kit";
import type { IncomingBotCall, MessageBlock } from "@rakazo/contracts";
import { resolveBotAvatarSet } from "@rakazo/contracts";
import type { CallRequestBlock } from "@rakazo/core";
import {
  CALL_CLIENT_NONCE_PREFIX,
  callIdFromClientNonce,
  callIsRinging,
  callRequestBlock,
  callRequestClientNonce,
  isLiveCallClientNonce,
  phoneCallSettings,
  ringingCall,
  sliceWellFormed,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  createThreadMessageInTransaction,
  isUniqueViolation,
  runAsSystem,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { advisoryLock } from "../locks/advisory-lock.js";
import { publishMessage, runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";

const REASON_MAX = 120;
const OPENING_MAX = 240;
const ANSWER_CONFIRMATION_MS = 120_000;

type CallRequestStatus = CallRequestBlock["status"];

/** Why the bot may not ring the user right now, or null when it may. */
export async function callRequestRefusal(
  prisma: Pick<PrismaClient, "message" | "userVoiceCredential">,
  input: { userId: string; groupChat: boolean; now?: number; phoneCallCooldownMinutes?: number },
): Promise<string | null> {
  if (input.groupChat) return "Calls work in a one-to-one chat only. Send a message instead.";
  const voice = await prisma.userVoiceCredential.findFirst({
    where: { userId: input.userId },
    select: { id: true },
  });
  if (!voice) {
    return "The user has not connected a voice provider, so they cannot take a call. Send a message instead.";
  }
  const minutes = input.phoneCallCooldownMinutes ?? phoneCallSettings().phoneCallCooldownMinutes;
  const since = new Date((input.now ?? Date.now()) - minutes * 60_000);
  const recent = await prisma.message.findFirst({
    where: {
      thread: { userId: input.userId },
      role: "bot",
      clientNonce: { startsWith: CALL_CLIENT_NONCE_PREFIX, endsWith: ":request" },
      createdAt: { gt: since },
    },
    select: { id: true },
  });
  if (recent) {
    return `You already called the user in the last ${minutes} ${minutes === 1 ? "minute" : "minutes"}. Send a message instead of calling again.`;
  }
  return null;
}

export function newCallRequest(input: {
  reason: string;
  opening: string;
  now?: number;
  phoneCallRingSeconds?: number;
}):
  | { error: string }
  | { callId: string; clientNonce: string; expiresAt: Date; blocks: MessageBlock[] } {
  const reason = sliceWellFormed(input.reason.trim(), REASON_MAX);
  const opening = sliceWellFormed(input.opening.trim(), OPENING_MAX);
  if (!reason) return { error: "reason is required." };
  if (!opening) return { error: "opening is required." };
  const callId = randomUUID();
  const expiresAt = new Date(
    (input.now ?? Date.now()) +
      (input.phoneCallRingSeconds ?? phoneCallSettings().phoneCallRingSeconds) * 1000,
  );
  return {
    callId,
    clientNonce: callRequestClientNonce(callId),
    expiresAt,
    blocks: [
      {
        kind: "call_request",
        callId,
        reason,
        opening,
        status: "ringing",
        expiresAt: expiresAt.toISOString(),
      },
    ],
  };
}

/**
 * Moves the bot's call on from one of `from` and tells the thread. Returns the
 * updated block, or null when the call is unknown or already moved on, so two
 * devices answering, or an answer racing the ring-out, settle exactly once.
 */
export async function settleCallRequest(
  deps: {
    prisma: PrismaClient;
    events: Pick<ThreadEvents, "notify" | "notifyIncomingCalls">;
    notifications?: NotificationProvider;
    jobs?: Pick<JobPublisher, "enqueueIn" | "cancelIn">;
  },
  input: {
    threadId: string;
    callId: string;
    userId?: string;
    from: CallRequestStatus[];
    status?: CallRequestStatus;
    durationSeconds?: number;
    answerKey?: string;
    confirmAnswerKey?: string;
    releaseAnswerKey?: string;
  },
): Promise<CallRequestBlock | null> {
  const result = await deps.prisma.$transaction(async (tx) => {
    // Match clearThread: thread first, then messages.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    const message = await tx.message.findUnique({
      where: {
        threadId_clientNonce: {
          threadId: input.threadId,
          clientNonce: callRequestClientNonce(input.callId),
        },
        ...(input.userId && input.from.includes("ringing")
          ? { thread: incomingCallThreadWhere(input.userId) }
          : {}),
      },
      select: {
        id: true,
        blocks: true,
        botId: true,
        thread: {
          select: {
            spaceId: true,
            userId: true,
            bot: { select: { name: true } },
            memberBot: { select: { name: true } },
          },
        },
      },
    });
    if (!message?.botId || (input.userId && message.thread.userId !== input.userId)) return null;
    const block = callRequestBlock(storedMessageBlocks(message));
    if (!block || !input.from.includes(block.status)) return null;
    if (
      input.releaseAnswerKey &&
      (block.answerKey !== input.releaseAnswerKey || block.answerConfirmed)
    )
      return null;
    if (input.confirmAnswerKey) {
      if (block.answerKey !== input.confirmAnswerKey) return null;
      if (block.answerConfirmed) return { confirmed: block };
    }
    const expired = block.status === "ringing" && !callIsRinging(block);
    const next: CallRequestBlock = {
      ...block,
      ...(input.status ? { status: expired ? "missed" : input.status } : {}),
      ...(!expired && input.answerKey ? { answerKey: input.answerKey } : {}),
      ...(input.confirmAnswerKey ? { answerConfirmed: true as const } : {}),
      ...(input.durationSeconds === undefined ? {} : { durationSeconds: input.durationSeconds }),
    };
    const changed = changeMessageBlocks(message, (entry) => (entry === block ? next : entry));
    if (!changed) return null;
    const { blocks } = changed;
    // Compare-and-set on the stored status (a plaintext copy beside the encrypted
    // block): a concurrent settle leaves this one a no-op. The card is matched where the row
    // stores it, which is past any entry a read drops.
    const at = (message.blocks as unknown[]).indexOf(block);
    const updated = await tx.message.updateMany({
      where: { id: message.id, blocks: { path: [String(at), "status"], equals: block.status } },
      data: { blocks: changed.stored },
    });
    if (updated.count !== 1) return null;
    if (!expired && input.answerKey) {
      if (!deps.jobs) throw new Error("Call pickup recovery is unavailable.");
      await deps.jobs.enqueueIn(
        tx,
        callExpireJob(
          input.threadId,
          input.callId,
          new Date(Date.now() + ANSWER_CONFIRMATION_MS),
          input.answerKey,
        ),
      );
    }
    if (input.confirmAnswerKey) {
      await deps.jobs?.cancelIn(tx, callPickupBackupKey(input.callId, input.confirmAnswerKey));
    }
    const event = await appendEventInTransaction(tx, {
      spaceId: message.thread.spaceId,
      threadId: input.threadId,
      botId: message.botId,
      type: "thread.message.updated",
      payload: { messageId: message.id, role: "bot", blocks, callId: input.callId },
    });
    return {
      next,
      eventSeq: event.seq,
      userId: message.thread.userId,
      // Rung out phones end on their own deadline; anything else must stop their ring.
      stopRinging: block.status === "ringing" && !expired,
      botId: message.botId,
      botName: (message.thread.bot ?? message.thread.memberBot)?.name ?? "",
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!result) return null;
  if ("confirmed" in result) return result.confirmed ?? null;
  await deps.events.notify(input.threadId, result.eventSeq);
  if (result.userId) {
    await deps.events.notifyIncomingCalls?.(result.userId).catch(() => undefined);
    if (result.stopRinging)
      void deps.notifications
        ?.incomingCall?.(result.userId, {
          callId: input.callId,
          botId: result.botId,
          botName: result.botName,
          expiresAt: result.next.expiresAt,
          ended: true,
        })
        .catch((error: unknown) => getLogger().warn("call.push_failed", { error }));
  }
  return result.next;
}

/** Serialize ringing across every bot owned by the user, including concurrent runs. */
export async function requestUserCall(
  deps: {
    prisma: PrismaClient;
    events: ThreadEvents;
    jobs: JobPublisher;
    phoneCallsEnabled?: boolean;
    phoneCallCooldownMinutes?: number;
    phoneCallRingSeconds?: number;
    runLease?: ExecutorDeps["runLease"];
    notifications?: NotificationProvider;
  },
  run: { id: string; spaceId: string; userId: string; threadId: string; botId: string },
  input: { reason: string; opening: string },
) {
  if (!deps.phoneCallsEnabled) return { error: "Calls are disabled." };
  const request = newCallRequest({ ...input, phoneCallRingSeconds: deps.phoneCallRingSeconds });
  if ("error" in request) return request;
  // The call cooldown is per person across all their Spaces; every other read and
  // write here names the run's own thread.
  const result = await runAsSystem("check the call cooldown across the user's Spaces", () =>
    deps.prisma.$transaction(async (tx) => {
      await advisoryLock(tx, "call", run.userId, "joined");
      // A shared bot rings its creator from their chat with it; a private bot rings only the
      // member whose private chat this is.
      const target = await tx.thread.findFirst({
        where: {
          id: run.threadId,
          spaceId: run.spaceId,
          userId: run.userId,
          groupId: null,
          externalConversationId: null,
          OR: [
            {
              botId: run.botId,
              bot: {
                userId: run.userId,
                spaceId: run.spaceId,
                archivedAt: null,
                conversationMode: "shared",
              },
            },
            {
              memberBotId: run.botId,
              memberUserId: run.userId,
              memberBot: { spaceId: run.spaceId, archivedAt: null, conversationMode: "private" },
            },
          ],
        },
        select: { bot: { select: { name: true } }, memberBot: { select: { name: true } } },
      });
      const targetBot = target?.bot ?? target?.memberBot;
      if (!targetBot) return { error: "Calls require the bot's own one-to-one chat." };
      const refusal = await callRequestRefusal(tx, {
        ...run,
        groupChat: false,
        phoneCallCooldownMinutes: deps.phoneCallCooldownMinutes,
      });
      if (refusal) return { error: refusal };
      const message = await createThreadMessageInTransaction(tx, {
        threadId: run.threadId,
        botId: run.botId,
        runId: run.id,
        role: "bot",
        blocks: request.blocks,
        clientNonce: request.clientNonce,
        markUnread: true,
        lease: runLeaseFor(deps, run.id),
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        runId: run.id,
        lease: runLeaseFor(deps, run.id),
        type: "thread.message.created",
        payload: {
          messageId: message.id,
          role: "bot",
          blocks: request.blocks,
          callId: request.callId,
        },
      });
      return {
        eventSeq: event.seq,
        firstResponseRunId: event.firstResponse ? run.id : undefined,
        botName: targetBot.name,
      };
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if ("error" in result) return result;
  await deps.events
    .notify(run.threadId, result.eventSeq, result.firstResponseRunId)
    .catch(() => undefined);
  try {
    await deps.jobs.enqueue(callExpireJob(run.threadId, request.callId, request.expiresAt));
  } catch {
    // Fail closed immediately; the reconciler retries any interrupted settlement.
    await settleCallRequest(deps, {
      threadId: run.threadId,
      callId: request.callId,
      from: ["ringing"],
      status: "missed",
    });
    return { error: "Could not ring the user. Send a message instead." };
  }
  await deps.events.notifyIncomingCalls?.(run.userId).catch(() => undefined);
  // Delivery to every device (and its APNs timeout) must not hold the bot's turn.
  if (request.expiresAt.getTime() > Date.now())
    void deps.notifications
      ?.incomingCall?.(run.userId, {
        callId: request.callId,
        botId: run.botId,
        botName: result.botName,
        expiresAt: request.expiresAt.toISOString(),
        spaceId: run.spaceId,
      })
      .catch((error: unknown) => getLogger().warn("call.push_failed", { error }));
  return { ok: true, status: "ringing" };
}

const botFields = { id: true, spaceId: true, name: true, color: true, avatarSet: true } as const;

export function incomingCallThreadWhere(userId: string): Prisma.ThreadWhereInput {
  return {
    userId,
    groupId: null,
    externalConversationId: null,
    // Account-wide calls depend on the ringing Space, not the current landing Space.
    space: { pausedAt: null, deletingAt: null, memberships: { some: { userId } } },
    OR: [
      { bot: { userId, archivedAt: null, conversationMode: "shared" } },
      {
        memberUserId: userId,
        memberBot: { archivedAt: null, conversationMode: "private" },
      },
    ],
  };
}

/** Load only the signed-in owner's ringing requests, across their Spaces. */
export async function loadUserIncomingCalls(
  prisma: PrismaClient,
  userId: string,
): Promise<IncomingBotCall[]> {
  return runAsSystem("load the signed-in call owner's incoming calls", async () => {
    const messages = await prisma.message.findMany({
      where: {
        role: "bot",
        clientNonce: { startsWith: CALL_CLIENT_NONCE_PREFIX, endsWith: ":request" },
        blocks: { path: ["0", "status"], equals: "ringing" },
        thread: incomingCallThreadWhere(userId),
      },
      select: {
        role: true,
        blocks: true,
        threadId: true,
        thread: {
          select: {
            bot: { select: botFields },
            memberBot: { select: botFields },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    // Newest first: a bot's newer request replaces its older one, as one bot rings once.
    const seen = new Set<string>();
    return messages.flatMap((message) => {
      const incomingCall = ringingCall([message]);
      const bot = message.thread.bot ?? message.thread.memberBot;
      if (!incomingCall || !bot || seen.has(bot.id)) return [];
      seen.add(bot.id);
      return [
        {
          ...bot,
          avatarSet: resolveBotAvatarSet(bot.avatarSet),
          incomingCall,
          threadId: message.threadId,
        },
      ];
    });
  });
}

/** Restore expiry jobs after a process interruption between persistence and enqueue. */
export async function reconcileCallRequests(deps: { prisma: PrismaClient; jobs: JobPublisher }) {
  const messages = await deps.prisma.message.findMany({
    where: {
      role: "bot",
      clientNonce: { startsWith: CALL_CLIENT_NONCE_PREFIX, endsWith: ":request" },
      blocks: { path: ["0", "status"], equals: "ringing" },
    },
    orderBy: { createdAt: "asc" },
    take: 100,
    select: { id: true, threadId: true, blocks: true },
  });
  for (const message of messages) {
    const block = callRequestBlock(storedMessageBlocks(message));
    if (block)
      await deps.jobs.enqueue(
        callExpireJob(message.threadId, block.callId, new Date(block.expiresAt)),
      );
  }
}

type CallEndDeps = Pick<ExecutorDeps, "prisma" | "events" | "runLease">;
type CallEndRun = { id: string; spaceId: string; threadId: string; botId: string; trigger: string };

const callMarkerNonce = (callId: string) => `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker`;

const findCallMarker = (deps: CallEndDeps, threadId: string, callId: string) =>
  deps.prisma.message.findUnique({
    where: { threadId_clientNonce: { threadId, clientNonce: callMarkerNonce(callId) } },
    select: { id: true, blocks: true },
  });

/** The title and farewell of an `end_call`, from its arguments or the effect it recorded. */
export function callEndArgs(value: unknown): { title: string; farewell: string } {
  const { title, farewell } = (value ?? {}) as Record<string, unknown>;
  return {
    title: sliceWellFormed(String(title ?? "").trim(), 40),
    farewell: sliceWellFormed(String(farewell ?? "").trim(), 160),
  };
}

/**
 * end_call. Devices hang up as soon as they read that the call ended, but on a live call the caller
 * may still be talking. There it only asks the live voice, which records the end when it hangs up.
 */
export async function endCallFromTool(
  deps: CallEndDeps,
  run: CallEndRun,
  threadId: string,
  botId: string,
  args: Record<string, unknown>,
  callClientNonceForRun: string | null | undefined,
) {
  const callId = callIdFromClientNonce(callClientNonceForRun);
  const end = callEndArgs(args);
  const live = callId && isLiveCallClientNonce(callClientNonceForRun);
  if (live && !(await findCallMarker(deps, threadId, callId))) {
    await deps.events.append({
      spaceId: run.spaceId,
      threadId,
      botId,
      runId: run.id,
      type: "effect.recorded",
      payload: { tool: "end_call", callId, ...end },
    });
    return {
      ok: "Your farewell is being spoken, and the call ends unless the user goes on talking. Finish any remaining work as a normal chat reply.",
    };
  }
  await recordCallEnd(deps, { ...run, threadId, botId }, callId, end);
  return {
    ok: "Call ended and your farewell was spoken. The user is now reading, not listening: finish any remaining work as a normal chat reply with full formatting.",
  };
}

/** Titles the call's chat marker and tells every device that the call ended. */
export async function recordCallEnd(
  deps: CallEndDeps,
  run: CallEndRun,
  callId: string | undefined,
  { title, farewell }: { title: string; farewell: string },
): Promise<void> {
  const { threadId, botId } = run;
  // The client may have hung up first and already closed the card: title that
  // marker instead of leaving a second one behind. The marker's deterministic
  // nonce is the idempotency key, so a resumed run cannot double-publish.
  const findMarker = async () => (callId ? findCallMarker(deps, threadId, callId) : null);
  let existing = await findMarker();
  let markerId = "";
  let changed = true;
  if (!existing) {
    try {
      const marker = await publishMessage(
        deps,
        run,
        "bot",
        [{ kind: "voice_call", ...(callId ? { callId } : {}), title, farewell }],
        true,
        callId && callMarkerNonce(callId),
      );
      markerId = marker?.id ?? "";
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      existing = await findMarker();
    }
  }
  if (existing) {
    const next = changeMessageBlocks(existing, (block) => {
      if (block.kind !== "voice_call" || block.callId !== callId) return block;
      const titled = { ...block, title, ...(farewell ? { farewell } : {}) };
      return JSON.stringify(titled) === JSON.stringify(block) ? block : titled;
    });
    changed = next !== null;
    if (next) {
      const { blocks } = next;
      await deps.prisma.message.update({
        where: { id: existing.id },
        data: { blocks: next.stored },
      });
      await deps.events.append({
        spaceId: run.spaceId,
        threadId: threadId,
        botId,
        runId: run.id,
        type: "thread.message.updated",
        payload: { messageId: existing.id, role: "bot", blocks, callId },
      });
    }
    markerId = existing.id;
  }
  if (changed) {
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: threadId,
      botId,
      runId: run.id,
      type: "thread.call.ended",
      payload: {
        botId,
        threadId: threadId,
        runId: run.id,
        callId,
        title,
        farewell,
        messageId: markerId,
      },
    });
  }
}
