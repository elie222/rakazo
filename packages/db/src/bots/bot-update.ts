import type { Actor } from "@rakazo/contracts";
import { ClientError, displayName } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { personalOrganizationSlug } from "../account/bootstrap-user.js";
import type { Bot, Prisma, PrismaClient } from "../database/client.js";
import { currentDbContext, runAsSystemInTransaction } from "../database/row-security.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import type { ValidatedCliConnection } from "../models/model-credentials.js";
import { lockValidatedCliConnection } from "../models/model-credentials.js";
import { lockSpacePolicy, refuseLockedModelChange } from "../spaces/space-policy.js";
import { appendEventInTransaction, THREAD_LOCK_TRANSACTION_OPTIONS } from "../threads/events.js";
import { upsertReadStateIn } from "../threads/thread-reads.js";
import { writeBotInstructions } from "./bot-instructions.js";
import { botSettingsLock } from "./bot-locks.js";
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
    isPrimary?: boolean;
    proactiveEnabled?: boolean;
    emitBotUpdated: boolean;
    checkInboundModel?: (
      tx: Prisma.TransactionClient,
      bot: { spaceId: string; botId: string },
      provider: string | null | undefined,
    ) => Promise<void>;
    validatedCli?: ValidatedCliConnection;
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
    /**
     * Runs in a mode switch's transaction; what it returns runs once the switch has committed.
     */
    onModeSwitch?: (tx: Prisma.TransactionClient) => Promise<(() => Promise<void>) | undefined>;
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
  const checkModel = async (tx: Prisma.TransactionClient) => {
    if (setsModel) await refuseLockedModelChange(tx, options.spaceId, options.botId, options.data);
    else if (options.data.modelProvider === null) await lockSpacePolicy(tx, options.spaceId);
    const provider = options.data.modelProvider;
    if (provider === null || typeof provider === "string")
      await options.checkInboundModel?.(tx, options, provider);
    if (options.validatedCli) await lockValidatedCliConnection(tx, options.validatedCli);
  };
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
  // Main model saves also run serializably. Recheck inheritance against the
  // winning save if the two transactions read each other's old settings.
  const transaction = <T>(
    run: (tx: Prisma.TransactionClient) => Promise<T>,
    settings?: { timeout: number },
  ) =>
    options.checkInboundModel &&
    (options.data.modelProvider !== undefined || options.data.conversationMode === "private")
      ? withTransactionRetry(() =>
          options.prisma.$transaction(run, { ...settings, isolationLevel: "Serializable" }),
        )
      : options.prisma.$transaction(run, settings);
  const where: Prisma.BotWhereUniqueInput = {
    id: options.botId,
    ...options.expectedSettings,
    ...(options.expectedModel ? { AND: options.expectedModel } : {}),
    ...(options.expectedDisabledBuiltinTools
      ? { disabledBuiltinTools: { equals: options.expectedDisabledBuiltinTools } }
      : {}),
  };
  if (
    options.isPrimary === undefined &&
    options.proactiveEnabled === undefined &&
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
    if (!actor && !setsModel && options.data.modelProvider === undefined)
      return write(options.prisma);
    return transaction(async (tx) => {
      if (actor) await assertCanChangeLockedBot(tx, actor, options.botId);
      await checkModel(tx);
      return write(tx);
    });
  }

  const { instructions, ...data } = options.data;
  const committed = await transaction(async (tx) => {
    // A member's mute write takes the same lock, so neither can move a choice onto a chat the
    // other is about to hide.
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${botSettingsLock(options.botId)}, 0))::text AS "lock"`;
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
    if (options.isPrimary !== undefined || options.proactiveEnabled !== undefined) {
      const userId = options.actor?.userId;
      if (
        !userId ||
        data.conversationMode !== undefined ||
        (options.isPrimary !== undefined && options.proactiveEnabled !== undefined)
      )
        throw new ClientError("BAD_REQUEST", "Change one assistant setting at a time.");
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`primary:${userId}`}, 0))::text`;
    }
    if (options.actor)
      await assertCanChangeLockedBot(
        tx,
        options.actor,
        options.botId,
        data.conversationMode !== undefined,
      );
    if (options.isPrimary !== undefined || options.proactiveEnabled !== undefined) {
      const userId = options.actor!.userId;
      const primary = await tx.bot.findFirst({
        where: {
          id: options.botId,
          spaceId: options.spaceId,
          userId,
          archivedAt: null,
          conversationMode: "private",
          space: {
            isDefault: true,
            createdByUserId: userId,
            organization: { slug: personalOrganizationSlug(userId) },
          },
        },
        select: { primaryForUserId: true },
      });
      if (!primary || (!options.isPrimary && primary.primaryForUserId !== userId))
        throw new ClientError(
          "CONFLICT",
          "Choose a private primary bot in your personal space first.",
        );
      if (options.isPrimary !== undefined) {
        if (options.isPrimary)
          await tx.bot.updateMany({
            where: {
              primaryForUserId: userId,
              spaceId: options.spaceId,
              id: { not: options.botId },
            },
            data: clearedPrimaryBot,
          });
        data.primaryForUserId = options.isPrimary ? userId : null;
        if (!options.isPrimary || primary.primaryForUserId !== userId)
          data.proactiveEnabled = false;
      } else data.proactiveEnabled = options.proactiveEnabled;
    }
    if (data.conversationMode === "shared") {
      Object.assign(data, clearedPrimaryBot);
    }
    let afterModeSwitch: (() => Promise<void>) | undefined;
    if (data.conversationMode !== undefined) {
      await assertBotIdleForModeSwitch(tx, options.botId);
      afterModeSwitch = await options.onModeSwitch?.(tx);
    }
    await checkModel(tx);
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
    // Read the new mode and any simultaneous model change inside this transaction.
    if (data.conversationMode === "private")
      await options.checkInboundModel?.(tx, options, undefined);
    // The bot's shared chat, which options.threadId may not be: a private bot's own chat is the
    // caller's member thread, so a switch to shared must write and migrate onto this one.
    const sharedChatId = async () =>
      (await tx.thread.findUnique({ where: { botId: options.botId }, select: { id: true } }))?.id ??
      options.threadId;
    const chatFor = async (mode: string, userId: string) =>
      mode === "private"
        ? ensureMemberThread(tx, { spaceId: options.spaceId, userId, botId: options.botId })
        : sharedChatId();
    const writeMute = async (threadId: string, userId: string, muted: boolean) => {
      // The chat's own sequence: a just-created private chat starts at zero, not the shared
      // chat's position.
      const thread = await tx.thread.findUnique({
        where: { id: threadId },
        select: { nextMessageSeq: true },
      });
      await upsertReadStateIn(
        tx,
        { threadId, spaceId: options.spaceId, userId },
        { muted },
        { nextMessageSeq: thread?.nextMessageSeq ?? 0 },
      );
    };
    // A mode change moves every member's explicit choice to the chat the new mode uses. The
    // editor's identity cannot see teammates' read rows, so the copy runs across the bot's chats.
    if (options.actor && previousMode !== undefined && previousMode !== updated.conversationMode) {
      await forAllBotThreads(async () => {
        const choices =
          previousMode === "private"
            ? await tx.threadRead.findMany({
                where: {
                  thread: { memberBotId: options.botId },
                  muted: { not: null },
                  ...(options.ownNotify ? { userId: { not: options.ownNotify.userId } } : {}),
                },
                select: { userId: true, muted: true },
              })
            : await tx.threadRead.findMany({
                where: {
                  threadId: await sharedChatId(),
                  muted: { not: null },
                  ...(options.ownNotify ? { userId: { not: options.ownNotify.userId } } : {}),
                },
                select: { userId: true, muted: true },
              });
        for (const choice of choices) {
          if (choice.muted === null) continue;
          const target = await chatFor(updated.conversationMode, choice.userId);
          await writeMute(target, choice.userId, choice.muted);
        }
      });
    }
    if (options.ownNotify) {
      // A private bot keeps each member's mute on their own chat, whatever thread the profile
      // edit came from; switching to private creates that chat if it is not there yet.
      const muteThreadId = await chatFor(updated.conversationMode, options.ownNotify.userId);
      await writeMute(muteThreadId, options.ownNotify.userId, !options.ownNotify.notify);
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
    return { updated, notified, afterModeSwitch };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  if (!committed) return null;
  await Promise.all(
    committed.notified.map(({ threadId, seq }) =>
      options.notify(threadId, seq).catch((error) => {
        getLogger().error("bot.updated realtime notification", error);
      }),
    ),
  );
  // Member computers go after the chats have moved, so a slow teardown never holds them back.
  await committed.afterModeSwitch?.();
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

export const clearedPrimaryBot = { primaryForUserId: null, proactiveEnabled: false } as const;
