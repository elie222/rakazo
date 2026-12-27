import { MessageBlock } from "@rakazo/contracts";
import {
  BACKGROUND_RUN_TRIGGERS,
  isBackgroundInputBlock,
  isBackgroundRunTrigger,
  isPeerReplyBlock,
} from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { storedMessageBlocks } from "./message-blocks.js";

/** Peer receipts (chips), ask cards, and the bot's reply content stay in the chat of a peer run. */
function isShownInPeerRun(block: { kind: unknown }): boolean {
  return (
    block.kind === "bot_message_sent" ||
    block.kind === "bot_message_received" ||
    block.kind === "ask" ||
    isPeerReplyBlock(block) ||
    block.kind === "app"
  );
}

function hasBlockSql(shown: (block: { kind: string }) => boolean): Prisma.Sql {
  const kinds = MessageBlock.options.map((option) => option.shape.kind.value);
  const tests = kinds.filter((kind) => shown({ kind })).map((kind) => `@.kind == "${kind}"`);
  return Prisma.sql`m.blocks @? ${`$[*] ? (${tests.join(" || ")})`}::jsonpath`;
}

/**
 * `withoutPeerRunMessages` for rows of `messages m`, so a query can limit to messages people see.
 * A block's kind stays readable when its content is encrypted.
 */
export const SHOWN_MESSAGE = Prisma.sql`COALESCE((
  SELECT CASE
    WHEN r.trigger = ANY(${[...BACKGROUND_RUN_TRIGGERS]}::text[]) THEN ${hasBlockSql(isBackgroundInputBlock)}
    WHEN r.trigger = 'bot_message' THEN ${hasBlockSql(isShownInPeerRun)}
    ELSE true END
  FROM runs r WHERE r.id = m."runId"), true)`;

export async function withoutPeerRunMessages<
  T extends {
    id: string;
    runId: string | null;
    blocks: Prisma.JsonValue;
  },
>(prisma: PrismaClient | Prisma.TransactionClient, rows: T[]): Promise<T[]> {
  const runIds = [...new Set(rows.flatMap((row) => (row.runId ? [row.runId] : [])))];
  if (runIds.length === 0) return rows;
  const runs = await prisma.run.findMany({
    where: {
      id: { in: runIds },
      trigger: { in: ["bot_message", ...BACKGROUND_RUN_TRIGGERS] },
    },
    select: { id: true, trigger: true },
  });
  const backgroundRunIds = new Set(
    runs.filter((run) => isBackgroundRunTrigger(run.trigger)).map((r) => r.id),
  );
  const peerRunIds = new Set(
    runs.filter((run) => !backgroundRunIds.has(run.id)).map((run) => run.id),
  );
  return rows.filter((row) => {
    if (!row.runId) return true;
    const blocks = storedMessageBlocks(row);
    if (backgroundRunIds.has(row.runId)) {
      // Ticket work stays off the transcript except existing user-input cards.
      return blocks.some(isBackgroundInputBlock);
    }
    if (!peerRunIds.has(row.runId)) return true;
    return blocks.some(isShownInPeerRun);
  });
}

/** Stop at the first visible message so a cached transcript cannot read past an unseen reply. */
export async function hasVisibleMessageAfter(
  tx: Prisma.TransactionClient,
  threadId: string,
  displayedSeq: number,
) {
  const take = 32;
  let cursor = displayedSeq;
  for (;;) {
    const rows = await tx.message.findMany({
      where: { threadId, seq: { gt: cursor } },
      orderBy: { seq: "asc" },
      select: { id: true, seq: true, runId: true, blocks: true },
      take,
    });
    if ((await withoutPeerRunMessages(tx, rows)).length) return true;
    if (rows.length < take) return false;
    cursor = rows[rows.length - 1]!.seq;
  }
}
