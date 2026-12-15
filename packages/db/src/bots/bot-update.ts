import type { Actor } from "@rakazo/contracts";
import { ClientError, displayName } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { Bot, Prisma, PrismaClient } from "../database/client.js";
import { currentDbContext, runAsSystemInTransaction } from "../database/row-security.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { lockSpacePolicy, refuseLockedModelChange } from "../spaces/space-policy.js";
import { appendEventInTransaction, THREAD_LOCK_TRANSACTION_OPTIONS } from "../threads/events.js";
import { writeBotInstructions } from "./bot-instructions.js";
import { assertBotIdleForModeSwitch, assertCanChangeLockedBot } from "./member-threads.js";

export type ValidatedCliConnection = {
  userId: string;
  id: string;
  secretId: string;
  catalogHash: string;
};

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
    /**
     * Runs in a mode switch's transaction; what it returns runs once the switch has committed.
     */
    onModeSwitch?: (tx: Prisma.TransactionClient) => Promise<(() => Promise<void>) | undefined>;
  },
  appendEvent: AppendEvent = appendEventInTransaction,
): Promise<{ id: string; name: string; description: string } | null> {
  const setsModel = options.data.modelProvider != null || options.data.modelId != null;
  const checkModel = async (tx: Prisma.TransactionClient) => {
    if (setsModel) await refuseLockedModelChange(tx, options.spaceId, options.botId, options.data);
    else if (options.data.modelProvider === null) await lockSpacePolicy(tx, options.spaceId);
    const checked = options.validatedCli;
    if (checked) {
      // A serializable reconnect may already have read the old pins. Write a row version
      // so that it retries that read, without changing the connection's preference order.
      const matched = await tx.$executeRaw`UPDATE user_model_credentials SET "secretId" = "secretId"
        WHERE id = ${checked.id} AND "userId" = ${checked.userId} AND "secretId" = ${checked.secretId}`;
      // Refresh replaces the catalog in place. Lock the validated version through the bot write.
      const catalog = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM secrets
        WHERE id = ${checked.secretId} AND "userId" = ${checked.userId} AND "spaceId" IS NULL
          AND encode(sha256(convert_to(ciphertext, 'UTF8')), 'hex') = ${checked.catalogHash}
        FOR SHARE`;
      if (!matched || !catalog.length)
        throw new ClientError("CONFLICT", "Model credentials changed; retry.");
    }
    const provider = options.data.modelProvider;
    if (provider === null || typeof provider === "string")
      await options.checkInboundModel?.(tx, options, provider);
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
    !options.emitBotUpdated &&
    options.data.conversationMode === undefined &&
    options.data.instructions === undefined &&
    !options.instructionRestore
  ) {
    const write = (db: Pick<PrismaClient, "bot">) =>
      db.bot.update({
        where,
        data: options.data,
        select: { id: true, name: true, description: true },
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
        tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM threads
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
    const { userId: ownerId, ...updated } = await tx.bot.update({
      where,
      data,
      select: { id: true, name: true, description: true, userId: true },
    });
    // Read the new mode and any simultaneous model change inside this transaction.
    if (data.conversationMode === "private")
      await options.checkInboundModel?.(tx, options, undefined);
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
