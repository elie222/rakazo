import { toUSVString } from "node:util";
import type { ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { isAttachmentImageMimeType, visibleTranscriptBlock } from "@rakazo/contracts";
import {
  activeThreadRuns,
  channelMessageSender,
  isComposingProgress,
  isDurableMessage,
  isLiveMessage,
  isOwnMessage,
  isQuestionAskBlock,
  isRunWaitingOnUser,
  isRunWorking,
  newestMessageSeq,
  productTextLines,
  replyAttachment,
  userVisibleMessages,
  withLiveStreamingProgress,
} from "@rakazo/core";
import { eventLine } from "@rakazo/core/thread-cards";
import { wrapBareLinks } from "@rakazo/core/user-markdown";
import { t } from "../i18n.js";
import { settleMarkdown } from "./live-markdown.js";
import type { MiniChatUpdate } from "./protocol.js";
import { miniImageMaxCount, miniTranscriptBytes, miniTranscriptRows } from "./protocol.js";

type Row = Extract<MiniChatUpdate, { type: "thread" }>["messages"][number];
export type RowCache = WeakMap<ThreadMessage, { row: Row; bytes: number }>;

function miniRow(message: ThreadMessage, userId: string): Row | undefined {
  const images = new Set<string>();
  const parts: string[] = [];
  const bot = message.role === "bot";
  for (const raw of message.blocks) {
    const block = visibleTranscriptBlock(raw);
    // Keep entire user-visible bubbles. Reply excerpts are intentionally shorter
    // and must never replace a channel message or a conversational question.
    if (
      block.kind === "text" ||
      block.kind === "channel_message" ||
      block.kind === "meta" ||
      (block.kind === "progress" && !block.activity) ||
      (block.kind === "ask" && isQuestionAskBlock(block))
    ) {
      if (block.text) parts.push(block.text);
    } else if (block.kind === "feedback_receipt") {
      parts.push(block.description);
    } else if (block.kind === "products") {
      parts.push(productTextLines(block).join("\n"));
    } else if (block.kind === "choice") {
      parts.push(block.question);
    } else if (block.kind === "card") {
      parts.push(block.lines.map((line) => `${line.k} → ${line.v}`).join("\n"));
    } else if (block.kind === "routine_event") {
      parts.push(eventLine(block, String));
    } else if (
      (block.kind === "image" || block.kind === "file") &&
      isAttachmentImageMimeType(block.mimeType) &&
      typeof block.artifactId === "string" &&
      /^[a-zA-Z0-9_-]{1,256}$/.test(block.artifactId) &&
      images.size < miniImageMaxCount
    ) {
      images.add(block.artifactId);
    }
  }
  // Without a blank line, Markdown reads the next block as the end of the last list or table.
  let body = parts.join(bot ? "\n\n" : "\n").trim();
  if (bot) body = wrapBareLinks(isLiveMessage(message) ? settleMarkdown(body) : body);
  const markdown = bot && body !== "";
  if (!body) {
    if (!isDurableMessage(message)) return;
    if (!images.size) {
      const attachment = replyAttachment(message.blocks);
      body = (attachment?.kind === "file" && attachment.name) || t("Open in Rakazo");
    }
  }
  const outgoing =
    isOwnMessage(message, userId) &&
    !message.blocks.some((block) => block.kind === "channel_message");
  const name =
    !outgoing && message.role === "user"
      ? (channelMessageSender(message.blocks) ?? message.author?.name)
      : undefined;
  return {
    id: message.id,
    text: toUSVString([name, body].filter(Boolean).join(": ")),
    outgoing,
    ...(markdown && { markdown }),
    ...(outgoing && !isLiveMessage(message) && { seq: message.seq }),
    ...(images.size && { images: [...images] }),
  };
}

type Viewer = { userId: string; streamReplies: boolean; cache?: RowCache; neighbor?: boolean };

/** Live updates reuse measured rows. One-shot previews never retain a transcript. */
export function miniTranscript(
  source: ThreadSnapshot,
  { userId, streamReplies, cache, neighbor }: Viewer,
) {
  const snapshot = withLiveStreamingProgress(source, streamReplies)!;
  const messages: Row[] = [];
  const displayed: ThreadMessage[] = [];
  const visible = userVisibleMessages(snapshot.messages);
  // Reserve space for the envelope and an explicit link to the full chat
  // at the boundary. Never send a partial line as if it were the whole reply.
  const capacity = (neighbor ? 64 * 1024 : miniTranscriptBytes) - 8192;
  let budget = capacity;
  let hasMore = snapshot.olderCursor !== null;
  for (let i = visible.length - 1; i >= 0; i--) {
    const message = visible[i]!;
    let item = cache?.get(message);
    if (!item) {
      const row = miniRow(message, userId);
      if (!row) continue;
      const bytes =
        row.text.length > capacity ? capacity + 1 : Buffer.byteLength(JSON.stringify(row)) + 1;
      item = { row, bytes };
      cache?.set(message, item);
    }
    budget -= item.bytes;
    if (budget < 0 || (messages.length === miniTranscriptRows - 1 && i > 0)) {
      if (!neighbor || messages.length === 0) {
        messages.push({
          id: item.row.id,
          text: t("Open in Rakazo"),
          outgoing: item.row.outgoing,
          overflow: true,
        });
      }
      hasMore = false;
      break;
    }
    messages.push(item.row);
    displayed.push(message);
    if (neighbor && messages.length === 8) {
      hasMore = false;
      break;
    }
  }
  const runs = activeThreadRuns(snapshot);
  return {
    messages: messages.reverse(),
    displayedSeq: newestMessageSeq(displayed),
    hasMore,
    running: runs.some((run) => isRunWorking(run.status)) && !displayed.some(isComposingProgress),
    // Approval cards, login prompts and computer takeover require the full chat.
    canSend: !runs.some((run) => isRunWaitingOnUser(run.status)),
  };
}
