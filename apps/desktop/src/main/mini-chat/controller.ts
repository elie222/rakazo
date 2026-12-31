import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ListedBot, Me } from "@rakazo/contracts";
import {
  ATTACHMENT_IMAGE_MAX_EDGE,
  ATTACHMENT_IMAGE_QUALITY,
  attachmentMaxBytes,
  attachmentMaxCount,
  LEGACY_RPC_ATTACHMENT_MAX_BYTES,
} from "@rakazo/contracts";
import {
  ATTACHMENT_EXTENSION_MIME_TYPES,
  createRefreshCoalescer,
  deadlineSignal,
  errorCode,
  followStream,
  inferAttachmentMimeType,
  isImageInputConfirmation,
  isRetryableError,
  nextChatWake,
  plainTextFromMarkdown,
  sliceWellFormed,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { miniChatError, miniChatLabels } from "./labels.js";
import type { MiniChatPipe } from "./panel.js";
import { loadMessageImage, loadPhoto } from "./photos.js";
import type { MenuAnchor, MiniAttachments, MiniChatAction, MiniChatUpdate } from "./protocol.js";
import { miniAttachmentMaxCount, miniChatAction, miniChatUpdate } from "./protocol.js";
import type { MenuBot } from "./roster.js";
import { cachePhoto, panelBots, rosterForSpace } from "./roster.js";
import { createMiniRpc } from "./rpc.js";
import { followMiniChat, miniChatPages } from "./thread.js";

type Options = {
  origin: string;
  spaceId: string | null;
  expectedUserId?: string;
  fetch: Parameters<typeof createMiniRpc>[1];
  anchor: () => MenuAnchor | undefined;
  reveal: (botId: string) => void;
  previewSource: () => "page" | "background" | undefined;
  coverTray: (covered: boolean) => void;
  changed: () => void;
  failed: () => void;
  start: (receive: (value: unknown) => void, failed: () => void) => MiniChatPipe;
};

/** The panel passes files over a pipe and uploads them in one RPC, which has its own limit. */
function attachmentRules(me: Me): MiniAttachments {
  return {
    types: ATTACHMENT_EXTENSION_MIME_TYPES,
    maxBytes: Math.min(attachmentMaxBytes(me), LEGACY_RPC_ATTACHMENT_MAX_BYTES),
    maxCount: Math.min(attachmentMaxCount(me), miniAttachmentMaxCount),
    imageEdge: ATTACHMENT_IMAGE_MAX_EDGE,
    imageQuality: ATTACHMENT_IMAGE_QUALITY,
  };
}

/** A single authenticated Space. A login or Space change retires the entire instance. */
export function createMiniChat(options: Options) {
  const session = randomUUID();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const initial = createMiniRpc(
    options.origin,
    options.fetch,
    options.spaceId,
    options.expectedUserId,
  );
  let account: ReturnType<typeof bindAccount> | undefined;
  let paused = false;
  const dirty = new Set<"roster" | "preferences">();
  let bots = new Map<string, MenuBot>();
  let selection: ReturnType<typeof followMiniChat> | undefined;
  let wake: NodeJS.Timeout | undefined;
  type Panel = { state: "closed" } | { state: "starting" | "ready"; pipe: MiniChatPipe };
  let panel: Panel = { state: "closed" };
  let completion: { threadId: string; text: string; lastId?: string } | undefined;
  let lastRoster:
    | {
        labels: ReturnType<typeof miniChatLabels>;
        attachments: MiniAttachments;
        bots: MenuBot[];
      }
    | undefined;
  const uploads = new Map<string, Promise<string>>();

  function bindAccount(
    userId: string,
    spaceId: string,
    streamReplies: boolean,
    notificationSounds: boolean,
    attachments: MiniAttachments,
  ) {
    const scope = { session, userId, spaceId, streamReplies };
    const rpc = createMiniRpc(options.origin, options.fetch, spaceId, userId);
    const pages = miniChatPages(rpc.threads, scope, write);
    return { scope, rpc, notificationSounds, attachments, pages };
  }

  async function readAccount() {
    const me = await (account?.rpc ?? initial).me(undefined, { signal });
    signal.throwIfAborted();
    const expectedSpace = account?.scope.spaceId ?? options.spaceId;
    if (
      !me.userId ||
      !me.spaceId ||
      (options.expectedUserId && me.userId !== options.expectedUserId) ||
      (expectedSpace && me.spaceId !== expectedSpace) ||
      (account && account.scope.userId !== me.userId)
    ) {
      throw Object.assign(new Error("Invalid menu bar account"), { status: 401 });
    }
    const streamReplies = me.chatPreferences?.streamReplies ?? false;
    const notificationSounds = me.chatPreferences?.notificationSounds === true;
    const attachments = attachmentRules(me);
    if (!account)
      return bindAccount(me.userId, me.spaceId, streamReplies, notificationSounds, attachments);
    account.attachments = attachments;
    if (!dirty.has("preferences")) account.notificationSounds = notificationSounds;
    if (!dirty.has("preferences") && account.scope.streamReplies !== streamReplies) {
      account.scope.streamReplies = streamReplies;
      selection?.preferencesChanged();
    }
    return account;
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
    const previous = panel;
    panel = { state: "closed" };
    if (previous.state !== "closed") previous.pipe.stop();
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
    if (panel.state !== "ready") return false;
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
          [plainTextFromMarkdown(latest.text), ...(latest.files ?? [])].some((line) =>
            line.startsWith(completion!.text),
          ))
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
    if (parsed.success && panel.pipe.write(parsed.data)) return true;
    if (parsed.success || update.type !== "preview") fail();
    return false;
  }
  function showRoster() {
    if (signal.aborted) return;
    if (!account || !bots.size) {
      if (panel.state !== "closed") {
        stopPanel();
        options.changed();
      }
      return;
    }
    if (panel.state !== "closed") {
      if (panel.state !== "ready") return;
      const { attachments } = account;
      const roster = {
        labels: miniChatLabels(attachments),
        attachments,
        bots: [...bots.values()],
      };
      if (isDeepStrictEqual(roster, lastRoster)) return;
      const rows = panelBots(roster.bots, lastRoster?.bots);
      lastRoster = roster;
      write({ type: "roster", session, labels: roster.labels, attachments, bots: rows });
      return;
    }
    try {
      const next = options.start((value) => {
        if (signal.aborted || panel.state === "closed" || next !== panel.pipe) return;
        if (panel.state === "starting" && (value as { type?: unknown })?.type === "ready") {
          panel = { state: "ready", pipe: next };
          showRoster();
          options.changed();
          return;
        }
        const action = miniChatAction.safeParse(value);
        if (panel.state === "ready" && action.success && action.data.session === session)
          receive(action.data);
      }, fail);
      panel = { state: "starting", pipe: next };
    } catch {
      fail();
    }
  }

  const refreshes = createRefreshCoalescer(async () => {
    if (signal.aborted) return;
    const preferences = dirty.delete("preferences");
    const roster = dirty.delete("roster");
    try {
      if (!account || paused || preferences) account = await readAccount();
      if (!roster && !paused) return;
      const list = await account.rpc.bots.list(undefined, { signal });
      if (signal.aborted) return;
      if (paused) {
        // A feed opened during a pause carries roster changes but no alerts or preferences.
        paused = false;
        stopFeed();
        stopFeed = subscribe();
      }
      updateRoster(account, list);
    } catch (error) {
      if (signal.aborted) return;
      if (errorCode(error) === "SPACE_PAUSED") {
        // Even when me is unavailable at startup, roster signals can announce a resume.
        paused = true;
        clearTimeout(wake);
        bots.clear();
        showRoster();
        return;
      }
      // A queued refresh of the other topic must not mask an access refusal.
      if (!isRetryableError(error)) return fail();
      if (preferences) dirty.add("preferences");
      if (roster) dirty.add("roster");
      throw error;
    }
  });

  function updateRoster({ scope, pages }: ReturnType<typeof bindAccount>, list: ListedBot[]) {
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
  }

  function refresh(topic: "roster" | "preferences" = "roster") {
    dirty.add(topic);
    void bestEffort("refresh menu bar chat", refreshes.invalidate(), signal);
  }

  function error(
    botId: string,
    details: { nonce?: string; older?: true; imageRefused?: true } = {},
  ) {
    const message = miniChatError(!!details.nonce, details.imageRefused);
    write({ type: "error", session, botId, ...details, message });
  }
  /** A retry attaches the same files again. Their nonces return the artifacts already stored. */
  function attach({
    botId,
    threadId,
    nonce,
    name,
    data,
  }: Extract<MiniChatAction, { type: "attach" }>) {
    const mimeType = inferAttachmentMimeType(name);
    if (!account || !mimeType) return;
    const upload = account.rpc.artifacts
      .create(
        {
          botId,
          expectedThreadId: threadId,
          clientNonce: nonce,
          name,
          mimeType,
          contentBase64: data,
        },
        // Allow a slow connection longer for a larger file, but never hold a send open for good.
        { signal: deadlineSignal(60_000 + Math.ceil(data.length / 32), signal) },
      )
      .then(({ id }) => {
        write({ type: "uploaded", session, botId, nonce, artifactId: id });
        return id;
      });
    uploads.set(nonce, upload);
    // The send that names this file tells the user about a failure.
    void bestEffort("upload menu bar chat attachment", upload, signal);
  }
  async function send({
    botId,
    threadId,
    nonce,
    text,
    files = [],
    asFile,
  }: Extract<MiniChatAction, { type: "send" }>) {
    const pending = files.map((file) => uploads.get(file));
    for (const file of files) uploads.delete(file);
    if (!account || !selection?.current?.canSend) return error(botId, { nonce });
    const sender = panel;
    const current = () =>
      sender === panel && !signal.aborted && bots.get(botId)?.threadId === threadId;
    try {
      const artifactIds = await Promise.all(
        pending.map((upload) => upload ?? Promise.reject(new Error("Attachment is missing"))),
      );
      const { seq } = await account.rpc.threads.send(
        {
          botId,
          expectedThreadId: threadId,
          clientNonce: nonce,
          text,
          ...(artifactIds.length && { artifactIds, imageHandling: asFile ? "file" : "confirm" }),
        },
        { signal },
      );
      if (current()) {
        write({ type: "sent", session, botId, nonce, seq });
        refresh();
      }
    } catch (failure) {
      if (current())
        error(botId, { nonce, ...(isImageInputConfirmation(failure) && { imageRefused: true }) });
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
        { scope, botId, threadId },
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
    if (action.type === "attach") return attach(action);
    if (action.type === "send") return void send(action);
    const { displayedSeq } = action;
    if (displayedSeq !== selection.current?.displayedSeq) return;
    const owner = selection;
    const { threads } = rpc;
    // Older servers ignore expectedThreadId. Keep the preflight for those deployments.
    const readSignal = deadlineSignal(5000, owner.signal);
    void bestEffort(
      "mark menu bar chat read",
      threads.head({ botId }, { signal: readSignal }).then(async (head) => {
        if (readSignal.aborted || selection !== owner) return;
        if (head.threadId !== owner.threadId) return refresh();
        if (owner.current?.displayedSeq !== displayedSeq) return;
        await threads.markRead(
          { botId, expectedThreadId: owner.threadId, displayedSeq },
          { signal: readSignal },
        );
        refresh();
      }),
      owner.signal,
    );
  }

  function preview(bot: MenuBot, body: string, kind: "message" | "completion", sound: boolean) {
    // An open conversation can't display another alert, so leave it with the browser.
    if (!account || panel.state !== "ready" || selection || !bot.notifyOnFinish || !body.trim())
      return false;
    const { pages } = account;
    if (pages.notice && pages.notice.botId !== bot.id) return false;
    const anchor = options.anchor();
    if (!anchor) return false;
    const text = sliceWellFormed(body, 1024);
    if (
      !write({ type: "alert", session, botId: bot.id, threadId: bot.threadId, text, anchor, sound })
    ) {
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

  function alert(threadId: string, body: string, kind: "message" | "completion", sound: boolean) {
    if (options.previewSource() !== "page") return false;
    for (const bot of bots.values()) {
      if (bot.threadId === threadId) return preview(bot, body, kind, sound);
    }
    return false;
  }

  function subscribe() {
    // Resuming has already refreshed the account and roster. Reconnects need both.
    let synced = !!account;
    return followStream(
      async (feedSignal) => {
        if (!synced) {
          dirty.add("preferences");
          dirty.add("roster");
          await refreshes.invalidate();
        }
        synced = false;
        feedSignal.throwIfAborted();
        return (account?.rpc ?? initial).notifications.subscribe(undefined, { signal: feedSignal });
      },
      (frame) => {
        if (frame.type === "preferences") return refresh("preferences");
        if (frame.type === "roster" || frame.type === "organizations") return refresh();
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
        if (bot && bot.threadId === notice.threadId)
          preview(bot, notice.body, "completion", account?.notificationSounds === true);
      },
      fail,
    );
  }
  let stopFeed = subscribe();
  return {
    get ready() {
      return panel.state === "ready";
    },
    alert,
    dispose,
    refresh() {
      dirty.add("preferences");
      refresh();
    },
    showRoster,
    toggle() {
      const anchor = options.anchor();
      return !!anchor && write({ type: "toggle", session, anchor });
    },
  };
}
