import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { createAdapterContext, runJobKey } from "@rakazo/adapter-kit";
import {
  claimNativeCalendar,
  finishNativeCalendar,
  nativeCalendarDeviceDigest,
  pendingNativeCalendar,
  settleCallRequest,
  stopThreadRuns,
  wakeRun,
} from "@rakazo/adapters";
import type { Actor, CardAnswer } from "@rakazo/contracts";
import { FIRST_BOT_SPAWN_KEY, MAC_DEVICE_PREFIX, sendHasContent } from "@rakazo/contracts";
import {
  CALL_CLIENT_NONCE_PREFIX,
  ClientError,
  callClientNonce,
  QUEUE_HOLDING_RUN_STATUSES,
  resolveAskChoice,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  AnswerTooLongError,
  answerToolQuestion,
  appendEventInTransaction,
  assertEditableBotInSpace,
  canViewBot,
  createExternalConversationRepos,
  createThreadMessageInTransaction,
  IsolationError,
  isUniqueViolation,
  loadMessageAuthor,
  lockSpaceGroup,
  runAsTenant,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  touchGroupUpdatedAt,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { HANG_UP_PROMPT } from "../bots/hidden-turns.prompt.js";
import { assertTeachingSendAllowed, teachingHoldsChat } from "../bots/taught-skills.js";
import { createReplyPage } from "../content/reply-page.js";
import {
  createRoutineTestRun,
  manualRoutineInstructions,
  routineTestRunNonce,
  routineTestTarget,
} from "../routines/routines.js";
import { exportChat } from "../threads/chat-export.js";
import { assertShownThread } from "../threads/chat-moved.js";
import { showPhoneApprovals } from "../threads/phone-approvals.js";
import { mobileSession, sendingPhone } from "../threads/phone-origin.js";
import {
  addThreadCartItem,
  assertCartCheckoutTarget,
  clearThreadCart,
  listThreadCart,
} from "../threads/thread-cart.js";
import { skipThreadImage } from "../threads/thread-images.js";
import { purgeClearedThreadMemory } from "../threads/thread-memory.js";
import {
  canReadThreadBlocks,
  createThreadRunClassifier,
  loadMessagePage,
  loadWaitingAskMessages,
  shouldForwardBackgroundThreadEvent,
  shouldForwardPeerThreadEvent,
} from "../threads/thread-message-pages.js";
import { listMessagePins, setMessagePin } from "../threads/thread-pins.js";
import { reactToThreadMessage } from "../threads/thread-reactions.js";
import {
  markThreadRead,
  markThreadUnreadFrom,
  setThreadSnooze,
  setThreadUnreadState,
} from "../threads/thread-read-state.js";
import { retryThreadRun } from "../threads/thread-retry.js";
import type { UserSendInput } from "../threads/thread-send.js";
import { sendAsUser } from "../threads/thread-send.js";
import { threadSnapshot } from "../threads/thread-snapshot.js";
import { takeoverReleaser } from "../threads/thread-takeover.js";
import type { ThreadTarget } from "../threads/thread-target.js";
import { resolveThreadTarget, threadHead } from "../threads/thread-target.js";
import type { RouterContext } from "./context.js";
import {
  botsRunOwnModels,
  HEARTBEAT,
  modelSetup,
  THREAD_MESSAGE_PAGE_SIZE,
  withHeartbeats,
} from "./shared.js";

/** Deterministic nonce for a call's marker message. The unique (threadId, clientNonce)
 * index makes it the hang-up idempotency key, and the "call:" prefix lets clients derive
 * the marker's callId. User turns carry a uuid suffix, so they never collide. */
export function callMarkerClientNonce(callId: string): string {
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker`;
}

/** A send with routines that already has runs saved under its nonce. */
class SavedSubmission extends Error {}

type DeviceContext = { nativeSessionId?: string; desktopDevice?: boolean };
function originatingSession(context: DeviceContext, key?: string) {
  return key && key.startsWith(MAC_DEVICE_PREFIX) === Boolean(context.desktopDevice)
    ? context.nativeSessionId
    : undefined;
}
function calendarDevice(context: DeviceContext & { actor: Actor }, key: string) {
  const { actor } = context;
  const nativeSessionId = originatingSession(context, key);
  return nativeSessionId
    ? {
        spaceId: actor.spaceId,
        userId: actor.userId,
        sessionId: nativeSessionId,
        deviceDigest: nativeCalendarDeviceDigest(key),
      }
    : undefined;
}

export function threadsRoutes(ctx: RouterContext) {
  const { deps, authed, callsEnabled, codexCatalog, repos, agentSkills } = ctx;
  /** The bot a reaction can wake: the thread's bot, or in a group the bot that wrote the message. */
  const reactedBotId = async (target: ThreadTarget, messageId: string) =>
    target.kind === "bot"
      ? target.botId
      : ((
          await deps.prisma.message.findFirst({
            where: { id: messageId, threadId: target.threadId },
            select: { botId: true },
          })
        )?.botId ?? target.memberBotIds[0]!);
  const send = async (
    actor: Actor,
    input: UserSendInput,
    startRoutines?: Parameters<typeof sendAsUser>[3],
    nativeSessionId?: string,
  ) => {
    const trimmedText = "text" in input ? input.text?.trim().toLowerCase() : undefined;
    const waitingIntroRun =
      deps.analytics &&
      !input.meetingTranscript &&
      "botId" in input &&
      input.botId &&
      trimmedText !== "stop"
        ? await bestEffort(
            "check first-bot intro run before send",
            deps.prisma.run.findFirst({
              where: {
                spaceId: actor.spaceId,
                botId: input.botId,
                userId: actor.userId,
                trigger: "created",
                status: "waiting_input",
                bot: { spawnKey: FIRST_BOT_SPAWN_KEY },
              },
              select: { id: true },
            }),
          )
        : null;
    const result = await sendAsUser(
      { ...deps, codexCatalog },
      actor,
      input,
      startRoutines,
      nativeSessionId,
    );
    if (waitingIntroRun) {
      deps.analytics?.capture(actor.userId, {
        name: "onboarding_opener_answered",
        opener: "intro_ask",
        method: "freeform",
      });
    }
    return result;
  };
  const answerCard = async (actor: Actor, threadId: string, input: CardAnswer) => {
    const firstBotIntroMethod = deps.analytics
      ? await bestEffort(
          "classify first-bot intro card answer",
          (async () => {
            const introRun = await deps.prisma.run.findFirst({
              where: {
                id: input.runId,
                spaceId: actor.spaceId,
                trigger: "created",
                bot: { spawnKey: FIRST_BOT_SPAWN_KEY },
              },
              select: { id: true },
            });
            if (!introRun) return null;
            if (input.dismiss) return "dismissed" as const;
            const message = await deps.prisma.message.findFirst({
              where: { id: input.messageId, threadId },
              select: { id: true, blocks: true },
            });
            const ask = message
              ? storedMessageBlocks(message).find((block) => block.kind === "ask")
              : undefined;
            return ask?.kind === "ask" && resolveAskChoice(input.answer, ask.actions)
              ? ("option" as const)
              : ("freeform" as const);
          })(),
        )
      : null;
    const answered = await deps.events
      .answerRunInput({
        spaceId: actor.spaceId,
        threadId,
        runId: input.runId,
        messageId: input.messageId,
        answeredByUserId: actor.userId,
        approvalEffectId: input.approvalEffectId,
        phoneReview: input.phoneReview,
        answer: input.answer,
        clientNonce: input.clientNonce,
        fields: input.fields,
        username: input.username,
        remember: input.remember,
        dismiss: input.dismiss,
      })
      .catch((error: unknown) => {
        if (error instanceof AnswerTooLongError)
          throw new ClientError("BAD_REQUEST", error.message);
        throw error;
      });
    if (!answered) {
      throw new ORPCError("CONFLICT", {
        message: "This prompt is no longer awaiting an answer",
      });
    }
    if (firstBotIntroMethod) {
      deps.analytics?.capture(actor.userId, {
        name: "onboarding_opener_answered",
        opener: "intro_ask",
        method: firstBotIntroMethod,
      });
    }
    await wakeRun(deps.jobs, input.runId);
    return { ok: true as const };
  };
  return {
    threads: {
      sideChats: authed.threads.sideChats.handler(async ({ context: { actor }, input }) => {
        const { threadId } = await resolveThreadTarget(deps.prisma, actor, input);
        const chats = await deps.prisma.thread.findMany({
          where: { memberUserId: actor.userId, sideChatOfMessage: { threadId } },
          select: {
            id: true,
            sideChatOfMessageId: true,
            messages: {
              where: { role: "user" },
              orderBy: { seq: "asc" },
              take: 1,
              select: { id: true, blocks: true },
            },
          },
          orderBy: { createdAt: "asc" },
        });
        return chats.flatMap(({ id, sideChatOfMessageId, messages: [first] }) =>
          first && sideChatOfMessageId
            ? [
                {
                  id,
                  messageId: sideChatOfMessageId,
                  question:
                    storedMessageBlocks(first).find((block) => block.kind === "text")?.text ?? "",
                },
              ]
            : [],
        );
      }),
      startSideChat: authed.threads.startSideChat.handler(async ({ context: { actor }, input }) => {
        const { threadId } = await resolveThreadTarget(deps.prisma, actor, input);
        const anchor = await deps.prisma.message.findFirst({
          where: { id: input.messageId, threadId },
          select: { id: true, blocks: true },
        });
        if (!anchor || !canReadThreadBlocks(anchor.blocks, actor.userId))
          throw new IsolationError();
        const data = {
          spaceId: actor.spaceId,
          userId: actor.userId,
          memberUserId: actor.userId,
          sideChatOfMessageId: anchor.id,
        };
        if (!input.clientNonce) return deps.prisma.thread.create({ data, select: { id: true } });
        // A retry must reach the same thread for the send receipt to deduplicate it.
        const id = createHash("sha256")
          .update(JSON.stringify([threadId, actor.userId, input.clientNonce]))
          .digest("hex");
        return deps.prisma.thread.upsert({
          where: { id },
          create: { id, ...data },
          update: {},
          select: { id: true },
        });
      }),
      head: authed.threads.head.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        return threadHead(deps.prisma, target);
      }),
      get: authed.threads.get.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        return {
          ...(await threadSnapshot(deps, target, context.actor.userId)),
          ...(mobileSession(context) &&
            target.kind === "bot" &&
            target.bot.userId === context.actor.userId &&
            target.bot.conversationMode === "private" &&
            target.bot.thread?.memberUserId === context.actor.userId && {
              acceptsPhoneOrigin: true as const,
            }),
          spaceId: context.actor.spaceId,
        };
      }),
      pins: authed.threads.pins.handler(async ({ context, input }) => {
        const { threadId } = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        return listMessagePins(deps.prisma, threadId);
      }),
      createReplyPage: authed.threads.createReplyPage.handler(async ({ context, input }) => {
        const { threadId } = await resolveThreadTarget(deps.prisma, context.actor, input);
        return createReplyPage(deps, context.actor, threadId, input.messageId);
      }),
      setPin: authed.threads.setPin.handler(async ({ context, input }) => {
        const { threadId } = await resolveThreadTarget(deps.prisma, context.actor, input);
        await setMessagePin(deps.prisma, threadId, input.messageId, input.pinned);
        return { ok: true };
      }),
      cart: authed.threads.cart.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: !input.checkout,
        });
        assertShownThread(target, input.expectedThreadId);
        if (input.checkout)
          await assertCartCheckoutTarget(deps.prisma, context.actor, target, input.checkout);
        return listThreadCart(deps.prisma, target.threadId);
      }),
      addCartItem: authed.threads.addCartItem.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        assertShownThread(target, input.expectedThreadId);
        await addThreadCartItem(deps.prisma, target.threadId, input);
        return { ok: true };
      }),
      clearCart: authed.threads.clearCart.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        assertShownThread(target, input.expectedThreadId);
        await clearThreadCart(deps.prisma, target.threadId, input.only);
        return { ok: true };
      }),
      messages: authed.threads.messages.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        return loadMessagePage(
          deps.prisma,
          target.threadId,
          input.before,
          THREAD_MESSAGE_PAGE_SIZE,
          input.around,
          input.includePeerRuns,
          input.includePeerReceipts,
        );
      }),
      exportMarkdown: authed.threads.exportMarkdown.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        return exportChat(deps.prisma, context.actor.spaceId, target, context.signal);
      }),
      subscribe: authed.threads.subscribe.handler(async function* ({ context, input }) {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const classifyRun = createThreadRunClassifier(deps.prisma);
        const baseStillAuthorized = context.stillAuthorized;
        const stillAuthorized =
          target.kind === "bot"
            ? async () => {
                if (baseStillAuthorized && !(await baseStillAuthorized())) return false;
                return runAsTenant(context.actor, () =>
                  canViewBot(deps.prisma, context.actor, target.botId),
                );
              }
            : baseStillAuthorized;
        // Filter before the event becomes a frame. A dropped peer or background event still
        // re-checks the session, and it must not restart the silence window.
        const events = withHeartbeats(
          { ...context, stillAuthorized },
          (signal) => deps.events.follow(target.threadId, input.cursor, signal),
          async (event) => {
            if (!canReadThreadBlocks(event.payload.blocks, context.actor.userId)) return false;
            switch (await classifyRun(event.runId)) {
              case "peer":
                return shouldForwardPeerThreadEvent(event);
              case "background":
                return shouldForwardBackgroundThreadEvent(event);
              case "ordinary":
                return true;
            }
          },
        );
        for await (const event of events) {
          if (event === HEARTBEAT) {
            yield {
              id: "heartbeat",
              spaceId: context.actor.spaceId,
              threadId: target.threadId,
              // A bot thread's id is not the bot. Groups have no single bot, so the thread id stands in.
              botId: target.kind === "bot" ? target.botId : target.threadId,
              seq: 0,
              type: "heartbeat",
              createdAt: new Date().toISOString(),
              payload: {},
            };
            continue;
          }
          if (
            Array.isArray(event.payload.blocks) &&
            event.payload.blocks.some((block) => block?.approvalEffectId)
          ) {
            const blocks = [...event.payload.blocks];
            await runAsTenant(context.actor, () =>
              showPhoneApprovals(
                deps.prisma,
                [{ threadId: target.threadId, runId: event.runId, blocks }],
                context.actor,
              ),
            );
            yield { ...event, payload: { ...event.payload, blocks } };
          } else yield event;
        }
      }),
      send: authed.threads.send.handler(async ({ context, input }) => {
        const { deviceToken, ...message } = input;
        const originPhone = await sendingPhone(deps.prisma, context, message, deviceToken);
        return send(
          context.actor,
          { ...message, originPhone },
          undefined,
          originatingSession(context, message.nativeCalendarDeviceKey),
        );
      }),
      nativeCalendarPending: authed.threads.nativeCalendarPending.handler(({ context, input }) => {
        const device = calendarDevice(context, input.deviceKey);
        return device ? pendingNativeCalendar(deps.prisma, device, input.botId) : [];
      }),
      nativeCalendarClaim: authed.threads.nativeCalendarClaim.handler(({ context, input }) => {
        const device = calendarDevice(context, input.deviceKey);
        return device ? claimNativeCalendar(deps.prisma, device, input) : null;
      }),
      nativeCalendarResult: authed.threads.nativeCalendarResult.handler(
        async ({ context, input }) => {
          const device = calendarDevice(context, input.deviceKey);
          return {
            accepted: device
              ? await finishNativeCalendar(deps, device, input, input.response)
              : false,
          };
        },
      ),
      sendWithRoutines: authed.threads.sendWithRoutines.handler(async ({ context, input }) => {
        const { actor } = context;
        // The same checks as routines/testRun, all before anything is written.
        const targets = await Promise.all(
          [...new Set(input.routineIds)].map((routineId) =>
            routineTestTarget(deps.prisma, repos, actor, routineId),
          ),
        );
        const skillRecords = await agentSkills.listWithContent(actor);
        const routines = await Promise.all(
          targets.map(async (target) => ({
            target,
            instructions: await manualRoutineInstructions(deps.prisma, actor, target, skillRecords),
            nonce: routineTestRunNonce(
              actor,
              `routine-mention:${input.clientNonce}:${target.routine.id}`,
            ),
          })),
        );
        const nonces = routines.map((routine) => routine.nonce);
        const savedRuns = (db: Pick<Prisma.TransactionClient, "run">) =>
          db.run.findMany({
            where: { spaceId: actor.spaceId, userId: actor.userId, clientNonce: { in: nonces } },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: { id: true },
          });
        const startRoutines = async (tx: Prisma.TransactionClient) => {
          // Any saved run means this submission was accepted; it is replayed, never extended. A
          // run another request commits after this lookup fails the insert below the same way.
          if ((await savedRuns(tx)).length) throw new SavedSubmission();
          const runs = [];
          for (const routine of routines) {
            runs.push(
              await createRoutineTestRun(
                tx,
                actor,
                routine.target,
                routine.instructions,
                routine.nonce,
              ),
            );
          }
          return runs;
        };
        let sent: Awaited<ReturnType<typeof send>> | undefined;
        try {
          if (sendHasContent(input)) {
            // A saved message for this nonce is replayed before any of this runs.
            sent = await send(
              actor,
              input,
              startRoutines,
              originatingSession(context, input.nativeCalendarDeviceKey),
            );
          } else {
            // Only the routines: they all commit or none does.
            const started = await withTransactionRetry(() =>
              deps.prisma.$transaction(startRoutines),
            );
            for (const run of started) {
              await wakeRun(deps.jobs, run.id);
            }
          }
        } catch (error) {
          // A concurrent retry that saved the same runs first wins on the unique key.
          const replay =
            error instanceof SavedSubmission ||
            (isUniqueViolation(error) && (await savedRuns(deps.prisma)).length > 0);
          if (!replay) throw error;
        }
        return {
          routineRunIds: (await savedRuns(deps.prisma)).map((run) => run.id),
          send: sent,
        };
      }),
      react: authed.threads.react.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        // Without a model or while teaching, the reaction is still saved; it just starts no turn.
        const mayStartTurn =
          (!(await modelSetup(deps, context.actor)).needsModel ||
            (await botsRunOwnModels(deps, context.actor, [
              await reactedBotId(target, input.messageId),
            ]))) &&
          (target.kind !== "bot" ||
            !(await teachingHoldsChat(deps.prisma, context.actor, target.botId)));
        const result = await reactToThreadMessage(
          deps,
          context.actor,
          target,
          { ...input, mayStartTurn },
          takeoverReleaser(deps, context.actor, target),
        );
        if (result.eventSeq != null) {
          await deps.events.notify(target.threadId, result.eventSeq);
        }
        return { ok: true as const, runIds: result.runIds };
      }),
      skipImage: authed.threads.skipImage.handler(async ({ context, input }) => {
        const { actor } = context;
        const target = await resolveThreadTarget(deps.prisma, actor, input);
        await skipThreadImage(deps, actor, target, input);
        return { ok: true as const };
      }),
      stop: authed.threads.stop.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await stopThreadRuns(deps, context.actor, target);
        return { ok: true as const };
      }),
      retry: authed.threads.retry.handler(async ({ context, input }) => {
        const { actor } = context;
        const target = await resolveThreadTarget(deps.prisma, actor, input);
        return retryThreadRun(deps, actor, target, input.runId);
      }),
      stopHelper: authed.threads.stopHelper.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await stopThreadRuns(deps, context.actor, target, input.messageId);
        return { ok: true as const };
      }),
      clear: authed.threads.clear.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const contextBotId = target.kind === "bot" ? target.botId : target.memberBotIds[0];
        if (!contextBotId) throw new IsolationError();
        const memberUserId =
          target.kind === "bot" && target.bot.thread?.memberUserId
            ? target.bot.thread.memberUserId
            : undefined;
        // Clearing a shared bot thread erases history for everyone; require edit permission.
        if (target.kind === "bot" && !memberUserId) {
          await assertEditableBotInSpace(deps.prisma, context.actor, target.botId);
        }
        const { cancelledRunIds, historyCompactionGeneration, removedStorageKeys } =
          await deps.events.clearThread({
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId: contextBotId,
            ...(target.kind === "group" ? { groupId: target.groupId } : {}),
            ...(memberUserId ? { memberUserId } : {}),
          });
        await Promise.all(
          cancelledRunIds.map((runId) => deps.jobs.cancel(runJobKey(runId)).catch(() => undefined)),
        );
        const removal = createAdapterContext(
          context.actor,
          contextBotId,
          `thread-clear:${target.threadId}`,
        );
        await Promise.all(
          removedStorageKeys.map((storageKey) =>
            deps.artifacts.remove(storageKey, removal).catch(() => undefined),
          ),
        );
        // Semantic history is kept per bot, not per chat, and a private chat never adds to it.
        if (!memberUserId)
          await purgeClearedThreadMemory(deps, context.actor, target, historyCompactionGeneration);
        return { ok: true as const };
      }),
      followUp: authed.threads.followUp.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        assertShownThread(target, input.expectedThreadId);
        if (target.kind === "bot") {
          await assertTeachingSendAllowed(deps.prisma, context.actor, target.botId);
          const sent = await deps.events.sendUserMessage({
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            userId: context.actor.userId,
            authorUserId: context.actor.userId,
            blocks: [{ kind: "text", text: input.text }],
            prompt: input.text,
            trigger: "follow_up",
            clientNonce: input.clientNonce,
          });
          if (sent.taskId && sent.runId) {
            await wakeRun(deps.jobs, sent.runId);
          }
          return { ok: true as const };
        }
        const committed = await deps.prisma.$transaction(async (tx) => {
          if (input.clientNonce) {
            const existing = await tx.message.findUnique({
              where: {
                threadId_clientNonce: { threadId: target.threadId, clientNonce: input.clientNonce },
              },
            });
            if (existing) return null;
          }
          await lockSpaceGroup(tx, context.actor, target.groupId);
          const group = await tx.chatGroup.findFirst({
            where: {
              id: target.groupId,
              archivedAt: null,
              thread: { id: target.threadId },
            },
            include: { members: { orderBy: [{ createdAt: "asc" }, { botId: "asc" }] } },
          });
          const botId = group?.members[0]?.botId;
          if (!botId) throw new IsolationError();
          const blocks = [{ kind: "text" as const, text: input.text }];
          const message = await createThreadMessageInTransaction(tx, {
            threadId: target.threadId,
            role: "user",
            authorUserId: context.actor.userId,
            blocks,
            clientNonce: input.clientNonce,
          });
          const author = await loadMessageAuthor(tx, context.actor.userId);
          const active = await tx.run.findFirst({
            where: {
              threadId: target.threadId,
              botId,
              status: { in: [...QUEUE_HOLDING_RUN_STATUSES] },
            },
            select: { id: true, userId: true },
          });
          let run: { id: string } | null = null;
          // Another person's message waits for a run of its own, which acts with their
          // accounts, rather than joining the one under way.
          const ownRunId = active?.userId === context.actor.userId ? active.id : null;
          if (!active) {
            const task = await tx.task.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId: target.threadId,
                userId: context.actor.userId,
                prompt: input.text,
                status: "queued",
              },
            });
            run = await tx.run.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId: target.threadId,
                taskId: task.id,
                userId: context.actor.userId,
                status: "queued",
                trigger: "follow_up",
                sourceMessageId: message.id,
              },
              select: { id: true },
            });
            await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
          } else {
            await tx.steeringMessage.create({
              data: { messageId: message.id, botId, userId: context.actor.userId, runId: ownRunId },
            });
            if (ownRunId) {
              await tx.message.update({ where: { id: message.id }, data: { runId: ownRunId } });
            }
          }
          const event = await appendEventInTransaction(tx, {
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId,
            type: "thread.message.created",
            runId: run?.id ?? ownRunId ?? undefined,
            payload: { messageId: message.id, role: "user", blocks, author },
          });
          await touchGroupUpdatedAt(tx, target.groupId);
          return { runId: run?.id, eventSeq: event.seq, message };
        }, THREAD_LOCK_TRANSACTION_OPTIONS);
        if (committed) {
          deps.analytics?.capture(
            context.actor.userId,
            { name: "message_sent", trigger: "follow_up" },
            { id: committed.message.id, at: committed.message.createdAt },
          );
          await deps.events.notify(target.threadId, committed.eventSeq);
          if (committed.runId) {
            await wakeRun(deps.jobs, committed.runId);
          }
        }
        return { ok: true as const };
      }),
      answerCall: callsEnabled.threads.answerCall.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind !== "bot") throw new IsolationError();
        const answered = await settleCallRequest(deps, {
          threadId: target.threadId,
          callId: input.callId,
          userId: context.actor.userId,
          from: ["ringing"],
          status: "answered",
          answerKey: input.answerKey,
        });
        if (answered?.status !== "answered")
          throw new ORPCError("CONFLICT", { message: "This call is no longer ringing." });
        return {
          opening: answered.opening,
          reason: answered.reason,
          answerKey: answered.answerKey,
        };
      }),
      confirmCallAnswer: callsEnabled.threads.confirmCallAnswer.handler(
        async ({ context, input }) => {
          const target = await resolveThreadTarget(deps.prisma, context.actor, input);
          if (target.kind !== "bot") throw new IsolationError();
          const confirmed = await settleCallRequest(deps, {
            threadId: target.threadId,
            callId: input.callId,
            userId: context.actor.userId,
            from: ["answered"],
            confirmAnswerKey: input.answerKey,
          });
          if (!confirmed) throw new ORPCError("CONFLICT", { message: "This call has ended." });
          return { ok: true as const };
        },
      ),
      releaseCallAnswer: callsEnabled.threads.releaseCallAnswer.handler(
        async ({ context, input }) => {
          const target = await resolveThreadTarget(deps.prisma, context.actor, input);
          if (target.kind !== "bot") throw new IsolationError();
          await settleCallRequest(deps, {
            threadId: target.threadId,
            callId: input.callId,
            userId: context.actor.userId,
            from: ["answered"],
            status: "missed",
            releaseAnswerKey: input.answerKey,
          });
          return { ok: true as const };
        },
      ),
      declineCall: callsEnabled.threads.declineCall.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind !== "bot") throw new IsolationError();
        const declined = await settleCallRequest(deps, {
          threadId: target.threadId,
          callId: input.callId,
          from: ["ringing"],
          status: input.outcome,
          userId: context.actor.userId,
        });
        if (declined?.status !== input.outcome)
          throw new ORPCError("CONFLICT", { message: "This call is no longer ringing." });
        return { ok: true as const };
      }),
      endCall: callsEnabled.threads.endCall.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind !== "bot") throw new IsolationError();
        await assertTeachingSendAllowed(deps.prisma, context.actor, target.botId);
        const { botId, threadId } = target;
        // The bot's own call: its card keeps how long the user stayed on.
        await settleCallRequest(deps, {
          threadId,
          callId: input.callId,
          from: ["answered"],
          ...(input.durationSeconds === undefined
            ? {}
            : { durationSeconds: input.durationSeconds }),
        });
        const blocks = [
          {
            kind: "voice_call" as const,
            callId: input.callId,
            title: "",
            farewell: "",
            ...(input.durationSeconds === undefined
              ? {}
              : { durationSeconds: input.durationSeconds }),
          },
        ];
        const committed = await deps.prisma
          .$transaction(async (tx) => {
            // A late provider hang-up is harmless when the call never produced a
            // user utterance; do not create a phantom marker or follow-up run.
            const userUtterance = await tx.message.findFirst({
              where: {
                threadId,
                role: "user",
                clientNonce: { startsWith: `${CALL_CLIENT_NONCE_PREFIX}${input.callId}:` },
              },
              select: { id: true },
            });
            if (!userUtterance) return null;
            // The marker's deterministic nonce is the idempotency key: the unique
            // (threadId, clientNonce) index rejects a second hang-up, concurrent or not.
            const message = await createThreadMessageInTransaction(tx, {
              threadId,
              role: "bot",
              botId,
              blocks,
              clientNonce: callMarkerClientNonce(input.callId),
            });
            await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId,
              botId,
              type: "thread.message.created",
              payload: { messageId: message.id, role: "bot", blocks, callId: input.callId },
            });
            const task = await tx.task.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId,
                userId: context.actor.userId,
                prompt: HANG_UP_PROMPT,
                status: "queued",
              },
            });
            const run = await tx.run.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId,
                taskId: task.id,
                userId: context.actor.userId,
                status: "queued",
                trigger: "call_end",
                clientNonce: callClientNonce(input.callId),
              },
              select: { id: true },
            });
            const ended = await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId,
              botId,
              type: "thread.call.ended",
              runId: run.id,
              payload: {
                botId,
                threadId,
                callId: input.callId,
                title: "",
                farewell: "",
                messageId: message.id,
              },
            });
            return { runId: run.id, eventSeq: ended.seq };
          })
          .catch((error) => {
            if (!isUniqueViolation(error)) throw error;
            return null;
          });
        if (!committed) return { ok: true as const };
        await deps.events.notify(threadId, committed.eventSeq);
        await wakeRun(deps.jobs, committed.runId);
        return { ok: true as const };
      }),
      answer: authed.threads.answer.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        assertShownThread(target, input.expectedThreadId);
        return answerCard(context.actor, target.threadId, input);
      }),
      answerToolQuestion: authed.threads.answerToolQuestion.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const committed = await answerToolQuestion(deps.prisma, {
          spaceId: context.actor.spaceId,
          threadId: target.threadId,
          messageId: input.messageId,
          userId: context.actor.userId,
          action: input.action,
          values: input.values,
        });
        // The call waiting on this card hears it through the thread's events, wherever it runs.
        // The answer is saved: a missed signal only delays it to the waiting call's re-read.
        if (committed) await deps.events.notify(committed.threadId, committed.seq);
        return { ok: true as const };
      }),
      markRead: authed.threads.markRead.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const read = await markThreadRead(deps.prisma, context.actor, target, {
          displayedSeq: input.displayedSeq,
        });
        if (read.unreadAfterSeq !== null) {
          await deps.events.publishSpaceChange?.(context.actor.spaceId, "runs");
        }
        return { ok: true as const, ...read };
      }),
      markUnread: authed.threads.markUnread.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (input.messageId) {
          await markThreadUnreadFrom(deps.prisma, context.actor, target, input.messageId);
          // The read position moved back, so a waiting question past it is listed again.
          await deps.events.publishSpaceChange?.(context.actor.spaceId, "runs");
        } else {
          await setThreadUnreadState(deps.prisma, context.actor, target, true);
        }
        return { ok: true as const };
      }),
      snooze: authed.threads.snooze.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await setThreadSnooze(deps.prisma, context.actor, target, input.until);
        return { ok: true as const };
      }),
    },
    externalConversations: {
      updatePolicy: authed.externalConversations.updatePolicy.handler(
        async ({ context, input }) => {
          const { externalConversationId, previousPolicy, botId, ...policy } = input;
          return createExternalConversationRepos(deps.prisma).updatePolicy(
            context.actor,
            externalConversationId,
            policy,
            previousPolicy,
            botId,
          );
        },
      ),
      botChoices: authed.externalConversations.botChoices.handler(({ context, input }) =>
        createExternalConversationRepos(deps.prisma).botChoices(
          context.actor,
          input.externalConversationId,
        ),
      ),
      asks: authed.externalConversations.asks.handler(async ({ context, input }) => {
        const { threadId, title } = await createExternalConversationRepos(deps.prisma).ownThread(
          context.actor,
          input.externalConversationId,
        );
        return { title, messages: await loadWaitingAskMessages(deps.prisma, threadId) };
      }),
      answer: authed.externalConversations.answer.handler(async ({ context, input }) => {
        const { threadId } = await createExternalConversationRepos(deps.prisma).ownThread(
          context.actor,
          input.externalConversationId,
        );
        return answerCard(context.actor, threadId, input);
      }),
    },
  };
}
