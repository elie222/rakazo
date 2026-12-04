import type { Actor } from "@rakazo/contracts";
import { displayName } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { Bot, Prisma, PrismaClient } from "../database/client.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { appendEventInTransaction, THREAD_LOCK_TRANSACTION_OPTIONS } from "../threads/events.js";
import { writeBotInstructions } from "./bot-instructions.js";
import { findOrCreateBotSectionInTx } from "./bot-sections.js";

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
    spaceId: string;
    threadId: string;
    botId: string;
    data: Omit<Prisma.BotUncheckedUpdateInput, "instructions"> & { instructions?: string };
    emitBotUpdated: boolean;
    expectedInstructions?: string;
    expectedDisabledBuiltinTools?: string[];
    /** Write only while these settings hold; otherwise Prisma throws P2025. */
    expectedSettings?: Partial<
      Pick<
        Bot,
        "modelProvider" | "modelId" | "thinkingLevel" | "autoSpeak" | "voiceId" | "avatarSetPinned"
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
    /** Runs inside the transaction before taking the thread lock, to hold group and bot locks in canonical order. */
    guard?: (tx: Prisma.TransactionClient) => Promise<void>;
    /** Move the bot into the Space's section with this name, created if missing, in this transaction. */
    section?: { actor: Pick<Actor, "userId" | "spaceId">; name: string };
  },
  appendEvent: AppendEvent = appendEventInTransaction,
): Promise<{ id: string; name: string; description: string } | null> {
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
    ...(options.expectedDisabledBuiltinTools
      ? { disabledBuiltinTools: { equals: options.expectedDisabledBuiltinTools } }
      : {}),
  };
  if (
    !options.emitBotUpdated &&
    options.data.instructions === undefined &&
    !options.instructionRestore &&
    !options.guard &&
    !options.section
  ) {
    return options.prisma.bot.update({
      where,
      data: options.data,
      select: { id: true, name: true, description: true },
    });
  }

  const { instructions, ...data } = options.data;
  const committed = await withTransactionRetry(() =>
    options.prisma.$transaction(async (tx) => {
      // The Space lock precedes every other lock here (spaces -> chat_groups -> user -> bots).
      const named = options.section
        ? await findOrCreateBotSectionInTx(tx, options.section.actor, {
            botId: options.botId,
            name: options.section.name,
          })
        : undefined;
      // The owner's share lock comes first: a timezone save holds the user row while it
      // moves routines, and a routine wake inserts a task whose foreign key waits for the
      // thread, so thread → user closes a cycle user → routines → thread around this write.
      if (options.expectedUserAvatarSet) {
        const [owner] = await tx.$queryRaw<Array<{ botAvatarSet: string | null }>>`
          SELECT "botAvatarSet" FROM "user" WHERE id = ${options.expectedUserAvatarSet.userId} FOR SHARE`;
        if (owner?.botAvatarSet !== options.expectedUserAvatarSet.botAvatarSet) return null;
      }
      // Take group/bot locks before the thread lock (canonical order: groups -> bots -> threads).
      if (options.guard) {
        await options.guard(tx);
      } else {
        await tx.$queryRaw`SELECT id FROM "bots" WHERE id = ${options.botId} FOR NO KEY UPDATE`;
      }
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${options.threadId} FOR UPDATE`;
      if (typeof instructions === "string" || options.instructionRestore) {
        await writeBotInstructions(tx, {
          botId: options.botId,
          instructions,
          reason: options.instructionRestore ? "Restore" : (options.reason ?? "Manual edit"),
          expectedInstructions: options.expectedInstructions,
          ...options.instructionRestore,
        });
      }
      const updated = await tx.bot.update({
        where,
        data: { ...data, ...(named ? { sectionId: named.section.id } : {}) },
        select: { id: true, name: true, description: true },
      });
      if (!options.emitBotUpdated) return { updated, seq: undefined as number | undefined };
      const event = await appendEvent(tx, {
        spaceId: options.spaceId,
        threadId: options.threadId,
        botId: options.botId,
        type: "bot.updated",
        payload: {
          botId: updated.id,
          name: updated.name,
          description: updated.description,
        },
      });
      return { updated, seq: event.seq };
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );

  if (!committed) return null;
  if (committed.seq !== undefined) {
    await options.notify(options.threadId, committed.seq).catch((error) => {
      getLogger().error("bot.updated realtime notification", error);
    });
  }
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
