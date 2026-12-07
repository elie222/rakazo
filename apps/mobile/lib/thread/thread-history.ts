import type { ThreadView } from "@rakazo/core";
import { liveMessageComposing, withLiveStreamingProgress } from "@rakazo/core";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { MobileMessage, MobileSnapshot } from "../api/mobile-types";
import type { SavedChatsScope } from "../inbox/saved-chats";
import {
  getCachedResponseStreamingEnabled,
  subscribeResponseStreaming,
} from "../preferences/response-streaming";
import { ThreadJumpAnchor } from "./thread-jump";
import { reconcileVisibleThreadSnapshot } from "./thread-snapshot";
import type { PinnedScrollTarget } from "./thread-window";

export type MobileThreadView = ThreadView<MobileSnapshot, MobileMessage>;

function projectVisibleThreadView(
  previous: MobileThreadView | null,
  next: MobileThreadView | null,
  streamResponses: boolean,
): MobileThreadView | null {
  if (!next) return null;
  const visibleLive = withLiveStreamingProgress(next.live, streamResponses) ?? next.live;
  const reconciledLive =
    reconcileVisibleThreadSnapshot(previous?.live ?? null, visibleLive) ?? visibleLive;
  if (
    previous &&
    previous.live === reconciledLive &&
    previous.source === next.source &&
    previous.expandedHistory === next.expandedHistory &&
    previous.jumpedWindow === next.jumpedWindow
  ) {
    return previous;
  }
  return { ...next, live: reconciledLive };
}

/** The chat on screen and the refs that place it on the live thread, loaded history or a jumped window. */
export type ThreadHistory = {
  view: MobileThreadView | null;
  /** Always the clean live tail snapshot (never polluted by a jumped window). */
  snap: MobileSnapshot | null;
  /** Bots writing reply text right now, comma-separated. */
  composingBots: string;
  /** The copy saved on this device stays on screen until a live snapshot replaces it. */
  showingSaved: boolean;
  commitView: (next: MobileThreadView | null) => void;
  updateView: (updater: (current: MobileThreadView | null) => MobileThreadView | null) => void;
  /** Empties the conversation after it was cleared, dropping loaded history and pending loads. */
  clear: () => void;
  viewRef: RefObject<MobileThreadView | null>;
  /** Runs this chat saw finish, so a late send receipt cannot show one as queued again. */
  terminalRunIds: RefObject<Set<string>>;
  snapshotOrigin: RefObject<SavedChatsScope | null>;
  pendingSave: RefObject<(() => void) | null>;
  historyEpoch: RefObject<number>;
  jumpGeneration: RefObject<number>;
  refreshGeneration: RefObject<number>;
  /** Pure UI scroll target keeping the non-inverted pinned ScrollView mounted after a jump. */
  pinnedScrollTarget: RefObject<PinnedScrollTarget | null>;
  jumpScrollTarget: RefObject<string | null>;
  jumpAnchor: RefObject<ThreadJumpAnchor>;
  joinPinnedAfterLayout: RefObject<number | null>;
  /** A failed newer page waits for the next drag instead of retrying on every scroll event. */
  newerLoadFailed: RefObject<boolean>;
  pinnedScrollMetrics: RefObject<{ offset: number; viewport: number; content: number }>;
  loadingOlderContent: RefObject<boolean>;
  loadingNewerContent: RefObject<boolean>;
};

/** Owns the chat's ThreadView: what is committed, what is shown, and the scroll/jump refs. */
export function useThreadSnapshot(accountStreamReplies?: boolean | null): ThreadHistory {
  const [view, setView] = useState<MobileThreadView | null>(null);
  const [composingBots, setComposingBots] = useState("");
  const viewRef = useRef<MobileThreadView | null>(null);
  const terminalRunIds = useRef(new Set<string>());
  const snapshotOrigin = useRef<SavedChatsScope | null>(null);
  const pendingSave = useRef<(() => void) | null>(null);
  const historyEpoch = useRef(0);
  const jumpGeneration = useRef(0);
  const refreshGeneration = useRef(0);
  const pinnedScrollTarget = useRef<PinnedScrollTarget | null>(null);
  const jumpScrollTarget = useRef<string | null>(null);
  const jumpAnchor = useRef(new ThreadJumpAnchor());
  const joinPinnedAfterLayout = useRef<number | null>(null);
  const newerLoadFailed = useRef(false);
  const pinnedScrollMetrics = useRef({ offset: 0, viewport: 0, content: 0 });
  const loadingOlderContent = useRef(false);
  const loadingNewerContent = useRef(false);
  const deviceStreamReplies = useSyncExternalStore(
    subscribeResponseStreaming,
    getCachedResponseStreamingEnabled,
    () => false,
  );
  const streamResponses = accountStreamReplies ?? deviceStreamReplies;
  const streamResponsesRef = useRef(streamResponses);
  streamResponsesRef.current = streamResponses;

  const commitView = useCallback((next: MobileThreadView | null) => {
    viewRef.current = next;
    setView((previous) => projectVisibleThreadView(previous, next, streamResponsesRef.current));
    // Read before streamed text is hidden, so a writing bot shows it even with streaming off.
    setComposingBots(
      (next?.live.messages ?? [])
        .filter(
          (message) => message.id.startsWith("progress:") && liveMessageComposing(message.blocks),
        )
        .map((message) => message.botId ?? next?.live.botId ?? "")
        .sort()
        .join(","),
    );
  }, []);

  const updateView = useCallback(
    (updater: (current: MobileThreadView | null) => MobileThreadView | null) => {
      commitView(updater(viewRef.current));
    },
    [commitView],
  );

  useEffect(() => {
    commitView(viewRef.current);
  }, [streamResponses]);

  function clear() {
    pinnedScrollTarget.current = null;
    historyEpoch.current += 1;
    const current = viewRef.current;
    commitView(
      current
        ? {
            live: { ...current.live, messages: [], olderCursor: null, run: null },
            source: "live",
            expandedHistory: false,
            jumpedWindow: null,
          }
        : null,
    );
  }

  return {
    view,
    snap: view?.live ?? null,
    composingBots,
    showingSaved: view?.source === "cached",
    commitView,
    updateView,
    clear,
    viewRef,
    terminalRunIds,
    snapshotOrigin,
    pendingSave,
    historyEpoch,
    jumpGeneration,
    refreshGeneration,
    pinnedScrollTarget,
    jumpScrollTarget,
    jumpAnchor,
    joinPinnedAfterLayout,
    newerLoadFailed,
    pinnedScrollMetrics,
    loadingOlderContent,
    loadingNewerContent,
  };
}
