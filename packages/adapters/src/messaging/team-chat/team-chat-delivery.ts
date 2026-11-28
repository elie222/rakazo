import type { MessagingOutbound } from "@rakazo/adapter-kit";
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

/** A run's final reply, led by the product cards the bot showed earlier in the run. */
export async function loadTeamChatReply(prisma: Pick<PrismaClient, "message">, runId: string) {
  const rows = await prisma.message.findMany({
    where: { runId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  const reply = rows.pop();
  if (!reply) return undefined;
  const products = rows.flatMap((row) =>
    storedMessageBlocks(row).filter((block) => block.kind === "products"),
  );
  return { id: reply.id, blocks: [...products, ...storedMessageBlocks(reply)] };
}
