import { ATTACHMENT_UPLOAD_PREFIX } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { readJsonColumn, storedMessageBlocks } from "@rakazo/db";
import { z } from "zod";
import { isNoResponseReply } from "../../runs/assembly/silent-reply.js";

const Completion = z.object({ explicitSilence: z.boolean().optional() });

export type TeamChatReply = NonNullable<Awaited<ReturnType<typeof loadTeamChatReply>>>;

/**
 * A run's final reply, led by the product cards the bot showed earlier in the run, with the run's
 * pages, each once with its newest card, wherever in the run it was shown, and the files it
 * attached, in order. An upload can finish after the final text.
 */
export async function loadTeamChatReply(
  prisma: Pick<PrismaClient, "message" | "event">,
  runId: string,
) {
  const rows = await prisma.message.findMany({
    where: { runId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true, clientNonce: true },
  });
  const fromUpload = (row: (typeof rows)[number]) =>
    row.clientNonce?.startsWith(ATTACHMENT_UPLOAD_PREFIX);
  const reply = rows.findLast((row) => !fromUpload(row)) ?? rows.at(-1);
  if (!reply) return undefined;
  const products: MessageBlock[] = [];
  const failures: MessageBlock[] = [];
  const pages = new Map<string, MessageBlock>();
  const files: Array<{ messageId: string; artifactId: string }> = [];
  for (const row of rows)
    for (const block of storedMessageBlocks(row)) {
      if (block.kind === "text" && row !== reply && fromUpload(row))
        failures.push({ kind: "text", text: `\n\n${block.text}` });
      if (block.kind === "products" && row !== reply) products.push(block);
      if (block.kind === "image" || block.kind === "file")
        files.push({ messageId: row.id, artifactId: block.artifactId });
      if (block.kind === "page") {
        pages.delete(block.pageId);
        pages.set(block.pageId, block);
      }
    }
  const blocks = storedMessageBlocks(reply);
  // Older completions cannot distinguish a stripped sentinel from a file-only reply.
  const completion =
    files.length || failures.length || fromUpload(reply)
      ? await prisma.event.findFirst({
          where: { runId, type: "run.completed" },
          orderBy: { seq: "desc" },
          select: { id: true, payload: true },
        })
      : null;
  const explicitSilence =
    completion &&
    readJsonColumn(
      Completion,
      completion.payload,
      { table: "events", column: "payload", id: completion.id },
      "reject",
    ).explicitSilence;
  return {
    id: reply.id,
    silent: explicitSilence === true || isNoResponseReply("", blocks),
    blocks: [...products, ...blocks, ...failures],
    pages: [...pages.values()],
    files: explicitSilence === false ? files : [],
  };
}
