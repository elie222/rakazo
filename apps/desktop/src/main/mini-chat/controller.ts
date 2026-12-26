import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  createRefreshCoalescer,
  deadlineSignal,
  followStream,
  isRetryableError,
  nextChatWake,
  plainTextFromMarkdown,
  sliceWellFormed,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { MiniChatPipe } from "./helper.js";
import { miniChatError, miniChatLabels } from "./labels.js";
import { loadMessageImage, loadPhoto } from "./photos.js";
import type { MenuAnchor, MiniChatAction, MiniChatUpdate } from "./protocol.js";
import { miniChatAction, miniChatUpdate } from "./protocol.js";
import type { MenuBot } from "./roster.js";
import { cachePhoto, panelBots, rosterForSpace } from "./roster.js";
import { createMiniRpc } from "./rpc.js";
import { followMiniChat, miniChatPages } from "./thread.js";

type Options = {
  origin: string;
  spaceId: string | null;
  fetch: Parameters<typeof createMiniRpc>[1];
  anchor: () => MenuAnchor | undefined;
  reveal: (botId: string) => void;
  previewSource: () => "page" | "background" | undefined;
  coverTray: (covered: boolean) => void;
  changed: () => void;
  failed: () => void;
  start: (receive: (value: unknown) => void, failed: () => void) => MiniChatPipe;
};

/** A single authenticated Space. A login or Space change retires the entire instance. */
export function createMiniChat(options: Options) {
  const session = randomUUID();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let account: Awaited<ReturnType<typeof discover>> | undefined;
  let bots = new Map<string, MenuBot>();
  let selection: ReturnType<typeof followMiniChat> | undefined;
  let wake: NodeJS.Timeout | undefined;
  let pipe: MiniChatPipe | undefined;
  let ready = false;
  let completion: { threadId: string; text: string; lastId?: string } | undefined;
  let lastRoster: { labels: ReturnType<typeof miniChatLabels>; bots: MenuBot[] } | undefined;

  async function discover(feedSignal: AbortSignal) {
    const { origin, fetch, spaceId } = options;
    const me = await createMiniRpc(origin, fetch, spaceId).me(undefined, { signal: feedSignal });
    feedSignal.throwIfAborted();
    if (!me.userId || !me.spaceId || (spaceId && me.spaceId !== spaceId)) {
      throw Object.assign(new Error("Invalid menu bar account"), { status: 401 });
    }
    const scope = {
      session,
      userId: me.userId,
      spaceId: me.spaceId,
      streamReplies: me.chatPreferences?.streamReplies ?? false,
    };
    const rpc = createMiniRpc(origin, fetch, me.spaceId, me.userId);
    return { scope, rpc, pages: miniChatPages(rpc.threads, scope, write) };
  }

  function close() {
    completion = undefined;
    account?.pages.close();
    selection?.close();
    selection = undefined;
  }
  function stopPanel() {
    close();
    options.coverTray(false);
    pipe?.stop();
    pipe = undefined;
    ready = false;
    lastRoster = undefined;
  }
  function dispose() {
    if (signal.aborted) return;
    lifetime.abort();
    stopFeed();
    refreshes.dispose();
    clearTimeout(wake);
    stopPanel();
    bots.clear();
  }
  function fail() {
    if (signal.aborted) return;
    dispose();
    options.failed();
  }
  function write(update: MiniChatUpdate, retained = 0) {
    if (!ready || !pipe) return false;
    // Some completion notices (for example, a suggestion for a reviewer)
    // have no corresponding message. Preserve the notice until a matching
    // reply or a newer message arrives, without inserting it into history.
    if (
      completion &&
      (update.type === "preview" || update.type === "thread") &&
      update.threadId === completion.threadId
    ) {
      const latest = update.messages.at(-1);
      if (
        latest &&
        ((completion.lastId && completion.lastId !== latest.id) ||
          plainTextFromMarkdown(latest.text).startsWith(completion.text))
      ) {
        completion = undefined;
      } else {
        completion.lastId = latest?.id;
        update = { ...update, separateNotice: true };
      }
    }
    // Keep the full transcript for notices and access checks. Only the pipe omits unchanged rows.
    if (update.type === "thread" && retained)
      update = { ...update, retained, messages: update.messages.slice(retained) };
    const parsed = miniChatUpdate.safeParse(update);
    if (parsed.success && pipe.write(parsed.data)) return true;
    if (parsed.success || update.type !== "preview") fail();
    return false;
  }
  function showRoster() {
    if (signal.aborted) return;
    if (!bots.size) {
      if (pipe) {
        stopPanel();
        options.changed();
      }
      return;
    }
    if (pipe) {
      if (!ready) return;
      const roster = { labels: miniChatLabels(), bots: [...bots.values()] };
      if (isDeepStrictEqual(roster, lastRoster)) return;
      const rows = panelBots(roster.bots, lastRoster?.bots);
      lastRoster = roster;
      write({ type: "roster", session, labels: roster.labels, bots: rows });
      return;
    }
    try {
      const next = options.start((value) => {
        if (signal.aborted || next !== pipe) return;
        if (!ready && (value as { type?: unknown })?.type === "ready") {
          ready = true;
          showRoster();
          options.changed();
          return;
        }
        const action = miniChatAction.safeParse(value);
        if (ready && action.success && action.data.session === session) receive(action.data);
      }, fail);
      pipe = next;
    } catch {
      fail();
    }
  }

  const refreshes = createRefreshCoalescer(async () => {
    if (!account || signal.aborted) return;
    const { scope, rpc, pages } = account;
    const list = await rpc.bots.list(undefined, { signal });
    if (signal.aborted) return;
    const now = Date.now();
    const previous = bots;
    bots = rosterForSpace(list, scope.spaceId, previous, now);
    clearTimeout(wake);
    const next = nextChatWake(list, now);
    if (next !== null) wake = setTimeout(refresh, Math.min(next - now, 2147483647));
    if (selection && bots.get(selection.botId)?.threadId !== selection.threadId) close();
    else pages.update(bots);
    showRoster();
    // File references can arrive instead of inline photos. Publish the strip immediately,
    // then update it once for the batch. Repeated roster signals reuse the same version.
    const pending: Promise<void>[] = [];
    for (const { id, version } of bots.values()) {
      if (!version || previous.get(id)?.version === version) continue;
      pending.push(
        loadPhoto(options, scope, id, version, signal).then((photo) => {
          if (photo && !signal.aborted) cachePhoto(bots, id, version, photo);
        }),
      );
    }
    if (pending.length) void Promise.all(pending).then(showRoster);
  });
  function refresh() {
    void refreshes.invalidate().catch((error) => {
      if (!isRetryableError(error)) fail();
    });
  }

  function error(botId: string, details: { nonce?: string; older?: true } = {}) {
    write({ type: "error", session, botId, ...details, message: miniChatError(!!details.nonce) });
  }
  async function send({ botId, threadId, nonce, text }: Extract<MiniChatAction, { type: "send" }>) {
    if (!account || !selection?.current?.canSend) return error(botId, { nonce });
    const current = () => !signal.aborted && bots.get(botId)?.threadId === threadId;
    try {
      const { seq } = await account.rpc.threads.send(
        { botId, expectedThreadId: threadId, clientNonce: nonce, text },
        { signal },
      );
      if (current()) {
        write({ type: "sent", session, botId, nonce, seq });
        refresh();
      }
    } catch {
      if (current()) error(botId, { nonce });
    }
  }
  function receive(action: MiniChatAction) {
    if (action.type === "tray") {
      options.coverTray(action.covered);
      if (!action.covered && action.nonce)
        write({ type: "restored", session, nonce: action.nonce });
      return;
    }
    if (action.type === "close") return close();
    const { botId, threadId } = action;
    const bot = bots.get(botId);
    if (!account || !bot || bot.threadId !== threadId) return;
    const { rpc, pages, scope } = account;
    if (action.type === "select") {
      if (completion?.threadId !== threadId) completion = undefined;
      selection?.close();
      selection = followMiniChat(
        rpc.threads,
        { ...scope, botId, threadId },
        write,
        (details) => error(botId, details),
        pages.select(bot, bots),
      );
      return;
    }
    const target = selection ?? pages.notice;
    if (target?.botId !== botId || target.threadId !== threadId) return;
    if (action.type === "open") return options.reveal(botId);
    if (action.type === "image")
      return void target.image(action, (signal) =>
        loadMessageImage(options, scope, botId, action.artifactId, signal),
      );
    if (!selection) return;
    if (action.type === "older") return void selection.older();
    if (action.type === "send") return void send(action);
    const { displayedSeq } = action;
    if (displayedSeq !== selection.current?.displayedSeq) return;
    const owner = selection;
    const { threads } = rpc;
    // markRead resolves the bot's current conversation on the server. Check
    // that target again and cancel the write if this selection is retired.
    const readSignal = deadlineSignal(5000, owner.signal);
    void bestEffort(
      "mark menu bar chat read",
      threads.head({ botId }, { signal: readSignal }).then(async (head) => {
        if (readSignal.aborted || selection !== owner) return;
        if (head.threadId !== owner.threadId) return refresh();
        if (owner.current?.displayedSeq !== displayedSeq) return;
        await threads.markRead({ botId, displayedSeq }, { signal: readSignal });
        refresh();
      }),
      owner.signal,
    );
  }

  function preview(bot: MenuBot, body: string, kind: "message" | "completion") {
    // An open conversation can't display another alert, so leave it with the browser.
    if (!account || !ready || selection || !bot.notifyOnFinish || !body.trim()) return false;
    const { pages } = account;
    if (pages.notice && pages.notice.botId !== bot.id) return false;
    const anchor = options.anchor();
    if (!anchor) return false;
    const text = sliceWellFormed(body, 1024);
    if (!write({ type: "alert", session, botId: bot.id, threadId: bot.threadId, text, anchor })) {
      return false;
    }
    completion =
      kind === "completion"
        ? {
            threadId: bot.threadId,
            text: plainTextFromMarkdown(text)
              .replace(/(?:…|\.\.\.)$/, "")
              .trim(),
          }
        : undefined;
    pages.preview(bot);
    return true;
  }

  function alert(tag: string, body: string, title: string) {
    if (options.previewSource() !== "page") return false;
    // Failures and cancellations also use the bare thread ID, with a different title.
    for (const bot of bots.values()) {
      if (tag === bot.threadId && title === bot.name) return preview(bot, body, "message");
      if (tag === `${bot.threadId}:completion`) return preview(bot, body, "completion");
    }
    return false;
  }

  // Pin every request after discovery, including reconnects, to the same user and Space.
  const stopFeed = followStream(
    async (feedSignal) => {
      account ??= await discover(feedSignal);
      const events = account.rpc.notifications.subscribe(undefined, { signal: feedSignal });
      await Promise.all([events, refreshes.invalidate()]);
      return events;
    },
    (frame) => {
      if (frame.type === "roster" || frame.type === "organizations") refresh();
      const notice = frame.alert;
      if (
        options.previewSource() !== "background" ||
        notice?.kind !== "completion" ||
        notice.groupId ||
        notice.externalConversationId ||
        notice.spaceId !== account?.scope.spaceId
      )
        return;
      const bot = bots.get(notice.botId);
      if (bot && bot.threadId === notice.threadId) preview(bot, notice.body, "completion");
    },
    fail,
  );
  return {
    get ready() {
      return ready;
    },
    alert,
    dispose,
    refresh,
    showRoster,
    toggle() {
      const anchor = options.anchor();
      return !!anchor && write({ type: "toggle", session, anchor });
    },
  };
}
