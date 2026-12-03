import type { MessagingOutbound } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { providerOfThreadId } from "../chat-sdk-surface.js";
import type { OutboundRow } from "../messaging-delivery.js";
import { splitOutboundBody } from "../messaging-platforms.js";

/** A team-thread reply as one row per platform-sized part, like the DM and group paths. */
export function teamChatRows(
  platformOutbound: (provider: string) => MessagingOutbound | undefined,
  threadId: string,
  key: string,
  body: string,
  sourceMessageId: string | null,
): OutboundRow[] {
  const outbound = platformOutbound(providerOfThreadId(threadId));
  return splitOutboundBody(outbound, body).map((part, index) => ({
    idempotencyKey: index === 0 ? key : `${key}:${index + 1}`,
    kind: "team",
    threadId,
    body: part,
    sourceMessageId,
  }));
}

export type TeamChatReply = NonNullable<Awaited<ReturnType<typeof loadTeamChatReply>>>;

/**
 * A run's final reply, led by the product cards the bot showed earlier in the run, with the run's
 * pages, each once with its newest card, wherever in the run it was shown.
 */
export async function loadTeamChatReply(prisma: Pick<PrismaClient, "message">, runId: string) {
  const rows = await prisma.message.findMany({
    where: { runId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  const reply = rows.at(-1);
  if (!reply) return undefined;
  const products: MessageBlock[] = [];
  const pages = new Map<string, MessageBlock>();
  for (const row of rows)
    for (const block of storedMessageBlocks(row)) {
      if (block.kind === "products" && row !== reply) products.push(block);
      if (block.kind === "page") {
        pages.delete(block.pageId);
        pages.set(block.pageId, block);
      }
    }
  return {
    id: reply.id,
    blocks: [...products, ...storedMessageBlocks(reply)],
    pages: [...pages.values()],
  };
}
