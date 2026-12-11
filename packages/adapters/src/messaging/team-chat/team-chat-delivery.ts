import type { MessagingOutbound } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { chatAppButtonAskText } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { BUTTONS_ROW_SUFFIX, messageButtonAsk } from "../chat-buttons.js";
import type { OutboundRow } from "../messaging-outbound-queue.js";
import { splitOutboundBody } from "../messaging-platforms.js";
import { cardFileIds, cardFilesKey } from "../outbound-files.js";

export type TeamChatReply = NonNullable<Awaited<ReturnType<typeof loadTeamChatReply>>>;

/**
 * A run's final reply, led by the product cards the bot showed earlier in the run, with the run's
 * pages, each once with its newest card, wherever in the run it was shown, and the files it
 * attached, in order. `attach_file` posts each file as its own message before the reply.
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
  const files: Array<{ messageId: string; artifactId: string }> = [];
  for (const row of rows)
    for (const block of storedMessageBlocks(row)) {
      if (block.kind === "products" && row !== reply) products.push(block);
      if (block.kind === "image" || block.kind === "file")
        files.push({ messageId: row.id, artifactId: block.artifactId });
      if (block.kind === "page") {
        pages.delete(block.pageId);
        pages.set(block.pageId, block);
      }
    }
  return {
    id: reply.id,
    blocks: [...products, ...storedMessageBlocks(reply)],
    pages: [...pages.values()],
    files,
  };
}

/**
 * The rows that post a waiting run's requests in its team-chat thread. The files the run attached
 * before a request go with it, so a request about them arrives with them: in the message with its
 * buttons where the platform can, otherwise each as its own message before it. `sent` holds the
 * files already posted in a request's message, by request, which no other request posts again.
 */
export function teamChatAskRows(input: {
  messages: { id: string; blocks: unknown }[];
  externalMessageId: string;
  threadId: string;
  outbound: MessagingOutbound | undefined;
  buttons: boolean;
  files: boolean;
  appUrl: string | undefined;
  sent: ReadonlyMap<string, string>;
  askText: (asks: MessageBlock[]) => string;
}): OutboundRow[] {
  const { externalMessageId, outbound } = input;
  const team = { kind: "team", threadId: input.threadId };
  let attached: Array<{ messageId: string; artifactId: string }> = [];
  return input.messages.flatMap((reply) => {
    const blocks = storedMessageBlocks(reply);
    for (const block of blocks)
      if (input.files && (block.kind === "image" || block.kind === "file"))
        attached.push({ messageId: reply.id, artifactId: block.artifactId });
    const asks = blocks.filter((block) => block.kind === "ask");
    if (asks.length === 0) return [];
    const files = attached.filter(
      (file) => (input.sent.get(file.artifactId) ?? reply.id) === reply.id,
    );
    attached = [];
    const body = input.askText(asks);
    const key = `external-message:${externalMessageId}:ask:${reply.id}`;
    const ask = input.buttons ? messageButtonAsk(reply) : undefined;
    const cardMax = ask ? (outbound?.buttonFiles?.max ?? 0) : 0;
    const inCard = cardMax > 0 ? files.slice(-cardMax) : [];
    return [
      ...(body ? splitOutboundBody(outbound, body) : []).map((part, index) => ({
        ...team,
        idempotencyKey: index === 0 ? key : `${key}:${index + 1}`,
        body: part,
        sourceMessageId: reply.id,
      })),
      ...(body || ask ? files.slice(0, files.length - inCard.length) : []).map((file) => ({
        ...team,
        idempotencyKey: `external-message:${externalMessageId}:file:${file.artifactId}`,
        body: "",
        sourceMessageId: file.messageId,
      })),
      ...(ask
        ? [
            {
              ...team,
              idempotencyKey: inCard.length
                ? cardFilesKey(
                    key,
                    inCard.map((file) => file.artifactId),
                  )
                : `${key}${BUTTONS_ROW_SUFFIX}`,
              body: chatAppButtonAskText(ask, input.appUrl),
              sourceMessageId: reply.id,
            },
          ]
        : []),
    ];
  });
}

/** The files already posted in a request's message in this team-chat thread, by request. */
export async function filesSentWithRequests(
  prisma: Pick<PrismaClient, "messagingOutbound">,
  externalMessageId: string,
): Promise<Map<string, string>> {
  const prefix = `external-message:${externalMessageId}:ask:`;
  const rows = await prisma.messagingOutbound.findMany({
    where: { idempotencyKey: { startsWith: prefix } },
    select: { idempotencyKey: true },
  });
  return new Map(
    rows.flatMap((row) => {
      const request = row.idempotencyKey.slice(prefix.length).split(":")[0]!;
      return cardFileIds(row.idempotencyKey).map((artifactId) => [artifactId, request] as const);
    }),
  );
}
