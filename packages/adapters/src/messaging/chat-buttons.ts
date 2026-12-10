import type { MessagingButton } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { chatAppAskButtons, chatAppButtonAsk, toolQuestionButtons } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

/** Ends the key of the outbox row that posts a message's pending request with its buttons. */
export const BUTTONS_ROW_SUFFIX = ":buttons";

/** The message's pending request (an approval or a question) a chat app with buttons can answer. */
export function messageButtonAsk(message: { id: string; blocks: unknown }) {
  for (const block of storedMessageBlocks(message)) {
    const ask = chatAppButtonAsk(block);
    if (ask) return ask;
  }
  return undefined;
}

/** The message's tool question while its call still waits on it, as stored. */
function pendingToolQuestion(
  message: { id: string; blocks: unknown },
  now = Date.now(),
): Extract<MessageBlock, { kind: "tool_question" }> | undefined {
  const block = storedMessageBlocks(message).find((entry) => entry.kind === "tool_question");
  return block?.kind === "tool_question" &&
    block.status === "pending" &&
    Date.parse(block.expiresAt) > now
    ? block
    : undefined;
}

/**
 * A buttons row's buttons, read as it is sent, each carrying the message it answers. An empty list
 * once the request was answered elsewhere or its run stopped waiting for it (cancelled, expired):
 * the row still goes as a card, whose text is escaped, but never offers an answer no longer taken.
 * A tool's question waits on a running run, the bot's own requests on one paused for input.
 * Undefined for any other row.
 */
export async function rowButtons(
  prisma: Pick<PrismaClient, "message" | "run">,
  row: { idempotencyKey: string; sourceMessageId: string | null },
): Promise<MessagingButton[] | undefined> {
  if (!row.sourceMessageId || !row.idempotencyKey.endsWith(BUTTONS_ROW_SUFFIX)) return undefined;
  const message = await prisma.message.findUnique({
    where: { id: row.sourceMessageId },
    select: { id: true, blocks: true, runId: true },
  });
  if (!message?.runId) return [];
  const ask = messageButtonAsk(message);
  const question = ask ? undefined : pendingToolQuestion(message);
  const buttons = ask
    ? { waits: "waiting_input", buttons: chatAppAskButtons(ask) }
    : question && { waits: "running", buttons: toolQuestionButtons(question.question) };
  if (!buttons?.buttons?.length) return [];
  const run = await prisma.run.findUnique({
    where: { id: message.runId },
    select: { status: true },
  });
  if (run?.status !== buttons.waits) return [];
  return buttons.buttons.map(({ id, label, style }) => ({
    id,
    label,
    value: message.id,
    ...(style ? { style } : {}),
  }));
}
