import { useLingui } from "@lingui/react/macro";
import type {
  AiDataUse,
  MessageBlock,
  PageImageSource,
  PageImages,
  PageSectionAnchor,
  PageState,
} from "@rakazo/contracts";
import { pageSourceErrorOf } from "@rakazo/contracts";
import type { PageCitation, PageSelection } from "@rakazo/core";
import {
  createPageLists,
  createPageSourceFollower,
  ensureAiDataConsent,
  followStream,
  newClientId,
  PAGE_RUNTIME_PATH,
  pageReply,
  pageReplyText,
  pageViewerDocument,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { QueryKey } from "@tanstack/react-query";
import { skipToken, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSearchParams } from "react-router-dom";
import { promptDataConsent } from "../calls/voice-consent";
import { appVisible } from "../platform/app-visible";
import { queryClient, useSpaceQueries } from "../query/query";
import type { RpcClient } from "../query/rpc";
import { errorCode } from "../query/user-error";
import { useEventListener } from "../use-event-listener";

/** The search parameter naming the page open full screen over a chat. */
export const PAGE_PARAM = "page";

function readTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function readSurface(on: "card" | "background"): string {
  return getComputedStyle(document.documentElement).getPropertyValue(`--${on}`).trim();
}

/** Too narrow for a page's title beside every control in words. */
export const NARROW = "(max-width: 639px)";

export function useMedia(query: string) {
  const media = useMemo(() => window.matchMedia(query), [query]);
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  useEventListener(media, "change", rerender);
  return media.matches;
}

function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

/** The app's light or dark theme, following changes. */
export function useAppTheme(): "light" | "dark" {
  return useSyncExternalStore(subscribeTheme, readTheme, () => "dark" as const);
}

async function fetchPageRuntime(): Promise<string> {
  const response = await fetch(PAGE_RUNTIME_PATH);
  if (!response.ok) throw new Error(`Page runtime returned ${response.status}`);
  return response.text();
}

export type PageContent = {
  code: string;
  images: PageImages;
  readImage: (imageId: string) => { queryKey: QueryKey; queryFn: () => Promise<PageImageSource> };
};

export function usePageContent(
  page: { code: string; images: PageImages } | null | undefined,
  readImage: PageContent["readImage"],
): PageContent | undefined {
  const latest = useRef(readImage);
  latest.current = readImage;
  return useMemo(
    () =>
      page
        ? {
            code: page.code,
            images: page.images,
            readImage: (imageId: string) => latest.current(imageId),
          }
        : undefined,
    [page],
  );
}

export function useReviewedPageContent(
  pageId: string | null,
  page: { code: string; images: PageImages; version: number } | undefined,
): PageContent | undefined {
  const queries = useSpaceQueries();
  return usePageContent(pageId ? page : undefined, (imageId) => ({
    queryKey: [...queries.pageReviews.image.key(), imageId],
    queryFn: () =>
      queries.pageReviews.image.call({ pageId: pageId!, version: page!.version, imageId }),
  }));
}

function usePageImages(content: PageContent | undefined): Record<string, string> | undefined {
  const entries = Object.entries(content?.images ?? {});
  const names = content ? entries.map(([name]) => name).join("\n") : undefined;
  const combine = useCallback(
    (results: { isPending: boolean; data?: PageImageSource }[]) => {
      if (names === undefined || results.some((result) => result.isPending)) return undefined;
      return Object.fromEntries(
        (names ? names.split("\n") : []).flatMap((name, index) => {
          const src = results[index]?.data?.src;
          return src ? [[name, src]] : [];
        }),
      );
    },
    [names],
  );
  return useQueries({
    queries: entries.map(([, imageId]) => ({
      ...content!.readImage(imageId),
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnMount: false,
    })),
    combine,
  });
}

/**
 * A page as the sandboxed viewer's document; null until the runtime and its pictures have loaded.
 * `failed` says the runtime could not be fetched, and `retry` fetches it again.
 */
export function usePageDocument(
  content: PageContent | undefined,
  /** The app surface behind the page; a tablet sheet sits on the background. */
  on: "card" | "background" = "card",
  /** The chat's composer is beside the page, so its reply buttons can fill it. */
  reply = false,
  /** Space covered by floating controls in the page viewer. */
  { top: topInset, bottom: bottomInset }: { top?: number; bottom?: number } = {},
  review: boolean | "readonly" = false,
  reviewAnchor?: PageSectionAnchor,
  state?: PageState,
  /** The page's chat can take its questions. */
  ask = false,
  /** The host answers live source reads as the person viewing; without it a page shows snapshots. */
  live = false,
  runRoutine = false,
  routineVersion?: number,
  /** The host reads and changes the page's lists as the person viewing. */
  lists = false,
): { document: string | null; failed: boolean; retry: () => void } {
  const { t, i18n } = useLingui();
  const theme = useAppTheme();
  // The surface follows the theme, so it is read again whenever the theme changes.
  const surface = useMemo(() => (theme ? readSurface(on) : ""), [theme, on]);
  const touch = useMedia("(pointer: coarse)");
  // Fetched again on every mount; the browser revalidates the server's no-cache runtime.
  const runtime = useQuery({ queryKey: ["page-runtime"], queryFn: fetchPageRuntime });
  const errorTitle = t`This page couldn't be shown.`;
  const commentLabel = review === true ? (reply ? t`Cite` : t`Comment`) : undefined;
  const savedState = useRef(state);
  savedState.current = state;
  const code = content?.code;
  const images = usePageImages(content);
  const viewerDocument = useMemo(
    () =>
      runtime.data === undefined || code === undefined || images === undefined
        ? null
        : pageViewerDocument({
            runtime: runtime.data,
            code,
            images,
            theme,
            errorTitle,
            surface,
            touch,
            reply,
            ask,
            runRoutine,
            live,
            lists,
            topInset,
            bottomInset,
            review: Boolean(review),
            commentLabel,
            reviewAnchor: reviewAnchor?.section,
            reviewAnchorOccurrence: reviewAnchor?.sectionOccurrence,
            lang: i18n.locale,
            state: savedState.current,
          }),
    [
      runtime.data,
      code,
      routineVersion,
      images,
      theme,
      errorTitle,
      surface,
      touch,
      reply,
      ask,
      runRoutine,
      live,
      lists,
      topInset,
      bottomInset,
      review,
      commentLabel,
      reviewAnchor,
      i18n.locale,
    ],
  );
  const { refetch } = runtime;
  const retry = useCallback(() => void refetch(), [refetch]);
  return { document: viewerDocument, failed: runtime.isError && runtime.data === undefined, retry };
}

/** The chat a page's questions go to; null for a page with none. */
export function pageAskChat(page: {
  botId: string | null;
  groupId: string | null;
}): { botId: string } | { groupId: string } | null {
  return page.groupId ? { groupId: page.groupId } : page.botId ? { botId: page.botId } : null;
}

/**
 * One live reading of a page's source, as the person using this app. The page names only the
 * source; the server finds the tool in the saved page and runs it with this person's own apps.
 * Failures are reduced to a code, and nothing is kept: the next read asks again.
 */
export async function readPageSource(
  rpc: RpcClient,
  page: { id: string; version: number; viewerSpaceId?: string },
  sourceId: string,
  signal?: AbortSignal,
): Promise<{ value: unknown; asOf: string } | { error: string }> {
  try {
    return await rpc.pages.readSource(
      { pageId: page.id, version: page.version, sourceId },
      { signal, context: { spaceId: page.viewerSpaceId } },
    );
  } catch (error) {
    return { error: pageSourceErrorOf(errorCode(error)) };
  }
}

type SourceReading = Awaited<ReturnType<typeof readPageSource>>;

/**
 * The live-source reader of an open page. A reading that lands after the page, version or space
 * it was asked for has changed, or after the page closed, is dropped.
 *
 * Given `push`, a read also follows the source: the server signals at the interval the page
 * declares, only while this page is open, and each signal this person's app acts on is read again
 * and pushed to the page. Signals are ignored while the app is hidden and after errors; nothing
 * here schedules a read. The page's first read, its own refreshes and catching up on return stay
 * the page's.
 */
export function usePageSourceReader(
  rpc: RpcClient,
  page: { id: string; version: number; viewerSpaceId?: string } | undefined,
): ((id: string, push?: (reading: SourceReading) => void) => Promise<SourceReading>) | undefined {
  const pageId = page?.id;
  const version = page?.version;
  const viewerSpaceId = page?.viewerSpaceId;
  const current = useRef<object | null>(null);
  const reader = useMemo(() => {
    if (pageId === undefined || version === undefined) return undefined;
    const mine = {};
    const follower = createPageSourceFollower({
      read: (id) => readPageSource(rpc, { id: pageId, version, viewerSpaceId }, id),
      follow: (id, onFrame, onEnded) =>
        followStream(
          (signal) =>
            rpc.pages.followSource(
              { pageId, version, sourceId: id },
              { signal, context: { spaceId: viewerSpaceId } },
            ),
          onFrame,
          onEnded,
        ),
      current: () => current.current === mine,
      hidden: () => document.hidden,
    });
    return { mine, stop: follower.stop, read: follower.read };
  }, [rpc, pageId, version, viewerSpaceId]);
  useEffect(() => {
    current.current = reader?.mine ?? null;
    return () => {
      current.current = null;
      reader?.stop();
    };
  }, [reader]);
  return reader?.read;
}

/** The lists of an open page, read and changed as the person viewing; it ends with the page. */
export function usePageLists(
  rpc: RpcClient,
  page: { id: string; version: number; viewerSpaceId?: string } | undefined,
) {
  const pageId = page?.id;
  const version = page?.version;
  const viewerSpaceId = page?.viewerSpaceId;
  const lists = useMemo(() => {
    if (pageId === undefined) return undefined;
    const context = { spaceId: viewerSpaceId };
    return createPageLists({
      read: (input) => rpc.pages.readCollection({ ...input, pageId }, { context }),
      write: (input) => rpc.pages.writeCollection({ ...input, pageId }, { context }),
      follow: (signal) => rpc.pages.followCollections({ pageId }, { signal, context }),
      visible: appVisible,
    });
    // A new version is a new document, which nobody has clicked in yet.
  }, [rpc, pageId, version, viewerSpaceId]);
  useEffect(() => () => lists?.stop(), [lists]);
  return lists;
}

/** The lists of a page's preview, read as the person viewing: nothing in it changes them. */
export function usePagePreviewLists(rpc: RpcClient, pageId: string) {
  return useMemo(
    () => createPageLists({ read: (input) => rpc.pages.readCollection({ ...input, pageId }) }),
    [rpc, pageId],
  );
}

const ASK_USES: AiDataUse[] = ["model", "memory"];

/**
 * A page's question to its bot, answered with the text of the bot's reply; null when there is
 * none. The question is a message in the chat, so its AI data sharing is confirmed first.
 */
export async function askPageBot(
  rpc: RpcClient,
  page: { id: string; botId: string | null; groupId: string | null },
  text: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const chat = pageAskChat(page);
  if (!chat || signal?.aborted) return null;
  const answer = await bestEffort(
    "page ask",
    (async () => {
      await ensureAiDataConsent({
        uses: ASK_USES,
        status: () => rpc.aiConsent.status({ ...chat, uses: ASK_USES }, { signal }),
        // A page that closes takes its unanswered prompt with it.
        prompt: (recipient, privacyUrl) => promptDataConsent(recipient, privacyUrl, signal),
        // An accepted grant can also be serving another open page.
        allow: (input) => rpc.aiConsent.allow(input),
      });
      if (signal?.aborted) return null;
      const events = await rpc.pages.ask(
        { pageId: page.id, text, clientNonce: newClientId() },
        { signal },
      );
      for await (const event of events) {
        if (event.kind === "answer") return event.text;
        if (event.kind === "failed") return null;
      }
      return null;
    })(),
  );
  return answer ?? null;
}

type Restored = { pageId: string; savedAt: string } | null;
// In the query cache because opening an earlier version unmounts the chat and its page session.
const RESTORED_KEY = ["page-restored"];
export const setRestored = (next: Restored | ((current?: Restored) => Restored)) =>
  queryClient.setQueryData<Restored>(RESTORED_KEY, next);

/** When the version restored onto this page was saved; null when there is nothing to say. */
export function useRestoredAt(pageId: string | null) {
  const select = (restored: Restored) => (restored?.pageId === pageId ? restored.savedAt : null);
  return useQuery({ queryKey: RESTORED_KEY, queryFn: skipToken, select }, queryClient).data ?? null;
}

/** A live message's restore of the open page; the person's next message clears it. */
export function noteRestore({ role, blocks }: Record<string, unknown>) {
  if (role === "user") setRestored(null);
  const openPageId = new URLSearchParams(window.location.search).get(PAGE_PARAM);
  for (const block of (blocks as MessageBlock[] | undefined) ?? []) {
    if (block.kind === "page" && block.restoredFrom && block.pageId === openPageId)
      setRestored({ pageId: block.pageId, savedAt: block.restoredFrom });
  }
}

type Dock = { node: HTMLElement | null; page: { id: string; title: string } | null };

/**
 * One chat's open-page state: what opened the page (for focus), a Share asked for with it, and
 * where the composer docks. Shared by the shell, the open page and the composer through context.
 */
export function createPageSession() {
  let opener: { element: HTMLElement; ring: boolean } | null = null;
  let shareRequest: string | null = null;
  let dock: Dock = { node: null, page: null };
  const dockListeners = new Set<() => void>();
  let cite: ((citation: PageCitation) => void) | undefined;
  const replyListeners = new Set<(text: string) => void>();
  return {
    rememberOpener() {
      const element = document.activeElement;
      opener =
        element instanceof HTMLElement
          ? { element, ring: element.matches(":focus-visible") }
          : null;
    },
    /** Focus goes back to what opened the page, with a ring only if it had one. */
    restoreFocus() {
      if (!opener?.element.isConnected) return true;
      opener.element.focus({ focusVisible: opener.ring } as FocusOptions);
      return false;
    },
    askShare(pageId: string | null) {
      shareRequest = pageId;
    },
    /** Share asked for with this page, taken once so history never pops it open again. */
    takeShare(pageId: string) {
      const asked = shareRequest === pageId;
      shareRequest = null;
      return asked;
    },
    dock: {
      set(next: Partial<Dock>) {
        const merged = { ...dock, ...next };
        if (
          merged.node === dock.node &&
          merged.page?.title === dock.page?.title &&
          merged.page?.id === dock.page?.id
        )
          return;
        dock = merged;
        for (const listener of dockListeners) listener();
      },
      subscribe(listener: () => void) {
        dockListeners.add(listener);
        return () => dockListeners.delete(listener);
      },
      get: () => dock,
    },
    subscribeCitations(listener: (citation: PageCitation) => void) {
      cite = listener;
      return () => {
        if (cite === listener) cite = undefined;
      };
    },
    offerCitation(selection: PageSelection) {
      if (!dock.page || !cite) return false;
      cite({ ...selection, page: dock.page });
      return true;
    },
    offerReply(text: unknown) {
      const clean = pageReplyText(text);
      if (!clean || !dock.page) return;
      for (const listener of replyListeners) listener(clean);
    },
    subscribeReply(listener: (text: string) => void) {
      replyListeners.add(listener);
      return () => {
        replyListeners.delete(listener);
      };
    },
    /** From the open page: reply to its card, or name the page if this chat has none. */
    send(
      text: string,
      messages: readonly { id: string; blocks: readonly MessageBlock[] }[],
      chosenReplyId?: string,
    ): { text: string; replyToMessageId?: string } {
      return pageReply(text, messages, dock.page, chosenReplyId);
    },
  };
}
export type PageSession = ReturnType<typeof createPageSession>;

type OpenPage = (pageId: string, options?: { share?: boolean }) => void;
type Pages = { open: OpenPage; session: PageSession };

const PagesContext = createContext<Pages | null>(null);

/** The chat's pages; outside a chat nothing opens. */
export const PagesProvider = PagesContext.Provider;

export function useOpenPage(): OpenPage {
  return useContext(PagesContext)?.open ?? noop;
}
const noop: OpenPage = () => {};

export function usePageSession(): PageSession | null {
  return useContext(PagesContext)?.session ?? null;
}

/** Opens a page by URL, remembering what opened it so focus can go back there. */
export function usePagesForChat(): Pages {
  const [session] = useState(createPageSession);
  const [, setSearchParams] = useSearchParams();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const open = useCallback<OpenPage>(
    (pageId, options) => {
      // A page known to be deleted (its card says so) opens nothing, from a card or a link chip.
      const known = queryClient.getQueryState(queries.pages.get.queryKey({ input: { pageId } }));
      if (errorCode(known?.error) === "NOT_FOUND") return;
      session.rememberOpener();
      session.askShare(options?.share ? pageId : null);
      setSearchParams((current) => {
        const next = new URLSearchParams(current);
        next.set(PAGE_PARAM, pageId);
        return next;
      });
    },
    [session, setSearchParams, queries, queryClient],
  );
  return useMemo(() => ({ open, session }), [open, session]);
}
