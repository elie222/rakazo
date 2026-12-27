import { randomUUID } from "node:crypto";
import type { PageAbility, PageAppView, PageState } from "@rakazo/contracts";
import {
  abortableDelay,
  createPageLists,
  createPageSourceFollower,
  deadlineSignal,
  followStream,
  loadPageScripts,
  PAGE_LISTS_CHANGED,
  pageAskAnswer,
  pageCopyResult,
  pageSourceAnswer,
  pageViewerDocument,
  retry,
  withSandboxedArtifactCsp,
} from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { desktopLocale, t } from "../../i18n.js";
import type { PageAppApi } from "../page-app-api.js";
import { PageAppRequestError } from "../page-app-api.js";
import type { FrameRequest } from "./frame-requests.js";
import { createRateLimit, frameRequest } from "./frame-requests.js";
import type { PageAppScreen } from "./page-app-shell.js";
import { FRAME_ORIGIN } from "./page-app-shell.js";

const NOTIFY_INTERVAL_MS = 10_000;
const SAVE_ATTEMPTS = 8;
/** Nothing stops a page from asking in a loop, as a browser's popup blocker would. */
const LINK_INTERVAL_MS = 2_000;
const COPY_INTERVAL_MS = 1_000;
const ASK_DEADLINE_MS = 10 * 60_000;
const MAX_ASKS = 3;
const CHANGES_RETRY_MAX_MS = 60_000;

/** What the controller needs from the window and the system; Electron supplies it. */
export type PageAppHost = {
  name: string;
  theme: () => "light" | "dark";
  surface: () => string;
  show: (screen: PageAppScreen) => void;
  /** Asks the person in a native dialog; true when they allow it. */
  confirmAbility: (ability: PageAbility) => Promise<boolean>;
  notify: (title: string, body: string) => void;
  openLink: (url: string) => void;
  copy: (text: string) => boolean;
  /** Whether the window is on screen; signals for live sources are ignored while it is not. */
  visible: () => boolean;
  /** Posts a reading to the frame at this address, if that frame is still the one shown. */
  pushSource: (frame: string, message: object) => void;
  /** The token no longer works: the app was removed. */
  removed: () => void;
  /** The view changed, so menus that depend on it can update. */
  viewed: (view: PageAppView) => void;
};

/**
 * Placed first in the page's head, before the page's own scripts: it removes itself and keeps the
 * key in a closure, so a page can report no click or key the person did not make.
 */
function gestureGuard(key: string): string {
  return `<script>(() => { const up = parent, key = ${JSON.stringify(key).replace(/</g, "\\u003c")}; document.currentScript.remove(); const apply = Reflect.apply, repeat = Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, "repeat").get; const tell = (drop) => up.postMessage({ type: "rakazo-page:gesture", key, drop }, "*"); addEventListener("pointerup", (event) => { if (event.isTrusted) tell(); }, true); addEventListener("drop", (event) => { if (event.isTrusted) tell(true); }, true); addEventListener("keydown", (event) => { if (event.isTrusted && !apply(repeat, event, [])) tell(); }, true); addEventListener("click", (event) => { const link = event.isTrusted && !event.defaultPrevented && event.target instanceof Element ? event.target.closest("a[href]") : null; if (!link) return; const href = link.getAttribute("href"); if (href.startsWith("#")) { event.preventDefault(); try { document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView(); } catch {} } else if (/^https?:\\/\\//i.test(href) || /^mailto:/i.test(href)) { event.preventDefault(); up.postMessage({ type: "rakazo-page:open-link", url: link.href }, "*"); } }); })();</script>`;
}

/** JSON with object keys sorted, since the database keeps its own key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

/** A refusal resending cannot change, such as values past the page's limits. */
function refusedForGood(error: unknown) {
  return (
    error instanceof PageAppRequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 401 &&
    error.status !== 429
  );
}

function isRemoved(error: unknown) {
  return error instanceof PageAppRequestError && error.status === 401;
}

/**
 * The installed app's page: reads it with the app's token, shows it in the sandboxed frame,
 * answers what the frame asks for, and follows changes.
 */
export function createPageAppController(api: PageAppApi, host: PageAppHost) {
  const stopped = new AbortController();
  const images = new Map<string, string>();
  const declined = new Set<PageAbility>();
  const mayNotify = createRateLimit(NOTIFY_INTERVAL_MS);
  const mayOpenLink = createRateLimit(LINK_INTERVAL_MS);
  const mayCopy = createRateLimit(COPY_INTERVAL_MS);
  let view: PageAppView | null = null;
  const scripts = new Map<string, string>();
  let shown: string | null = null;
  let frame = { id: 0, document: "" };
  let screen: PageAppScreen | null = null;
  let reading: Promise<void> | null = null;
  let again: { force: boolean } | null = null;
  let asks = 0;
  let unsaved: PageState = {};
  /** The reader's values as the shown frame has them: what it opened with and saved since. */
  let known: PageState = {};
  let saving: Promise<void> | null = null;
  let gestureKey = "";
  let usedGesture: string | null = null;
  let consenting = false;
  /** The lists of the shown frame; each new frame waits for its own first click or key. */
  let lists = pageLists();
  /** The live sources of the shown frame, read again on the server's signals. */
  let sources: { frame: number; follower: ReturnType<typeof sourceFollower> } | null = null;
  stopped.signal.addEventListener("abort", () => sources?.follower.stop(), { once: true });

  function pageLists() {
    const noticed = (error: unknown) => {
      if (isRemoved(error)) fail(error);
      throw error;
    };
    return createPageLists({
      read: (input) => api.readList(input).catch(noticed),
      write: (input) => api.writeList(input).catch(noticed),
    });
  }

  function listsChanged() {
    if (frame.id) host.pushSource(`${FRAME_ORIGIN}/${frame.id}`, PAGE_LISTS_CHANGED);
  }

  function show(next: PageAppScreen) {
    screen = next;
    host.show(next);
  }

  function fail(error: unknown) {
    if (stopped.signal.aborted) return;
    if (isRemoved(error)) {
      stopped.abort();
      host.removed();
    } else if (view === null || (error instanceof PageAppRequestError && error.status === 404)) {
      show({ message: t("Page failed to load."), lang: desktopLocale() });
    }
  }

  const approved = (ability: PageAbility) => view?.approved.includes(ability) === true;

  /**
   * Asks, one dialog at a time, for each ability this version uses that the person has not
   * approved or declined, while the page already shows; an approval shows it again with it.
   */
  async function consent(next: PageAppView) {
    if (consenting) return;
    consenting = true;
    try {
      let approvals = next.approved;
      for (const ability of next.page.abilities) {
        // "Not Now" holds until the app is opened again, whatever versions arrive meanwhile.
        if (approvals.includes(ability) || declined.has(ability)) continue;
        if (!(await host.confirmAbility(ability))) {
          declined.add(ability);
          continue;
        }
        approvals = await api.approve([...approvals, ability]);
        refresh();
      }
    } finally {
      consenting = false;
    }
  }

  async function imageSources(page: PageAppView["page"]) {
    const entries = await Promise.all(
      Object.entries(page.images).map(async ([name, imageId]) => {
        const cached = images.get(imageId) ?? (await api.image(imageId, page.version));
        images.set(imageId, cached);
        return [name, cached] as const;
      }),
    );
    // Only this version's pictures stay held, so an app open for days does not keep them all.
    const shown = new Set(Object.values(page.images));
    for (const imageId of images.keys()) if (!shown.has(imageId)) images.delete(imageId);
    return Object.fromEntries(entries);
  }

  async function read(force: boolean) {
    const next = await api.view(stopped.signal);
    view = next;
    void consent(next).catch(fail);
    host.viewed(next);
    const ask = next.page.abilities.includes("ask") && next.approved.includes("ask");
    const key = JSON.stringify([next.page.version, ask, host.theme(), desktopLocale()]);
    // Values changed on another device draw the page again; the frame's own saves do not.
    const stateChanged = canonical(next.page.readerState ?? {}) !== canonical(known);
    const pending = saving !== null || Object.keys(unsaved).length > 0;
    if (!force && key === shown && (!stateChanged || pending)) return;
    const runtime = await loadPageScripts(next.page.code, async (path) => {
      const text = (!force && scripts.get(path)) || (await api.runtime(path));
      scripts.set(path, text);
      return text;
    });
    const document = pageViewerDocument({
      runtime,
      code: next.page.code,
      images: await imageSources(next.page),
      theme: host.theme(),
      errorTitle: t("Page failed to load."),
      surface: host.surface(),
      lang: desktopLocale(),
      // This app reads the page's live sources itself, as its owner.
      live: true,
      lists: true,
      // Values not saved yet are the reader's latest, over the server's older copy.
      state: { ...next.page.readerState, ...unsaved },
      ask,
    });
    gestureKey = randomUUID();
    sources?.follower.stop();
    sources = null;
    lists = pageLists();
    frame = {
      id: frame.id + 1,
      document: withSandboxedArtifactCsp(
        document.replace("<head>", `<head>${gestureGuard(gestureKey)}`),
      ),
    };
    known = { ...next.page.readerState, ...unsaved };
    shown = key;
    show({
      frame: `${FRAME_ORIGIN}/${frame.id}`,
      title: host.name,
      gestureKey,
      lang: desktopLocale(),
    });
  }

  /** Reads the page again; a request while one runs reads once more after it. */
  function refresh(force = false) {
    if (stopped.signal.aborted) return;
    if (reading) {
      again = { force: force || again?.force === true };
      return;
    }
    if (Object.keys(unsaved).length) void saveState({});
    reading = read(force)
      .catch(fail)
      .finally(() => {
        reading = null;
        const next = again;
        again = null;
        if (next) refresh(next.force);
      });
  }

  async function followChanges() {
    let delay = 1_000;
    while (!stopped.signal.aborted) {
      try {
        let opened = false;
        for await (const changed of api.changes(stopped.signal)) {
          // A new stream may follow a gap in which a list changed.
          if (!opened || changed === "lists") listsChanged();
          // Every stream opens with a signal, so only a later one shows the stream holds.
          if (opened) delay = 1_000;
          opened = true;
          if (changed === "page") refresh();
        }
      } catch (error) {
        if (isRemoved(error)) return fail(error);
        getLogger().warn("page app change stream ended", { error });
      }
      if (stopped.signal.aborted) return;
      await abortableDelay(delay, stopped.signal);
      delay = Math.min(delay * 2, CHANGES_RETRY_MAX_MS);
      // A signal may have been missed while the stream was down.
      refresh();
    }
  }

  /**
   * Saves go one at a time, in order, so an older one never lands last. Values a save could not
   * reach the server with go again with the next; values the server refused are dropped.
   */
  function saveState(values: PageState) {
    unsaved = { ...unsaved, ...values };
    known = { ...known, ...values };
    saving ??= flushState().finally(() => {
      saving = null;
    });
    return saving;
  }

  async function flushState() {
    while (Object.keys(unsaved).length) {
      const sending = unsaved;
      unsaved = {};
      try {
        await retry(() => api.saveState(sending), {
          attempts: SAVE_ATTEMPTS,
          retryable: (error) => !refusedForGood(error) && !isRemoved(error),
          delayMs: (attempt) => Math.min(2_000 * 2 ** attempt, 60_000),
          signal: stopped.signal,
        });
      } catch (error) {
        fail(error);
        if (!refusedForGood(error)) {
          // Kept for the next save or read once the retries run out.
          unsaved = { ...sending, ...unsaved };
          return;
        }
      }
    }
  }

  async function ask(id: string, text: string) {
    if (!approved("ask") || asks >= MAX_ASKS) return pageAskAnswer(id, null);
    asks += 1;
    try {
      const signal = deadlineSignal(ASK_DEADLINE_MS, stopped.signal);
      for await (const event of api.ask(text, randomUUID(), signal)) {
        if (event.kind === "answer") return pageAskAnswer(id, event.text);
        if (event.kind === "failed") break;
      }
      return pageAskAnswer(id, null);
    } catch (error) {
      // Only the question failed, for instance because the bot was archived: the page stays and
      // hears that there is no answer.
      if (isRemoved(error)) fail(error);
      else getLogger().warn("page app question failed", { error });
      return pageAskAnswer(id, null);
    } finally {
      asks -= 1;
    }
  }

  const isGesture = (gesture: unknown): gesture is string =>
    typeof gesture === "string" && gesture.startsWith(`${gestureKey}:`);

  /** A fresh click or key, used at most once: what copy, links and questions each need. */
  function takeGesture(gesture: unknown): boolean {
    if (!isGesture(gesture)) return false;
    if (gesture === usedGesture) return false;
    usedGesture = gesture;
    return true;
  }

  /** One live reading as the app's owner, or an error code. */
  async function readSource(id: string, version: number) {
    try {
      return await api.source(id, version, stopped.signal);
    } catch (error) {
      if (isRemoved(error)) fail(error);
      return { error: "failed" };
    }
  }

  function sourceFollower(version: number, frameId: number) {
    return createPageSourceFollower({
      read: (id) => readSource(id, version),
      follow: (id, onFrame, onEnded) =>
        followStream(
          (signal) => Promise.resolve(api.followSource(id, version, signal)),
          onFrame,
          onEnded,
        ),
      current: () => !stopped.signal.aborted && frame.id === frameId,
      hidden: () => !host.visible(),
    });
  }

  /**
   * A live reading as the app's owner. The page named only the source; the server does the rest.
   * Later readings, made on the server's signals, go to the frame that asked.
   */
  async function source(id: string) {
    const version = view?.page.version;
    if (version === undefined) return pageSourceAnswer(id, null);
    const asked = frame.id;
    if (sources?.frame !== asked) {
      sources?.follower.stop();
      sources = { frame: asked, follower: sourceFollower(version, asked) };
    }
    const push = (reading: object) =>
      host.pushSource(`${FRAME_ORIGIN}/${asked}`, pageSourceAnswer(id, reading));
    return pageSourceAnswer(id, await sources.follower.read(id, push));
  }

  async function answer(request: FrameRequest, gesture: unknown): Promise<unknown> {
    if (request.kind === "ask" && !takeGesture(gesture)) return pageAskAnswer(request.id, null);
    if ((request.kind === "copy" || request.kind === "open-link") && !takeGesture(gesture))
      return request.kind === "copy" ? pageCopyResult(request.id, false) : null;
    switch (request.kind) {
      case "state":
        await saveState(request.values);
        return null;
      case "open-link":
        if (mayOpenLink()) host.openLink(request.url);
        return null;
      case "copy":
        return pageCopyResult(request.id, mayCopy() && host.copy(request.text));
      case "ask":
        return ask(request.id, request.text);
      case "source":
        return source(request.id);
      case "notify":
        if (approved("notify") && mayNotify()) host.notify(request.title, request.body);
        return null;
    }
  }

  return {
    start() {
      refresh();
      void bestEffort("follow page changes", followChanges());
    },
    stop: () => stopped.abort(),
    refresh,
    screen: () => screen,
    /** The frame's document while it is the one shown; older frames get nothing. */
    frameDocument: (id: number) => (id === frame.id ? frame.document : null),
    message: async (data: unknown, from: unknown) => {
      if (from !== `${FRAME_ORIGIN}/${frame.id}`) return null;
      const gesture = (data as { gesture?: unknown } | null)?.gesture;
      return new Promise((resolve, reject) => {
        if (lists.receive(data, isGesture(gesture), resolve)) return;
        const request = frameRequest(data);
        if (request) answer(request, gesture).then(resolve, reject);
        else resolve(null);
      });
    },
    view: () => view,
  };
}
