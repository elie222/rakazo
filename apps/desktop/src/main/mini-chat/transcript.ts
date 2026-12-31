import { toUSVString } from "node:util";
import type { ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import {
  ARTIFACT_NAME_MAX_LENGTH,
  isAttachmentImageMimeType,
  visibleTranscriptBlock,
} from "@rakazo/contracts";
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
  sliceWellFormed,
  userVisibleMessages,
  withLiveStreamingProgress,
} from "@rakazo/core";
import { eventLine } from "@rakazo/core/thread-cards";
import { t } from "../i18n.js";
import type { MiniChatUpdate } from "./protocol.js";
import { miniAttachmentMaxCount, miniTranscriptBytes, miniTranscriptRows } from "./protocol.js";

type Row = Extract<MiniChatUpdate, { type: "thread" }>["messages"][number];
export type RowCache = WeakMap<ThreadMessage, { row: Row; bytes: number }>;

function miniRow(message: ThreadMessage, userId: string): Row | undefined {
  const images = new Set<string>();
  const files: string[] = [];
  const lines: string[] = [];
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
      if (block.text) lines.push(block.text);
    } else if (block.kind === "feedback_receipt") {
      lines.push(block.description);
    } else if (block.kind === "products") {
      lines.push(...productTextLines(block));
    } else if (block.kind === "choice") {
      lines.push(block.question);
    } else if (block.kind === "card") {
      for (const line of block.lines) lines.push(`${line.k} → ${line.v}`);
    } else if (block.kind === "routine_event") {
      lines.push(eventLine(block, String));
    } else if (
      (block.kind === "image" || block.kind === "file") &&
      isAttachmentImageMimeType(block.mimeType) &&
      typeof block.artifactId === "string" &&
      /^[a-zA-Z0-9_-]{1,256}$/.test(block.artifactId) &&
      images.size < miniAttachmentMaxCount
    ) {
      images.add(block.artifactId);
    } else if (block.kind === "file" && files.length < miniAttachmentMaxCount) {
      files.push(toUSVString(sliceWellFormed(block.name, ARTIFACT_NAME_MAX_LENGTH)));
    }
  }
  let body = lines.join("\n").trim();
  if (!body) {
    if (!isDurableMessage(message)) return;
    if (!images.size && !files.length) body = t("Open in Rakazo");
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
    ...(outgoing && !isLiveMessage(message) && { seq: message.seq }),
    ...(images.size && { images: [...images] }),
    ...(files.length && { files }),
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
