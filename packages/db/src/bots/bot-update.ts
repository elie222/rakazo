import type { Actor } from "@rakazo/contracts";
import { displayName } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { Bot, Prisma, PrismaClient } from "../database/client.js";
import { currentDbContext, runAsSystemInTransaction } from "../database/row-security.js";
import { refuseLockedModelChange } from "../spaces/space-policy.js";
import { appendEventInTransaction, THREAD_LOCK_TRANSACTION_OPTIONS } from "../threads/events.js";
import { upsertReadStateIn } from "../threads/thread-reads.js";
import { writeBotInstructions } from "./bot-instructions.js";
import {
  assertBotIdleForModeSwitch,
  assertCanChangeLockedBot,
  ensureMemberThread,
} from "./member-threads.js";

type AppendEvent = typeof appendEventInTransaction;

/**
 * When profile labels or instructions change, write `bot.updated` in the same
 * transaction so clients can refresh after every successful write.
 * Realtime notify stays best-effort after commit.
 */
export async function commitBotUpdate(
  options: {
    prisma: PrismaClient;
    notify: (threadId: string, seq: number) => Promise<void>;
    actor?: Pick<Actor, "spaceId" | "userId">;
    spaceId: string;
    threadId: string;
    botId: string;
    data: Omit<Prisma.BotUncheckedUpdateInput, "instructions"> & { instructions?: string };
    emitBotUpdated: boolean;
    expectedInstructions?: string;
    expectedDisabledBuiltinTools?: string[];
    expectedModel?: Pick<Bot, "modelProvider" | "modelId" | "modelCredentialId" | "thinkingLevel">;
    /** Write only while these settings hold; otherwise Prisma throws P2025. */
    expectedSettings?: Partial<
      Pick<
        Bot,
        | "modelProvider"
        | "modelId"
        | "thinkingLevel"
        | "autoSpeak"
        | "voiceId"
        | "avatarSet"
        | "avatarSetPinned"
        | "color"
      >
    >;
    /**
     * Write only while the owner's default avatar set still equals this value, read
     * under FOR SHARE before the thread lock. A newer save of the default either
     * landed first (this update returns null and that save's pass owns the bot) or
     * waits for this transaction and lists its write before styling anything.
     */
    expectedUserAvatarSet?: { userId: string; botAvatarSet: string };
    instructionRestore?: { versionId: string; undo?: boolean };
    reason?: string;
    /** The caller's own mute, written in the same transaction so both land or neither does. */
    ownNotify?: { userId: string; notify: boolean };
  },
  appendEvent: AppendEvent = appendEventInTransaction,
): Promise<{
  id: string;
  name: string;
  description: string;
  color: string;
  notifyOnFinish: boolean;
  dailyCheckIns: boolean;
  conversationMode: string;
} | null> {
  const setsModel = options.data.modelProvider != null || options.data.modelId != null;
  const refuseLockedModel = (tx: Prisma.TransactionClient) =>
    setsModel
      ? refuseLockedModelChange(tx, options.spaceId, options.botId, options.data)
      : undefined;
  if (options.data.modelProvider !== undefined && options.data.modelCredentialId === undefined) {
    const current = await options.prisma.bot.findUnique({
      where: { id: options.botId },
      select: { modelProvider: true, modelId: true, modelCredentialId: true },
    });
    const after = botModelCredentialAfter(current, {
      modelProvider: options.data.modelProvider as string | null,
      modelId: (options.data.modelId ?? null) as string | null,
    });
    // Written only when it changes, so resending the model never restores an older connection.
    if (after !== (current?.modelCredentialId ?? null)) {
      options = { ...options, data: { ...options.data, modelCredentialId: after } };
    }
  }
  if (typeof options.data.name === "string") {
    options = {
      ...options,
      data: { ...options.data, name: displayName(options.data.name, "") },
    };
  }
  const where: Prisma.BotWhereUniqueInput = {
    id: options.botId,
    ...options.expectedSettings,
    ...(options.expectedModel ? { AND: options.expectedModel } : {}),
    ...(options.expectedDisabledBuiltinTools
      ? { disabledBuiltinTools: { equals: options.expectedDisabledBuiltinTools } }
      : {}),
  };
  if (
    !options.emitBotUpdated &&
    options.data.conversationMode === undefined &&
    options.data.instructions === undefined &&
    !options.instructionRestore &&
    !options.ownNotify
  ) {
    const write = (db: Pick<PrismaClient, "bot">) =>
      db.bot.update({
        where,
        data: options.data,
        select: {
          id: true,
          name: true,
          description: true,
          color: true,
          notifyOnFinish: true,
          dailyCheckIns: true,
          conversationMode: true,
        },
      });
    const { actor } = options;
    if (!actor && !setsModel) return write(options.prisma);
    return options.prisma.$transaction(async (tx) => {
      if (actor) await assertCanChangeLockedBot(tx, actor, options.botId);
      if (setsModel) await refuseLockedModel(tx);
      return write(tx);
    });
  }

  const { instructions, ...data } = options.data;
  const committed = await options.prisma.$transaction(async (tx) => {
    // The owner's share lock comes first: a timezone save holds the user row while it
    // moves routines, and a routine wake inserts a task whose foreign key waits for the
    // thread, so thread → user closes a cycle user → routines → thread around this write.
    if (options.expectedUserAvatarSet) {
      const [owner] = await tx.$queryRaw<Array<{ botAvatarSet: string | null }>>`
        SELECT "botAvatarSet" FROM "user" WHERE id = ${options.expectedUserAvatarSet.userId} FOR SHARE`;
      if (owner?.botAvatarSet !== options.expectedUserAvatarSet.botAvatarSet) return null;
    }
    // Event appends also lock the thread; all writers take threads (in stable id order) before
    // the bot row. Locking every chat thread of this bot (its shared chat plus members' private
    // chats) lets bot.updated reach every member subscribed to a private chat as well.
    const forAllBotThreads = <T>(fn: () => Promise<T>) =>
      currentDbContext()?.kind === "tenant"
        ? runAsSystemInTransaction(tx, "bot.updated fanout to bot threads", fn)
        : fn();
    const lockedThreads = await forAllBotThreads(
      () =>
        tx.$queryRaw<Array<{ id: string; nextMessageSeq: number }>>`
        SELECT id, "nextMessageSeq" FROM threads
        WHERE "spaceId" = ${options.spaceId}
          AND (id = ${options.threadId} OR "botId" = ${options.botId} OR "memberBotId" = ${options.botId})
        ORDER BY id ASC
        FOR UPDATE`,
    );
    const targetThreadIds =
      Array.isArray(lockedThreads) && lockedThreads.length > 0
        ? [...new Set(lockedThreads.map((row) => row.id))]
        : [options.threadId];
    if (options.actor)
      await assertCanChangeLockedBot(
        tx,
        options.actor,
        options.botId,
        data.conversationMode !== undefined,
      );
    if (data.conversationMode !== undefined) await assertBotIdleForModeSwitch(tx, options.botId);
    await refuseLockedModel(tx);
    if (typeof instructions === "string" || options.instructionRestore) {
      await writeBotInstructions(tx, {
        botId: options.botId,
        instructions,
        reason: options.instructionRestore ? "Restore" : (options.reason ?? "Manual edit"),
        expectedInstructions: options.expectedInstructions,
        ...options.instructionRestore,
      });
    }
    const previousMode =
      data.conversationMode !== undefined && options.actor
        ? (
            await tx.bot.findUnique({
              where: { id: options.botId },
              select: { conversationMode: true },
            })
          )?.conversationMode
        : undefined;
    const { userId: ownerId, ...updated } = await tx.bot.update({
      where,
      data,
      select: {
        id: true,
        name: true,
        description: true,
        userId: true,
        color: true,
        notifyOnFinish: true,
        dailyCheckIns: true,
        conversationMode: true,
      },
    });
    if (options.ownNotify) {
      // A private bot keeps each member's mute on their own chat, whatever thread the profile
      // edit came from; switching to private creates that chat if it is not there yet.
      const muteThreadId =
        updated.conversationMode === "private"
          ? await ensureMemberThread(tx, {
              spaceId: options.spaceId,
              userId: options.ownNotify.userId,
              botId: options.botId,
            })
          : options.threadId;
      // The chat's own sequence: a just-created private chat starts at zero, not the shared
      // chat's position.
      const muteThread = await tx.thread.findUnique({
        where: { id: muteThreadId },
        select: { nextMessageSeq: true },
      });
      await upsertReadStateIn(
        tx,
        { threadId: muteThreadId, spaceId: options.spaceId, userId: options.ownNotify.userId },
        { muted: !options.ownNotify.notify },
        { nextMessageSeq: muteThread?.nextMessageSeq ?? 0 },
      );
    }
    // A mode change moves the chat, so the member's explicit choice goes with it.
    if (
      options.actor &&
      !options.ownNotify &&
      previousMode !== undefined &&
      previousMode !== updated.conversationMode
    ) {
      const actor = options.actor.userId;
      const fromThreadId =
        previousMode === "private"
          ? (
              await tx.thread.findUnique({
                where: {
                  memberBotId_memberUserId: { memberBotId: options.botId, memberUserId: actor },
                },
                select: { id: true },
              })
            )?.id
          : options.threadId;
      const toThreadId =
        updated.conversationMode === "private"
          ? await ensureMemberThread(tx, {
              spaceId: options.spaceId,
              userId: actor,
              botId: options.botId,
            })
          : options.threadId;
      const chosen =
        fromThreadId && fromThreadId !== toThreadId
          ? await tx.threadRead.findFirst({
              where: { threadId: fromThreadId, userId: actor },
              select: { muted: true },
            })
          : undefined;
      if (chosen?.muted !== null && chosen?.muted !== undefined) {
        const toThread = await tx.thread.findUnique({
          where: { id: toThreadId },
          select: { nextMessageSeq: true },
        });
        await upsertReadStateIn(
          tx,
          { threadId: toThreadId, spaceId: options.spaceId, userId: actor },
          { muted: chosen.muted },
          { nextMessageSeq: toThread?.nextMessageSeq ?? 0 },
        );
      }
    }
    // A shared bot's chat reaches only its owner's chat app, so members' links end with their
    // private chats.
    if (data.conversationMode === "shared") {
      const members = { botId: options.botId, userId: { not: ownerId } };
      await tx.messagingLinkCode.deleteMany({ where: members });
      await tx.messagingIdentity.deleteMany({ where: members });
    }
    const notified = await forAllBotThreads(async () => {
      const results: Array<{ threadId: string; seq: number }> = [];
      for (const threadId of targetThreadIds) {
        const event = await appendEvent(tx, {
          spaceId: options.spaceId,
          threadId,
          botId: options.botId,
          type: "bot.updated",
          payload: {
            botId: updated.id,
            name: updated.name,
            description: updated.description,
          },
        });
        results.push({ threadId, seq: event.seq });
      }
      return results;
    });
    return { updated, notified };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  if (!committed) return null;
  await Promise.all(
    committed.notified.map(({ threadId, seq }) =>
      options.notify(threadId, seq).catch((error) => {
        getLogger().error("bot.updated realtime notification", error);
      }),
    ),
  );
  return committed.updated;
}

/**
 * The connection a bot's model keeps after a write: the one it names, else the saved one while
 * the model stays the same. A new model drops it.
 */
export function botModelCredentialAfter(
  current: {
    modelProvider: string | null;
    modelId: string | null;
    modelCredentialId: string | null;
  } | null,
  next: { modelProvider: string | null; modelId: string | null; modelCredentialId?: string | null },
): string | null {
  if (next.modelCredentialId !== undefined) return next.modelCredentialId;
  return current?.modelProvider === next.modelProvider && current.modelId === next.modelId
    ? current.modelCredentialId
    : null;
}

export function botProfileLabelsChanged(input: {
  name?: unknown;
  description?: unknown;
  color?: unknown;
  avatarSet?: unknown;
}): boolean {
  return (
    input.name !== undefined ||
    input.description !== undefined ||
    input.color !== undefined ||
    input.avatarSet !== undefined
  );
}
