import { toUSVString } from "node:util";
import type { ContractRouterClient } from "@orpc/contract";
import type { AppContract, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { isAttachmentImageMimeType, visibleTranscriptBlock } from "@rakazo/contracts";
import {
  activeThreadRuns,
  channelMessageSender,
  createRefreshCoalescer,
  isComposingProgress,
  isDurableMessage,
  isOwnMessage,
  isQuestionAskBlock,
  isRetryableError,
  isRunWaitingOnUser,
  isRunWorking,
  isThreadSnapshotEvent,
  isTimeoutError,
  needsThreadSnapshotAfterEvent,
  newestMessageSeq,
  prependThreadHistoryPage,
  previewMessageText,
  productTextLines,
  ResponseTooLargeError,
  reconcileRefreshedThread,
  reduceThreadSnapshot,
  requestDeadline,
  runThreadSubscription,
  userVisibleMessages,
  withAbort,
  withLiveStreamingProgress,
} from "@rakazo/core";
import { t } from "../i18n.js";
import type { MiniChatAction, MiniChatUpdate } from "./protocol.js";
import { miniImageMaxCount, miniTranscriptBytes, miniTranscriptRows } from "./protocol.js";

export type MiniRpc = Pick<
  ContractRouterClient<AppContract>["threads"],
  "get" | "head" | "messages" | "subscribe" | "send" | "markRead"
>;
type ThreadUpdate = Extract<MiniChatUpdate, { type: "thread" }>;
type ImageRequest = Extract<MiniChatAction, { type: "image" }>;
type ImageUpdate = Extract<MiniChatUpdate, { type: "image" }>;
type Row = ThreadUpdate["messages"][number];
type Target = { session: string; userId: string; spaceId: string; botId: string; threadId: string };
type RowCache = WeakMap<ThreadMessage, { row: Row; bytes: number }>;

function miniRow(message: ThreadMessage, userId: string): Row | undefined {
  if (message.role === "system") return;
  const images = new Set<string>();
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
  let body = lines.join("\n").trim();
  if (!body) {
    if (!isDurableMessage(message)) return;
    if (!images.size) {
      const open = t("Open in Rakazo");
      body = previewMessageText(message, { photo: open, attachment: open, message: open });
    }
  }
  const sender = channelMessageSender(message.blocks);
  const outgoing = !sender && isOwnMessage(message, userId);
  const name = !outgoing && message.role === "user" ? (sender ?? message.author?.name) : undefined;
  return {
    id: message.id,
    text: toUSVString([name, body].filter(Boolean).join(": ")),
    outgoing,
    ...(images.size && { images: [...images] }),
  };
}

function miniTranscript(
  snapshot: ThreadSnapshot,
  userId: string,
  cache: RowCache,
  neighbor = false,
) {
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
    let item = cache.get(message);
    if (!item) {
      const row = miniRow(message, userId);
      if (!row) continue;
      const bytes =
        row.text.length > capacity ? capacity + 1 : Buffer.byteLength(JSON.stringify(row)) + 1;
      item = { row, bytes };
      cache.set(message, item);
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

function matches(next: ThreadSnapshot, botId: string, threadId: string, spaceId: string) {
  return (
    next.botId === botId &&
    next.threadId === threadId &&
    !next.groupId &&
    (next.spaceId === undefined || next.spaceId === spaceId) &&
    next.messages.every((message) => message.threadId === threadId)
  );
}

type Bot = Pick<
  Extract<MiniChatUpdate, { type: "roster" }>["bots"][number],
  "id" | "threadId" | "preview" | "updatedAt"
>;
type Page = Omit<Bot, "id"> & { stop: AbortController; pending?: Promise<ThreadSnapshot> };

// Bound both the fetch and the body read, including transports that ignore
// cancellation. Only one-shot reads use this deadline, never the live stream.
async function read<T>(
  parent: AbortSignal,
  request: (options: { signal: AbortSignal; context: { neighbor: boolean } }) => Promise<T>,
  neighbor = false,
) {
  const deadline = requestDeadline(5000, "Menu bar chat read timed out", parent);
  const { signal } = deadline;
  try {
    signal.throwIfAborted();
    return await withAbort(request({ signal, context: { neighbor } }), signal);
  } catch (error) {
    if (signal.aborted && !parent.aborted && isRetryableError(error))
      throw new DOMException(signal.reason.message, "TimeoutError");
    throw error;
  } finally {
    deadline.dispose();
  }
}

function imageReader(
  signal: AbortSignal,
  allowed: (action: ImageRequest) => boolean,
  publish: (update: ImageUpdate) => void,
) {
  const loading = new Set<string>();
  return async (
    action: ImageRequest,
    load: (signal: AbortSignal) => Promise<string | undefined>,
  ) => {
    const key = JSON.stringify([action.messageId, action.artifactId]);
    if (signal.aborted || !allowed(action) || loading.has(key)) return;
    loading.add(key);
    const data = await load(signal);
    loading.delete(key);
    if (!signal.aborted && allowed(action)) publish({ ...action, data });
  };
}

type Notice = {
  botId: string;
  threadId: string;
  latest?: Row;
  stop: AbortController;
  image: ReturnType<typeof imageReader>;
};

/** A notification owns just one read. A selected chat also warms its neighbors.
 * Swift owns display copies once the original snapshots have been released. */
export function miniChatPages(
  threads: Pick<MiniRpc, "get">,
  scope: Omit<Target, "botId" | "threadId"> & { streamReplies: boolean },
  publish: (update: Extract<MiniChatUpdate, { type: "preview" }> | ImageUpdate) => void,
) {
  const pages = new Map<string, Page>();
  let active: string | undefined;
  let notice: Notice | undefined;

  function load({ id: botId, threadId, preview, updatedAt }: Bot) {
    pages.get(botId)?.stop.abort();
    const stop = new AbortController();
    const alert = botId === notice?.botId;
    const neighbor = !alert && botId !== active;
    const pending = read(stop.signal, (options) => threads.get({ botId }, options), neighbor).catch(
      (error) => {
        // Opening an alert or swiping may have promoted a read that is
        // already near its deadline. Give the live request its own budget.
        if (
          !(neighbor || alert) ||
          stop.signal.aborted ||
          active !== botId ||
          !isRetryableError(error) ||
          !(isTimeoutError(error) || (neighbor && error instanceof ResponseTooLargeError))
        )
          throw error;
        return read(stop.signal, (options) => threads.get({ botId }, options));
      },
    );
    const page: Page = { threadId, preview, updatedAt, stop, pending };
    pages.set(botId, page);
    void pending
      .then((next) => {
        page.pending = undefined;
        if (
          stop.signal.aborted ||
          botId === active ||
          !matches(next, botId, threadId, scope.spaceId)
        )
          return;
        const shown = withLiveStreamingProgress(next, scope.streamReplies)!;
        const current = botId === notice?.botId ? notice : undefined;
        const { messages, running } = miniTranscript(shown, scope.userId, new WeakMap(), !current);
        if (current) current.latest = messages.at(-1);
        publish({
          type: "preview",
          session: scope.session,
          botId,
          threadId,
          messages,
          running,
          canSend: false,
          hasMore: false,
          displayedSeq: 0,
        });
      })
      .catch(() => {
        // Speculative reads fail quietly. An active reader handles its own recovery.
        page.pending = undefined;
      });
    return pending;
  }

  function clearNotice() {
    notice?.stop.abort();
    notice = undefined;
  }

  function close() {
    clearNotice();
    active = undefined;
    for (const page of pages.values()) page.stop.abort();
    pages.clear();
  }

  function update(bots: ReadonlyMap<string, Bot>) {
    if (notice) {
      const bot = bots.get(notice.botId);
      if (bot?.threadId !== notice.threadId) return close();
      const page = pages.get(notice.botId);
      if (!page || bot.updatedAt !== page.updatedAt || bot.preview !== page.preview) load(bot);
      return;
    }
    if (!active) return;
    const order = Array.from(bots.keys());
    const index = order.indexOf(active);
    const neighbors = [order[index - 1], order[index + 1]];
    for (const [id, page] of pages) {
      if (id === active) continue;
      const bot = bots.get(id);
      if (
        neighbors.includes(id) &&
        bot?.threadId === page.threadId &&
        bot.preview === page.preview &&
        bot.updatedAt === page.updatedAt
      )
        continue;
      page.stop.abort();
      pages.delete(id);
    }
    for (const id of neighbors) if (id && !pages.has(id)) load(bots.get(id)!);
  }

  return {
    get notice() {
      return notice;
    },
    preview(bot: Bot) {
      // An accepted alert replaces the bubble immediately, including on the
      // same bot. Retire its images before the next transcript can arrive.
      clearNotice();
      const stop = new AbortController();
      notice = {
        botId: bot.id,
        threadId: bot.threadId,
        stop,
        image: imageReader(
          stop.signal,
          ({ messageId, artifactId }) =>
            notice?.latest?.id === messageId && !!notice.latest.images?.includes(artifactId),
          publish,
        ),
      };
      load(bot);
    },
    select(bot: Bot, bots: ReadonlyMap<string, Bot>) {
      clearNotice();
      active = bot.id;
      // A still-running get can change owners. A completed preview can never
      // establish a send target or a subscription cursor.
      const pending = pages.get(bot.id)?.pending ?? load(bot);
      update(bots);
      return pending;
    },
    update,
    close,
  };
}

/** One live direct chat. Closing the panel or selecting another bot retires all its reads. */
export function followMiniChat(
  threads: MiniRpc,
  target: Target,
  publish: (update: ThreadUpdate | ImageUpdate) => void,
  report: (details?: { older: true }) => void,
  streamReplies: boolean,
  initial?: Promise<ThreadSnapshot>,
) {
  const { session, userId, spaceId, botId, threadId } = target;
  const lifetime = new AbortController();
  const signal: AbortSignal = lifetime.signal;
  const rows: RowCache = new WeakMap();
  let snapshot: ThreadSnapshot | null = null;
  let last: ThreadUpdate | undefined;
  let paging = false;
  let reportedTimeout = false;

  function commit(next: ThreadSnapshot | null, history = false) {
    if (signal.aborted || !next) return;
    snapshot = next;
    const shown = withLiveStreamingProgress(next, streamReplies)!;
    const page = miniTranscript(shown, userId, rows);
    // A history page containing only hidden prompts still has to finish loading.
    if (
      !history &&
      last &&
      last.hasMore === page.hasMore &&
      last.canSend === page.canSend &&
      last.running === page.running &&
      last.displayedSeq === page.displayedSeq &&
      last.messages.length === page.messages.length &&
      page.messages.every((row, index) => row === last?.messages[index])
    )
      return;
    last = { type: "thread", session, botId, threadId, ...page };
    publish(last);
  }

  function handleTimeout(error: unknown): never {
    // Leave snapshot recovery to runThreadSubscription. Give an empty panel
    // a retry action without replacing a transcript that is already live.
    if (!signal.aborted && !snapshot && !reportedTimeout && isTimeoutError(error)) {
      reportedTimeout = true;
      report();
    }
    throw error;
  }

  async function refresh() {
    const request = initial ?? read(signal, (options) => threads.get({ botId }, options));
    initial = undefined;
    const next = await request.catch(handleTimeout);
    if (signal.aborted) return null;
    if (!matches(next, botId, threadId, spaceId)) {
      fail();
      return null;
    }
    commit(reconcileRefreshedThread(snapshot, next, null, true).snapshot);
    return next;
  }

  const refreshes = createRefreshCoalescer(refresh);
  function close() {
    refreshes.dispose();
    lifetime.abort();
    last = undefined;
  }
  function fail() {
    if (signal.aborted) return;
    close();
    report();
  }

  void runThreadSubscription({
    signal,
    loadInitial: refresh,
    refresh,
    loadHead: async () => {
      const head = await read(signal, (options) => threads.head({ botId }, options)).catch(
        handleTimeout,
      );
      if (head.threadId !== threadId) fail();
      return head;
    },
    currentSnapshot: () => snapshot,
    subscribe: (cursor, signal) => threads.subscribe({ botId, cursor }, { signal }),
    beforeEvent(event) {
      if (
        event.threadId !== threadId ||
        event.spaceId !== spaceId ||
        ((event.type === "bot.archived" || event.type === "bot.deleted") &&
          (event.payload.childBotId ?? event.botId) === botId)
      )
        fail();
    },
    applyEvent(event) {
      if (isThreadSnapshotEvent(event)) commit(reduceThreadSnapshot(snapshot, event));
    },
    onEvent(event) {
      if (needsThreadSnapshotAfterEvent(event))
        void refreshes.invalidate().catch((error) => {
          // The event has already been applied. A failed catch-up read must
          // not tear down a healthy stream unless access was refused.
          if (!isRetryableError(error)) fail();
        });
    },
  }).then(fail, fail);

  return {
    botId,
    threadId,
    signal,
    get current() {
      return last;
    },
    image: imageReader(
      signal,
      ({ messageId, artifactId }) =>
        !!last?.messages.some((row) => row.id === messageId && row.images?.includes(artifactId)),
      publish,
    ),
    async older() {
      if (paging || !last?.hasMore || snapshot?.olderCursor == null) return;
      const before = snapshot.olderCursor;
      paging = true;
      try {
        const page = await read(signal, (options) => threads.messages({ botId, before }, options));
        if (signal.aborted) return;
        if (
          page.threadId !== threadId ||
          page.messages.some((message) => message.threadId !== threadId)
        )
          return fail();
        if (snapshot.olderCursor === before) commit(prependThreadHistoryPage(snapshot, page), true);
      } catch (error) {
        if (signal.aborted) return;
        if (!isRetryableError(error)) return fail();
        report({ older: true });
      } finally {
        paging = false;
      }
    },
    close,
  };
}
