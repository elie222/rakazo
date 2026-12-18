import type { MessagingButton } from "@rakazo/adapter-kit";
import { CHAT_APP_APPROVAL_ANSWERS, chatAppButtonApproval } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

/** Ends the key of the outbox row that posts a message's pending approval with its buttons. */
export const APPROVAL_ROW_SUFFIX = ":approval";

/** The message's pending approval that a chat app with buttons can answer. */
export function messageButtonApproval(message: { id: string; blocks: unknown }) {
  for (const block of storedMessageBlocks(message)) {
    const ask = chatAppButtonApproval(block);
    if (ask) return ask;
  }
  return undefined;
}

/**
 * An approval row's buttons, read as it is sent, each carrying the message it answers. None once
 * the approval was answered elsewhere or its run stopped waiting (cancelled, expired), so a late
 * post never offers an answer no longer taken.
 */
export async function approvalRowButtons(
  prisma: Pick<PrismaClient, "message" | "run">,
  row: { idempotencyKey: string; sourceMessageId: string | null },
): Promise<MessagingButton[] | undefined> {
  if (!row.sourceMessageId || !row.idempotencyKey.endsWith(APPROVAL_ROW_SUFFIX)) return undefined;
  const message = await prisma.message.findUnique({
    where: { id: row.sourceMessageId },
    select: { id: true, blocks: true, runId: true },
  });
  const ask = message ? messageButtonApproval(message) : undefined;
  const run =
    ask && message?.runId
      ? await prisma.run.findUnique({ where: { id: message.runId }, select: { status: true } })
      : null;
  if (run?.status !== "waiting_input") return undefined;
  return ask?.actions
    ?.filter(({ id }) => CHAT_APP_APPROVAL_ANSWERS.includes(id))
    .map(({ id, label }) => ({
      id,
      label,
      value: message!.id,
      ...(id === "allow" ? { style: "primary" as const } : {}),
      ...(id === "deny" ? { style: "danger" as const } : {}),
    }));
}
