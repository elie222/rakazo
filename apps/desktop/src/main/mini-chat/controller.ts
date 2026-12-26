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
import type { Rectangle } from "electron";
import type { MiniChatPipe } from "./helper.js";
import { miniChatError, miniChatLabels } from "./labels.js";
import { loadMessageImage, loadPhoto } from "./photos.js";
import type { MiniChatAction, MiniChatUpdate } from "./protocol.js";
import { miniChatAction, miniChatUpdate } from "./protocol.js";
import { cachePhoto, panelBots, rosterForSpace } from "./roster.js";
import { createMiniRpc } from "./rpc.js";
import { followMiniChat, miniChatPages } from "./thread.js";

type Options = {
  origin: string;
  spaceId: string | null;
  fetch: Parameters<typeof createMiniRpc>[1];
  anchor: () => Rectangle | undefined;
  reveal: (botId: string) => void;
  standalone: () => boolean;
  previews: () => boolean;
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
  let identity: { userId: string; spaceId: string; streamReplies: boolean } | undefined;
  let client: ReturnType<typeof createMiniRpc> | undefined;
  let bots: ReturnType<typeof rosterForSpace> = new Map();
  let selection: ReturnType<typeof followMiniChat> | undefined;
  let pages: ReturnType<typeof miniChatPages> | undefined;
  let wake: NodeJS.Timeout | undefined;
  let pipe: MiniChatPipe | undefined;
  let ready = false;
  let completion: { threadId: string; text: string; lastId?: string } | undefined;
  let roster: Extract<MiniChatUpdate, { type: "roster" }> | undefined;
  let lastRoster: unknown[] = [];

  function close() {
    completion = undefined;
    pages?.close();
    selection?.close();
    selection = undefined;
  }
  function stopPanel() {
    close();
    options.coverTray(false);
    pipe?.stop();
    pipe = undefined;
    ready = false;
    roster = undefined;
    lastRoster = [];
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
  function write(update: MiniChatUpdate) {
    if (!ready || !pipe) return;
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
    const parsed = miniChatUpdate.safeParse(update);
    if (!parsed.success && update.type === "preview") return;
    if (!parsed.success || !pipe.write(parsed.data)) fail();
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
    const labels = miniChatLabels();
    const key = [labels, ...bots.values()];
    if (isDeepStrictEqual(key, lastRoster)) return;
    lastRoster = key;
    roster = { type: "roster", session, bots: panelBots(bots), labels };
    if (pipe) return write(roster);
    try {
      const next = options.start((value) => {
        if (signal.aborted || next !== pipe) return;
        if (!ready && (value as { type?: unknown })?.type === "ready" && roster) {
          ready = true;
          write(roster);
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
    if (!identity || !client || signal.aborted) return;
    const list = await client.bots.list(undefined, { signal });
    if (signal.aborted) return;
    const now = Date.now();
    const previous = bots;
    bots = rosterForSpace(list, identity.spaceId, previous, now);
    clearTimeout(wake);
    const next = nextChatWake(list, now);
    if (next !== null) wake = setTimeout(refresh, Math.min(next - now, 2147483647));
    if (selection && bots.get(selection.botId)?.threadId !== selection.threadId) close();
    else pages?.update(bots);
    showRoster();
    // File references can arrive instead of inline photos. Publish the strip immediately,
    // then update it once for the batch. Repeated roster signals reuse the same version.
    const pending: Promise<void>[] = [];
    for (const { id, version } of bots.values()) {
      if (!version || previous.get(id)?.version === version) continue;
      pending.push(
        loadPhoto(options, identity, id, version, signal).then((photo) => {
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
  function select(botId: string) {
    const bot = bots.get(botId);
    if (!identity || !client || !bot || !pages) return;
    if (completion?.threadId !== bot.threadId) completion = undefined;
    selection?.close();
    selection = followMiniChat(
      client.threads,
      {
        session,
        userId: identity.userId,
        spaceId: identity.spaceId,
        botId,
        threadId: bot.threadId,
      },
      write,
      (details) => error(botId, details),
      identity.streamReplies,
      pages.select(bot, bots),
    );
  }
  async function send({ botId, threadId, nonce, text }: Extract<MiniChatAction, { type: "send" }>) {
    if (!client || !selection?.current?.canSend) return error(botId, { nonce });
    const current = () => !signal.aborted && bots.get(botId)?.threadId === threadId;
    try {
      await client.threads.send(
        { botId, expectedThreadId: threadId, clientNonce: nonce, text },
        { signal },
      );
      if (current()) {
        write({ type: "sent", session, botId, nonce });
        refresh();
      }
    } catch {
      if (current()) error(botId, { nonce });
    }
  }
  function receive(action: MiniChatAction) {
    if (action.type === "tray") {
      options.coverTray(action.covered);
      if (
        !action.covered &&
        action.nonce &&
        !pipe?.write({ type: "restored", session, nonce: action.nonce })
      )
        fail();
      return;
    }
    if (action.type === "close") return close();
    const { botId } = action;
    const account = identity;
    if (!client || !account || bots.get(botId)?.threadId !== action.threadId) return;
    if (action.type === "select") return select(botId);
    const target = selection ?? pages?.notice;
    if (target?.botId !== botId || target.threadId !== action.threadId) return;
    if (action.type === "open") return options.reveal(botId);
    if (action.type === "image")
      return void target.image(action, (signal) =>
        loadMessageImage(options, account, botId, action.artifactId, signal),
      );
    if (!selection) return;
    if (action.type === "older") return void selection.older();
    if (action.type === "send") return void send(action);
    const { displayedSeq } = action;
    if (displayedSeq !== selection.current?.displayedSeq) return;
    const owner = selection;
    const threads = client.threads;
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

  function alert(tag: string, body: string, title?: string) {
    // A selected panel can't present a new alert. A completion may have no
    // matching chat message, so leave the browser notification intact.
    if (!options.previews() || !ready || !pipe || !pages || selection || !body.trim()) return false;
    const bot = Array.from(bots.values()).find(
      // The open chat uses its bare thread ID for failures and cancellations
      // too. Only a normal message uses the unadorned bot name as its title.
      (b) => (tag === b.threadId && title === b.name) || tag === `${b.threadId}:completion`,
    );
    if (!bot?.notifyOnFinish) return false;
    if (pages.notice && pages.notice.botId !== bot.id) return false;
    const anchor = options.anchor();
    if (!anchor) return false;
    const accepted = pipe.write({
      type: "alert",
      session,
      botId: bot.id,
      threadId: bot.threadId,
      text: sliceWellFormed(body, 1024),
      anchor,
    });
    if (accepted) {
      completion =
        tag === `${bot.threadId}:completion`
          ? {
              threadId: bot.threadId,
              text: plainTextFromMarkdown(body)
                .replace(/(?:…|\.\.\.)$/, "")
                .trim(),
            }
          : undefined;
      pages.preview(bot);
    }
    return accepted;
  }

  // Pin every request after discovery, including reconnects, to the same user and Space.
  const stopFeed = followStream(
    async (feedSignal) => {
      if (!identity) {
        const me = await createMiniRpc(options.origin, options.fetch, options.spaceId).me(
          undefined,
          { signal: feedSignal },
        );
        feedSignal.throwIfAborted();
        if (!me.userId || !me.spaceId || (options.spaceId && me.spaceId !== options.spaceId)) {
          throw Object.assign(new Error("Invalid menu bar account"), { status: 401 });
        }
        identity = {
          userId: me.userId,
          spaceId: me.spaceId,
          streamReplies: me.chatPreferences?.streamReplies ?? false,
        };
        client = createMiniRpc(options.origin, options.fetch, me.spaceId, me.userId);
        pages = miniChatPages(client.threads, { session, ...identity }, write);
      }
      const rpc = client!;
      const events = rpc.notifications.subscribe(undefined, { signal: feedSignal });
      await Promise.all([events, refreshes.invalidate()]);
      return events;
    },
    (frame) => {
      if (frame.type === "roster" || frame.type === "organizations") refresh();
      const notice = frame.alert;
      // While a page exists its notification decision already accounts for focus, mute and calls.
      if (
        options.standalone() &&
        notice?.kind === "completion" &&
        !notice.groupId &&
        !notice.externalConversationId &&
        notice.spaceId === identity?.spaceId &&
        bots.get(notice.botId)?.threadId === notice.threadId
      )
        alert(`${notice.threadId}:completion`, notice.body);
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
      return !!(ready && anchor && pipe?.write({ type: "toggle", session, anchor }));
    },
  };
}
