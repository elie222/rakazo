import type { MessageBlock, PhoneCallLine } from "@rakazo/contracts";
import { PHONE_CALL_MAX_LINES } from "@rakazo/contracts";
import type { HeldLease, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertLeaseHeld,
  changeMessageBlocks,
  runAsSystem,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { readPhoneCallLines } from "./phone-call-readers.js";
import { TAKEN_OVER } from "./phone-call-recovery.js";

export const NO_PENDING_HANGUP = { endReason: null, userHangupPending: false } as const;

type CardDeps = { prisma: PrismaClient; events: Pick<ThreadEvents, "notify"> };

export type PhoneCallBlock = Extract<MessageBlock, { kind: "phone_call" }>;

/** The card's nonce in the thread: one card per call. */
export function phoneCallCardNonce(callId: string): string {
  return `phone-call:${callId}`;
}

export function phoneCallBlock(blocks: readonly MessageBlock[]): PhoneCallBlock | undefined {
  return blocks.find((block): block is PhoneCallBlock => block.kind === "phone_call");
}

/**
 * Changes the call's card and tells the thread. `change` sees the current block and returns the
 * next one, or null to leave it; the card is skipped once it shows the call ended, unless
 * `afterEnd` says the change cannot reopen it.
 */
export async function updatePhoneCallCard(
  deps: CardDeps,
  call: { id: string; threadId: string },
  change: (block: PhoneCallBlock) => PhoneCallBlock | null,
  afterEnd = false,
): Promise<PhoneCallBlock | null> {
  const result = await runAsSystem("update a phone call's card", () =>
    deps.prisma.$transaction(
      (tx) => changePhoneCallCard(tx, call, change, afterEnd),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    ),
  );
  if (!result) return null;
  void bestEffort("notify a phone call card change", deps.events.notify(call.threadId, result.seq));
  return result.next;
}

/** Moves the call and its card together. Returns false when the call no longer matched `from`. */
export async function transitionPhoneCall(
  deps: CardDeps,
  call: { id: string; threadId: string; connectedAt?: Date | null },
  {
    from,
    data,
    card,
    note,
    alongside,
  }: {
    from: Prisma.PhoneCallWhereInput;
    data: Prisma.PhoneCallUpdateManyMutationInput;
    card: (block: PhoneCallBlock) => Partial<PhoneCallBlock> | null;
    note?: string;
    alongside?: (
      tx: Prisma.TransactionClient,
      shown: PhoneCallBlock | undefined,
    ) => Promise<unknown>;
  },
): Promise<boolean> {
  const changed = await runAsSystem("update a phone call and its card", () =>
    deps.prisma.$transaction(async (tx) => {
      // Thread before call, as finishing a call takes them.
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${call.threadId} FOR UPDATE`;
      const moved = await tx.phoneCall.updateMany({
        where: { ...from, id: call.id, threadId: call.threadId, ...NO_PENDING_HANGUP },
        data,
      });
      if (!moved.count) return false as const;
      let length = 0;
      if (note) {
        const atMs = call.connectedAt ? Math.max(0, Date.now() - call.connectedAt.getTime()) : 0;
        ({ length } = await appendPhoneCallLines(
          tx,
          call.id,
          [{ speaker: "note", text: note, atMs }],
          "user",
        ));
      }
      const shown = await changePhoneCallCard(tx, call, (block) => {
        const patch = card(block);
        return patch && { ...block, ...patch, lines: Math.max(block.lines, length) };
      });
      await alongside?.(tx, shown?.next);
      return shown;
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if (changed)
    void bestEffort(
      "notify a phone call card change",
      deps.events.notify(call.threadId, changed.seq),
    );
  return changed !== false;
}

/** Room for user messages and takeover notes on long calls. */
const USER_RESERVED_LINES = 50;

/**
 * `updatePhoneCallCard` inside the caller's transaction. The caller notifies the thread of the
 * returned event once it commits.
 */
export async function changePhoneCallCard(
  tx: Prisma.TransactionClient,
  call: { id: string; threadId: string },
  change: (block: PhoneCallBlock) => PhoneCallBlock | null,
  afterEnd = false,
): Promise<{ next: PhoneCallBlock; seq: number } | null> {
  // Match clearThread: thread first, then messages.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${call.threadId} FOR UPDATE`;
  const message = await tx.message.findUnique({
    where: {
      threadId_clientNonce: { threadId: call.threadId, clientNonce: phoneCallCardNonce(call.id) },
    },
    select: { id: true, blocks: true, botId: true, thread: { select: { spaceId: true } } },
  });
  if (!message?.botId) return null;
  const block = phoneCallBlock(storedMessageBlocks(message));
  if (!block || (block.status === "ended" && !afterEnd)) return null;
  const next = change(block);
  if (!next) return null;
  const changed = changeMessageBlocks(message, (entry) => (entry === block ? next : entry));
  if (!changed) return null;
  await tx.message.update({ where: { id: message.id }, data: { blocks: changed.stored } });
  const event = await appendEventInTransaction(tx, {
    spaceId: message.thread.spaceId,
    threadId: call.threadId,
    botId: message.botId,
    type: "thread.message.updated",
    payload: { messageId: message.id, role: "bot", blocks: changed.blocks },
  });
  return { next, seq: event.seq };
}

/**
 * Appends lines to the call's transcript, keeping at most PHONE_CALL_MAX_LINES. Returns its
 * length and how many of the lines fit; user guidance stops when the call ends or the user takes
 * it over. The transcript is sealed content, so it is read and written whole under the row lock.
 */
export async function appendPhoneCallLines(
  tx: Prisma.TransactionClient,
  callId: string,
  lines: PhoneCallLine[],
  source: HeldLease | "user",
  batchId?: string,
): Promise<{ length: number; added: number }> {
  await tx.$queryRaw`SELECT id FROM phone_calls WHERE id = ${callId} FOR UPDATE`;
  const call = await tx.phoneCall.findUnique({
    where: { id: callId },
    select: {
      id: true,
      status: true,
      endReason: true,
      userHangupPending: true,
      transcript: true,
      lastBatchId: true,
    },
  });
  if (!call) return { length: 0, added: 0 };
  const guidance = lines.some((line) => line.speaker === "user");
  if (
    source === "user" &&
    (call.status === "ended" ||
      call.endReason ||
      call.userHangupPending ||
      (guidance && TAKEN_OVER.includes(call.status)))
  ) {
    return { length: readPhoneCallLines(call).length, added: 0 };
  }
  // Check after taking the row lock. A queued batch may have outlived its media owner.
  if (source !== "user") await assertLeaseHeld(tx, source);
  const current = readPhoneCallLines(call);
  // A lost commit acknowledgement or a failed card update can replay a whole batch.
  if (batchId && call.lastBatchId === batchId) return { length: current.length, added: 0 };
  const next = [...current];
  for (const line of lines) {
    const reserved = line.speaker === "user" || (source === "user" && line.speaker === "note");
    const room = PHONE_CALL_MAX_LINES - (reserved ? 0 : USER_RESERVED_LINES);
    if (next.length >= room) continue;
    // A user message can commit while the bridge buffers earlier speech. Preserve
    // user delivery order because the bridge consumes those messages by count.
    let index = next.length;
    while (index) {
      const previous = next[index - 1]!;
      if ((previous.speaker === "user" && line.speaker === "user") || previous.atMs <= line.atMs)
        break;
      index--;
    }
    next.splice(index, 0, line);
  }
  const added = next.length - current.length;
  if (added)
    await tx.phoneCall.update({
      where: { id: callId },
      data: { transcript: next, ...(batchId && { lastBatchId: batchId }) },
    });
  return { length: next.length, added };
}
