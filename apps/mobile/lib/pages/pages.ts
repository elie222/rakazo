import type { PageDetail, PageImages, PageState } from "@rakazo/contracts";
import { PAGE_PRIVATE_ERROR_CODE } from "@rakazo/contracts";
import type { PageSelection, PageShown } from "@rakazo/core";
import { isServerUnreachable, pageViewerDocument } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { rpc } from "../api/api";
import { registerSessionDiskCache } from "../api/session";
import { getActiveUiLocale } from "../i18n/i18n";
import { loadPageRuntime } from "./page-runtime";

/** Pages draw at desktop width and shrink into the card, so a preview reads like the page. */
const PAGE_PREVIEW_SCALE = 0.6;
const PAGE_PREVIEW_ASPECT = 630 / 1200;

/** The card's live preview: the page laid out at `frame` size, scaled from its top-left corner. */
export function pagePreviewLayout(cardWidth: number) {
  const height = cardWidth * PAGE_PREVIEW_ASPECT;
  return {
    height,
    frameWidth: cardWidth / PAGE_PREVIEW_SCALE,
    frameHeight: height / PAGE_PREVIEW_SCALE,
    scale: PAGE_PREVIEW_SCALE,
  };
}

type PageCardState =
  | { status: "loading"; title: string }
  | { status: "failed"; title: string }
  | { status: "deleted"; title: string }
  | { status: "private"; title: string }
  | { status: "ready"; title: string; detail: PageDetail };

/** What a page block in the chat shows: the page's current title; the card opens the latest. */
export function pageCardState(
  block: { version: number; title: string },
  detail: PageDetail | null | "failed" | "deleted" | "private",
): PageCardState {
  if (detail === "failed" || detail === "deleted" || detail === "private")
    return { status: detail, title: block.title };
  if (!detail) return { status: "loading", title: block.title };
  return {
    status: "ready",
    title: detail.title,
    detail,
  };
}

/** Why a page could not be read: it is gone, the server is out of reach, or anything else. */
export function pageLoadProblem(error: unknown): "gone" | "offline" | "failed" {
  const failure = pageReadFailure(error);
  if (failure === "deleted" || failure === "private") return "gone";
  return isServerUnreachable(error) ? "offline" : "failed";
}

/** A card whose page is deleted or private stays calm and opens nothing; any other failure may pass. */
export function pageReadFailure(error: unknown): "deleted" | "private" | "failed" {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === PAGE_PRIVATE_ERROR_CODE) return "private";
  return code === "NOT_FOUND" ? "deleted" : "failed";
}

/** How long after a tap on a page it may still copy or open a link, as a browser's activation. */
const PAGE_ACTION_WINDOW_MS = 1_000;
/** Points a finger may drift and still tap; further is a scroll or a drag. */
const PAGE_TAP_SLOP = 10;

type PageTouch = { pageX: number; pageY: number };

/**
 * Where a touch on a page started, while it can still end as a tap: past the slop it is a scroll
 * or a drag, which a browser never counts as the person acting either.
 */
export function pageTapStart(start: PageTouch | null, touch: PageTouch): PageTouch | null {
  if (!start) return null;
  const moved = Math.hypot(touch.pageX - start.pageX, touch.pageY - start.pageY);
  return moved <= PAGE_TAP_SLOP ? start : null;
}

/** A page acts for the person only right after they tapped it, never on load or on its own. */
export function pageActionAllowed(tappedAt: number | null, now: number): boolean {
  return tappedAt !== null && now >= tappedAt && now - tappedAt <= PAGE_ACTION_WINDOW_MS;
}

/** The chat a page was made in, where its reply buttons write; null once that chat is gone. */
export function pageChat(page: Pick<PageDetail, "botId" | "groupId">) {
  if (page.groupId) return { pathname: "/group-thread", key: "groupId", threadKey: page.groupId };
  if (page.botId) return { pathname: "/thread", key: "botId", threadKey: page.botId };
  return null;
}

type PageReply = { text: string; page: { id: string; title: string } };
let pendingReply: (PageReply & { threadKey: string }) | null = null;

/** A reply tapped on a full-screen page waits for its chat's composer; the user still sends it. */
export function offerPageReply(threadKey: string, reply: PageReply) {
  pendingReply = { threadKey, ...reply };
}

/** The reply waiting for this chat, with the page it is about, taken once. */
export function takePageReply(threadKey: string | undefined): PageReply | null {
  if (!threadKey || pendingReply?.threadKey !== threadKey) return null;
  const { text, page } = pendingReply;
  pendingReply = null;
  return { text, page };
}

// Keep selected page content out of the navigation URL.
let pendingComment: { pageId: string; version: number; selection: PageSelection } | undefined;
export function offerPageComment(pageId: string, version: number, selection: PageSelection) {
  pendingComment = { pageId, version, selection };
}
export function takePageComment(pageId: string) {
  if (pendingComment?.pageId !== pageId) return;
  const comment = pendingComment;
  pendingComment = undefined;
  return comment;
}

/** A message a page's kit posted through the WebView; anything unreadable is null. */
export function pageMessage(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

const pageReads = new Map<string, { read: Promise<PageDetail>; at: number }>();
// Another account or server never sees this one's pages.
registerSessionDiskCache(() => pageReads.clear());

// Module-level beside the read cache it governs: cards in any thread and the page screen share it.
let onScreenGeneration = 0;
const onScreenListeners = new Set<() => void>();

/** Increments when a chat returns on screen or pages change; an earlier read refreshes once. */
export const chatOnScreen = {
  get: () => onScreenGeneration,
  subscribe(listener: () => void) {
    onScreenListeners.add(listener);
    return () => onScreenListeners.delete(listener);
  },
  mark() {
    onScreenGeneration += 1;
    for (const listener of onScreenListeners) listener();
  },
};

/** Drops cached page reads and wakes mounted chat cards when a server page signal arrives. */
export function refreshPagesFromSignal() {
  pageReads.clear();
  chatOnScreen.mark();
}

/** The latest version: one read per page until a newer version is known or the chat refocuses. */
export function getLatestPage(
  pageId: string,
  options: { refresh?: boolean; atLeastVersion?: number; since?: number; link?: boolean } = {},
): Promise<PageDetail> {
  const cached = options.refresh ? undefined : pageReads.get(pageId);
  if (cached && cached.at >= (options.since ?? onScreenGeneration)) {
    const wanted = options.atLeastVersion ?? 0;
    return cached.read.then((page) => {
      if (page.currentVersion >= wanted) return page;
      // Another card may already have started the newer read while we waited.
      return getLatestPage(pageId, { ...options, refresh: pageReads.get(pageId) === cached });
    });
  }
  const read = rpc("pages/get", options.link ? { pageId, link: true } : { pageId });
  const entry = { read, at: onScreenGeneration };
  pageReads.set(pageId, entry);
  read.catch(() => {
    if (pageReads.get(pageId) === entry) pageReads.delete(pageId);
  });
  return read;
}

export function renamePage(pageId: string, title: string) {
  return rpc("pages/rename", { pageId, title }).finally(() => pageReads.delete(pageId));
}

export function removePage(pageId: string) {
  return rpc("pages/remove", { pageId })
    .catch((error: unknown) => {
      // NOT_FOUND: another device deleted it first, which is the outcome asked for.
      if (pageReadFailure(error) === "deleted") return { ok: true as const };
      throw error;
    })
    .finally(() => pageReads.delete(pageId));
}

const PAGE_IMAGE_READS_MAX = 96;
const pageImageReads = new Map<string, Promise<string | undefined>>();
registerSessionDiskCache(() => pageImageReads.clear());

function readPageImage(pageId: string, version: number, imageId: string) {
  const cached = pageImageReads.get(imageId);
  if (cached) return cached;
  const read = bestEffort(
    "read a page picture",
    rpc("pageReviews/image", { pageId, version, imageId }).then((image) => image.src),
  );
  pageImageReads.set(imageId, read);
  if (pageImageReads.size > PAGE_IMAGE_READS_MAX)
    pageImageReads.delete(pageImageReads.keys().next().value!);
  void read.then((src) => {
    if (src === undefined && pageImageReads.get(imageId) === read) pageImageReads.delete(imageId);
  });
  return read;
}

async function readPageImages(pageId: string, version: number, images: PageImages) {
  const read = await Promise.all(
    Object.entries(images ?? {}).map(
      async ([name, imageId]) => [name, await readPageImage(pageId, version, imageId)] as const,
    ),
  );
  return Object.fromEntries(read.filter((entry): entry is [string, string] => Boolean(entry[1])));
}

export async function pageDocument(
  apiBase: string,
  page: PageShown & { pageId: string },
  theme: "light" | "dark",
  errorTitle: string,
  options: {
    reply?: boolean;
    ask?: boolean;
    runRoutine?: boolean;
    /** The screen answers the page's live source reads. */
    live?: boolean;
    /** The screen reads and changes the page's lists. */
    lists?: boolean;
    review?: boolean;
    commentLabel?: string;
    reviewAnchor?: string;
    reviewAnchorOccurrence?: number;
    state?: PageState;
  } = {},
): Promise<string> {
  const [runtime, images] = await Promise.all([
    loadPageRuntime(apiBase),
    readPageImages(page.pageId, page.version, page.images),
  ]);
  return pageViewerDocument({
    runtime,
    code: page.code,
    images,
    theme,
    errorTitle,
    touch: true,
    lang: getActiveUiLocale(),
    ...options,
  });
}
