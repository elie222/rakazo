import { randomUUID } from "node:crypto";
import { BOT_INSTRUCTIONS_MAX_LENGTH, InstructionVersionSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { recordContentRevision } from "../revisions/content-revisions.js";

type InstructionVersion = { id: string; instructions: string; reason: string; createdAt: string };

/** Reads unlimited bot instruction history from content_revisions for a set of bots. */
export async function loadBotInstructionHistories(
  prisma: Partial<Pick<PrismaClient, "contentRevision">>,
  bots: Array<{ id: string; spaceId: string; userId: string }>,
): Promise<Map<string, InstructionVersion[]>> {
  const byBot = new Map<string, InstructionVersion[]>();
  if (!bots.length || !prisma.contentRevision?.findMany) return byBot;
  const botMeta = new Map(bots.map((bot) => [bot.id, bot]));
  const rows = await prisma.contentRevision.findMany({
    where: {
      targetKind: "bot_instructions",
      targetId: { in: bots.map((bot) => bot.id) },
    },
    orderBy: { revision: "desc" },
    select: {
      id: true,
      targetId: true,
      spaceId: true,
      userId: true,
      content: true,
      reason: true,
      createdAt: true,
    },
  });
  for (const row of rows) {
    const meta = botMeta.get(row.targetId);
    if (!meta || row.spaceId !== meta.spaceId || row.userId !== meta.userId) continue;
    const list = byBot.get(row.targetId) ?? [];
    list.push({
      id: row.id,
      instructions: row.content ?? "",
      reason: row.reason ?? "",
      createdAt: row.createdAt.toISOString(),
    });
    byBot.set(row.targetId, list);
  }
  return byBot;
}

export class InstructionConflictError extends ClientError {
  constructor(message: string) {
    super("CONFLICT", message);
    this.name = "InstructionConflictError";
  }
}

/** All instruction writers use the same row lock and append-only content_revisions history. */
export async function writeBotInstructions(
  tx: Prisma.TransactionClient,
  input: {
    botId: string;
    instructions?: string;
    reason: string;
    versionId?: string;
    expectedInstructions?: string;
    undo?: boolean;
  },
) {
  await lockRows(tx, { bots: input.botId });
  const bot = await tx.bot.findUniqueOrThrow({ where: { id: input.botId } });
  if (input.versionId && input.expectedInstructions === undefined) {
    throw new InstructionConflictError("Review the current instructions before restoring.");
  }
  if (input.expectedInstructions !== undefined && bot.instructions !== input.expectedInstructions) {
    throw new InstructionConflictError(
      "Instructions changed; review the current instructions first.",
    );
  }
  const history = InstructionVersionSchema.array().parse(bot.instructionHistory);
  const revisionRepo = (tx as Partial<Pick<Prisma.TransactionClient, "contentRevision">>)
    .contentRevision;
  const latestRevision = revisionRepo
    ? await revisionRepo.findFirst({
        where: {
          targetKind: "bot_instructions",
          targetId: bot.id,
          spaceId: bot.spaceId,
          userId: bot.userId,
        },
        orderBy: { revision: "desc" },
        select: { id: true },
      })
    : null;
  if (input.versionId && input.undo) {
    const latestId = latestRevision?.id ?? history[0]?.id;
    if (latestId !== input.versionId) {
      throw new InstructionConflictError(
        "Instructions changed; review the current instructions first.",
      );
    }
  }
  let instructions = input.instructions;
  if (input.versionId) {
    const stored = revisionRepo
      ? await revisionRepo.findFirst({
          where: {
            id: input.versionId,
            targetKind: "bot_instructions",
            targetId: bot.id,
            spaceId: bot.spaceId,
            userId: bot.userId,
          },
          select: { content: true },
        })
      : null;
    instructions =
      stored?.content ?? history.find((version) => version.id === input.versionId)?.instructions;
  }
  if (instructions === undefined || instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH) {
    throw new InstructionConflictError("Instruction version is unavailable or too large.");
  }
  if (instructions === bot.instructions) return null;
  const id = randomUUID();
  const createdAt = new Date();
  if (revisionRepo) {
    await recordContentRevision(
      { contentRevision: revisionRepo },
      {
        id,
        targetKind: "bot_instructions",
        targetId: bot.id,
        before: bot.instructions,
        after: instructions,
        spaceId: bot.spaceId,
        userId: bot.userId,
        reason: input.reason,
        createdAt,
      },
    );
  }
  // compat-shim(after v0.51.0): keep updating bots.instructionHistory during rolling deploys.
  const version = {
    id,
    instructions: bot.instructions,
    reason: input.reason,
    createdAt: createdAt.toISOString(),
  };
  await tx.bot.update({
    where: { id: bot.id },
    data: {
      instructions,
      instructionHistory: [version, ...history].slice(0, 20),
    },
  });
  return id;
}
