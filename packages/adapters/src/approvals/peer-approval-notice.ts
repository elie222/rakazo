import type { PeerApprovalNotice } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

/** The answers a notice offers: the ones a button sends as is, never an edit made on the card. */
const NOTICE_ACTIONS = new Set(["allow", "always", "deny"]);
/**
 * Tools whose approvals edit bot instructions or settings via plain summary lines; keep their
 * approvals in the bot's own chat alongside rich instruction/settings cards.
 */
const SKIPPED_NOTICE_TOOLS = new Set(["set_child_instructions", "update_bot"]);
/**
 * The card fields a notice repeats. A card with any other field (a draft to send, a payment, a
 * site or a settings change) shows what it approves only in its own chat, so it gets no notice.
 */
const NOTICE_FIELDS = new Set([
  "kind",
  "text",
  "detail",
  "detailFormat",
  "approvalEffectId",
  "actions",
  "status",
]);

/**
 * The approval card a bot-started run just posted, as the notice its requester's chat shows, so
 * the person can answer it there too. None when the card offers no plain answer to repeat.
 */
export async function peerApprovalNotice(
  prisma: Pick<PrismaClient, "message">,
  run: { id: string; threadId: string; botId: string; userId: string },
  effectId: string,
  toolName?: string,
): Promise<PeerApprovalNotice | undefined> {
  if (toolName && SKIPPED_NOTICE_TOOLS.has(toolName)) return undefined;
  const messages = await prisma.message.findMany({
    where: { runId: run.id, threadId: run.threadId, role: "bot" },
    orderBy: { seq: "desc" },
    take: 5,
    select: { id: true, blocks: true },
  });
  for (const message of messages) {
    for (const block of storedMessageBlocks(message)) {
      if (block.kind !== "ask" || block.approvalEffectId !== effectId) continue;
      if (block.status === "answered") return undefined;
      if (Object.keys(block).some((field) => !NOTICE_FIELDS.has(field))) return undefined;
      const actions = (block.actions ?? []).filter((action) => NOTICE_ACTIONS.has(action.id));
      if (!actions.some((action) => action.id === "allow")) return undefined;
      return {
        botId: run.botId,
        runId: run.id,
        userId: run.userId,
        messageId: message.id,
        title: block.text,
        ...(block.detail ? { detail: block.detail } : {}),
        ...(block.detailFormat ? { detailFormat: block.detailFormat } : {}),
        actions,
        status: "pending",
      };
    }
  }
  return undefined;
}
