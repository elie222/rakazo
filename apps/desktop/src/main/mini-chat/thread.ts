import { isDeepStrictEqual } from "node:util";
import type { ContractRouterClient } from "@orpc/contract";
import type { AppContract, ThreadMessagePage, ThreadSnapshot } from "@rakazo/contracts";
import {
  createRefreshCoalescer,
  isRetryableError,
  isThreadSnapshotEvent,
  isTimeoutError,
  needsThreadSnapshotAfterEvent,
  prependThreadHistoryPage,
  ResponseTooLargeError,
  reconcileRefreshedThread,
  reduceThreadSnapshot,
  runThreadSubscription,
} from "@rakazo/core";
import type { MiniChatAction, MiniChatUpdate } from "./protocol.js";
import { readThread } from "./rpc.js";
import type { RowCache } from "./transcript.js";
import { miniTranscript } from "./transcript.js";

export type MiniRpc = Pick<
  ContractRouterClient<AppContract>["threads"],
  "get" | "head" | "messages" | "subscribe"
>;
type ThreadUpdate = Extract<MiniChatUpdate, { type: "thread" }>;
type ImageRequest = Extract<MiniChatAction, { type: "image" }>;
type ImageUpdate = Extract<MiniChatUpdate, { type: "image" }>;
type Row = ThreadUpdate["messages"][number];
type Scope = { session: string; userId: string; spaceId: string; streamReplies: boolean };
type Target = { scope: Scope; botId: string; threadId: string };

function belongsToThread(page: ThreadMessagePage, threadId: string) {
  return (
    page.threadId === threadId && page.messages.every((message) => message.threadId === threadId)
  );
}

function matches(next: ThreadSnapshot, botId: string, threadId: string, spaceId: string) {
  return (
    next.botId === botId &&
    !next.groupId &&
    (next.spaceId === undefined || next.spaceId === spaceId) &&
    belongsToThread(next, threadId)
  );
}

type Bot = Pick<
  Extract<MiniChatUpdate, { type: "roster" }>["bots"][number],
  "id" | "threadId" | "preview" | "updatedAt"
>;
type Page = Omit<Bot, "id"> & { stop: AbortController; pending?: Promise<ThreadSnapshot> };
const neighborResponseBytes = 2 * 1024 * 1024;

function pageMatches(page: Page, bot: Bot) {
  return (
    page.threadId === bot.threadId &&
    page.preview === bot.preview &&
    page.updatedAt === bot.updatedAt
  );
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
  scope: Scope,
  publish: (update: Extract<MiniChatUpdate, { type: "preview" }> | ImageUpdate) => void,
) {
  const pages = new Map<string, Page>();
  let active: string | undefined;
  let notice: Notice | undefined;

  function load({ id: botId, threadId, preview, updatedAt }: Bot) {
    pages.get(botId)?.stop.abort();
    const stop = new AbortController();
    const speculative = botId !== active;
    const neighbor = speculative && botId !== notice?.botId;
    const get = (maxBytes?: number) =>
      readThread(stop.signal, (options) => threads.get({ botId }, options), maxBytes);
    const pending = get(neighbor ? neighborResponseBytes : undefined).catch((error) => {
      // Only a preview promoted while in flight gets a fresh live read budget.
      const promoted = speculative && active === botId && !stop.signal.aborted;
      const exhausted =
        isTimeoutError(error) || (neighbor && error instanceof ResponseTooLargeError);
      if (promoted && exhausted && isRetryableError(error)) return get();
      throw error;
    });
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
        const current = botId === notice?.botId ? notice : undefined;
        const { messages, running } = miniTranscript(next, { ...scope, neighbor: !current });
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
          displayedSeq: null,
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
      if (!page || !pageMatches(page, bot)) load(bot);
      return;
    }
    if (!active) return;
    const order = Array.from(bots.keys());
    const index = order.indexOf(active);
    const neighbors = [order[index - 1], order[index + 1]];
    for (const [id, page] of pages) {
      if (id === active) continue;
      const bot = bots.get(id);
      if (bot && neighbors.includes(id) && pageMatches(page, bot)) continue;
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
  publish: (update: ThreadUpdate | ImageUpdate, retained?: number) => void,
  report: (details?: { older: true }) => void,
  initial: Promise<ThreadSnapshot>,
) {
  const { scope, botId, threadId } = target;
  const { session, spaceId } = scope;
  const lifetime = new AbortController();
  const signal: AbortSignal = lifetime.signal;
  const cache: RowCache = new WeakMap();
  let firstRead: Promise<ThreadSnapshot> | undefined = initial;
  let snapshot: ThreadSnapshot | null = null;
  let last: ThreadUpdate | undefined;
  let paging = false;
  let reportedTimeout = false;
  let finishLoading!: () => void;
  const loaded = new Promise<void>((resolve) => {
    finishLoading = resolve;
  });

  function commit(next: ThreadSnapshot | null, history = false) {
    if (signal.aborted || !next) return;
    snapshot = next;
    const page = miniTranscript(next, { ...scope, cache });
    let retained = 0;
    if (last) {
      const limit = Math.min(last.messages.length, page.messages.length);
      while (retained < limit) {
        const before = last.messages[retained];
        const row = page.messages[retained];
        // Cached rows share identity. Overflow links and refreshed snapshots may not.
        if (before !== row && !isDeepStrictEqual(before, row)) break;
        retained++;
      }
    }
    // A history page containing only hidden prompts still has to finish loading.
    if (
      !history &&
      last &&
      last.hasMore === page.hasMore &&
      last.canSend === page.canSend &&
      last.running === page.running &&
      last.displayedSeq === page.displayedSeq &&
      last.messages.length === retained &&
      page.messages.length === retained
    )
      return;
    last = { type: "thread", session, botId, threadId, ...page };
    publish(last, retained);
    finishLoading();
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
    const request = firstRead ?? readThread(signal, (options) => threads.get({ botId }, options));
    firstRead = undefined;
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
    finishLoading();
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
      const head = await readThread(signal, (options) => threads.head({ botId }, options)).catch(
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
    preferencesChanged() {
      commit(snapshot);
    },
    get current() {
      return last;
    },
    /** The open request a card showed. A tap on a notice can come before the first page. */
    async request(id: string) {
      await loaded;
      const row = last?.messages.find((message) => message.request?.id === id);
      const runId = snapshot?.messages.find((message) => message.id === row?.id)?.runId;
      if (!row?.request?.options || !runId) return;
      return { ...row.request, options: row.request.options, messageId: row.id, runId };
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
        const page = await readThread(signal, (options) =>
          threads.messages({ botId, before }, options),
        );
        if (signal.aborted) return;
        if (!belongsToThread(page, threadId)) return fail();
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
