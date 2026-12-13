import type { MessageBlock } from "@rakazo/contracts";
import { isResultCard } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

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
  const cards: MessageBlock[] = [];
  const pages = new Map<string, MessageBlock>();
  for (const row of rows)
    for (const block of storedMessageBlocks(row)) {
      if (row !== reply && isResultCard(block)) cards.push(block);
      if (block.kind === "page") {
        pages.delete(block.pageId);
        pages.set(block.pageId, block);
      }
    }
  return {
    id: reply.id,
    blocks: [...cards, ...storedMessageBlocks(reply)],
    pages: [...pages.values()],
  };
}
