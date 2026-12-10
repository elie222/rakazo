import type { MessageBlock } from "@rakazo/contracts";
import { BACKGROUND_RUN_TRIGGERS, isBackgroundRunTrigger, userVisibleMessages } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";
import { storedMessageBlocks } from "../threads/message-blocks.js";
import type { SidebarPreviewMessage } from "../threads/preview-messages.js";
import { previewFromBlocks } from "../threads/thread-listing.js";

/** Messages scanned per page; enough to skip a short peer-run tail. */
const BOT_PREVIEW_WINDOW = 16;
const BOT_PREVIEW_PAGES = 5;

interface OutlineRow {
  id: string;
  threadId: string;
  seq: number;
  role: string;
  runId: string | null;
  replyToMessageId: string | null;
  createdAt: Date;
  kinds: string[];
  /** Present when sealed peer metadata is needed to decide visibility. */
  blocks: Prisma.JsonValue | null;
}

interface ScannedMessage {
  id: string;
  threadId: string;
  seq: number;
  role: string;
  runId?: string;
  replyToMessageId: string | null;
  createdAt: Date;
  blocks: MessageBlock[];
  /** False while `blocks` holds only each block's kind. */
  loaded: boolean;
}

/**
 * The newest page of messages per thread, before `beforeSeq` when given. Most visibility decisions
 * need only block kinds. Use the sealed blocks for peer receipts and inline peer answers.
 */
async function messageOutlines(
  prisma: PrismaClient,
  pages: Array<{ threadId: string; beforeSeq: number | null }>,
): Promise<Map<string, ScannedMessage[]>> {
  const rows =
    pages.length === 0
      ? []
      : await prisma.$queryRaw<OutlineRow[]>(Prisma.sql`
          SELECT m.id, m."threadId", m.seq, m.role, m."runId", m."replyToMessageId", m."createdAt",
            jsonb_path_query_array(m.blocks, '$[*].kind') AS kinds,
            CASE WHEN m.blocks @> '[{"kind":"bot_message_received"}]'
                   OR m.blocks @> '[{"kind":"text","peerInline":true}]'
                 THEN m.blocks END AS blocks
          FROM unnest(
            ${pages.map((page) => page.threadId)}::text[],
            ${pages.map((page) => page.beforeSeq)}::int[]
          ) AS t(id, before)
          CROSS JOIN LATERAL (
            SELECT id, "threadId", seq, role, "runId", "replyToMessageId", "createdAt", blocks
            FROM messages
            WHERE "threadId" = t.id AND (t.before IS NULL OR seq < t.before)
            ORDER BY seq DESC
            LIMIT ${BOT_PREVIEW_WINDOW}
          ) m
          ORDER BY m."threadId", m.seq DESC
        `);
  const visibilityRows = rows.filter((row) => row.blocks !== null);
  await contentEncryptionOf(prisma)?.openRows("Message", visibilityRows);
  const byThread = new Map<string, ScannedMessage[]>();
  for (const row of rows) {
    const message: ScannedMessage = {
      id: row.id,
      threadId: row.threadId,
      seq: row.seq,
      role: row.role,
      runId: row.runId ?? undefined,
      replyToMessageId: row.replyToMessageId,
      createdAt: row.createdAt,
      blocks:
        row.blocks === null
          ? row.kinds.map((kind) => ({ kind }) as MessageBlock)
          : storedMessageBlocks(row),
      loaded: row.blocks !== null,
    };
    const list = byThread.get(row.threadId);
    if (list) list.push(message);
    else byThread.set(row.threadId, [message]);
  }
  return byThread;
}

/** Sorts runs into peer and background runs, whose messages chat hides; each id is read once. */
function hiddenRuns(prisma: PrismaClient) {
  const knownPeerRunIds = new Set<string>();
  const backgroundRunIds = new Set<string>();
  const checked = new Set<string>();
  return {
    visibility: { knownPeerRunIds, backgroundRunIds, includeDelegatedReplyText: false },
    async classify(ids: string[]) {
      const missing = [...new Set(ids)].filter((id) => !checked.has(id));
      if (missing.length === 0) return;
      const rows = await prisma.run.findMany({
        where: {
          id: { in: missing },
          trigger: { in: ["bot_message", ...BACKGROUND_RUN_TRIGGERS] },
        },
        select: { id: true, trigger: true },
      });
      for (const row of rows) {
        if (isBackgroundRunTrigger(row.trigger)) backgroundRunIds.add(row.id);
        else knownPeerRunIds.add(row.id);
      }
      for (const id of missing) checked.add(id);
    },
  };
}

/**
 * Sidebar preview text per bot thread: the newest user-visible message with text, read page by
 * page. Only the messages the preview is taken from are loaded in full.
 */
export async function botThreadPreviews(
  prisma: PrismaClient,
  threadIds: string[],
  runs = hiddenRuns(prisma),
) {
  let pages = await messageOutlines(
    prisma,
    threadIds.map((threadId) => ({ threadId, beforeSeq: null })),
  );
  const newestAt = new Map(
    [...pages].flatMap(([threadId, messages]) =>
      messages[0] ? [[threadId, messages[0].createdAt] as const] : [],
    ),
  );
  const previews = new Map<string, string>();
  // Threads whose preview is the bot's own message rather than the user's.
  const fromBot = new Set<string>();
  for (let page = 1; pages.size > 0; page++) {
    await runs.classify(
      [...pages.values()].flat().flatMap((message) => (message.runId ? [message.runId] : [])),
    );
    const visibleByThread = new Map(
      [...pages].map(([threadId, messages]) => [
        threadId,
        userVisibleMessages(messages, runs.visibility),
      ]),
    );
    const exhausted: string[] = [];
    let scanning = [...visibleByThread.keys()];
    // Usually the first candidate has text; when it does not, read the rest of the page at once.
    for (let round = 0; scanning.length > 0; round++) {
      const unloaded = new Map<string, ScannedMessage>();
      for (const threadId of scanning) {
        const candidates: ScannedMessage[] = [];
        for (const message of visibleByThread.get(threadId) ?? []) {
          if (!message.loaded) {
            candidates.push(message);
            if (round === 0) break;
            continue;
          }
          if (candidates.length > 0) continue;
          const preview = previewFromBlocks(message.blocks);
          if (preview) {
            previews.set(threadId, preview);
            if (message.role === "bot") fromBot.add(threadId);
            break;
          }
        }
        for (const message of candidates) unloaded.set(message.id, message);
        if (candidates.length === 0 && !previews.has(threadId)) exhausted.push(threadId);
      }
      if (unloaded.size === 0) break;
      const loaded = await prisma.message.findMany({
        where: { id: { in: [...unloaded.keys()] } },
        select: { id: true, blocks: true },
      });
      const blocksById = new Map(loaded.map((row) => [row.id, storedMessageBlocks(row)]));
      for (const message of unloaded.values()) {
        // A message deleted since the outline read has nothing to preview.
        message.blocks = blocksById.get(message.id) ?? [];
        message.loaded = true;
      }
      scanning = [...new Set([...unloaded.values()].map((message) => message.threadId))];
    }
    if (page === BOT_PREVIEW_PAGES) break;
    pages = await messageOutlines(
      prisma,
      exhausted.flatMap((threadId) => {
        const oldest = pages.get(threadId)?.at(-1);
        return oldest ? [{ threadId, beforeSeq: oldest.seq }] : [];
      }),
    );
  }
  return { previews, fromBot, newestAt };
}

/**
 * Preview text from each thread's newest message, already read: one message per thread when it
 * shows text. Only a thread whose newest message is hidden or has none is read page by page, like
 * the active Space's, so its row shows the same text there.
 */
export async function newestBotThreadPreviews(
  prisma: PrismaClient,
  newest: readonly SidebarPreviewMessage[],
) {
  const runs = hiddenRuns(prisma);
  await runs.classify(newest.flatMap((message) => (message.runId ? [message.runId] : [])));
  const previews = new Map<string, string>();
  const fromBot = new Set<string>();
  const scan: string[] = [];
  for (const message of newest) {
    const [visible] = userVisibleMessages(
      [
        {
          id: message.id,
          role: message.role,
          runId: message.runId ?? undefined,
          replyToMessageId: message.replyToMessageId,
          blocks: storedMessageBlocks(message),
        },
      ],
      runs.visibility,
    );
    const preview = visible ? previewFromBlocks(visible.blocks) : "";
    if (!visible || !preview) {
      scan.push(message.threadId);
      continue;
    }
    previews.set(message.threadId, preview);
    if (visible.role === "bot") fromBot.add(message.threadId);
  }
  if (scan.length > 0) {
    const older = await botThreadPreviews(prisma, scan, runs);
    for (const [threadId, preview] of older.previews) previews.set(threadId, preview);
    for (const threadId of older.fromBot) fromBot.add(threadId);
  }
  return { previews, fromBot };
}
