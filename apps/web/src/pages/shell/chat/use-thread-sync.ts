import type {
  AppBootstrap,
  Bot,
  ComputerStatus,
  Group,
  ProductEvent,
  RoutineHistory,
} from "@rakazo/contracts";
import {
  activeThreadRuns,
  appendJumpedNewerPage,
  applyCachedSnapshot,
  applyEventToThreadView,
  cacheableThreadSnapshot,
  createRefreshCoalescer,
  isRunTerminalEvent,
  isRunWorking,
  isThreadSnapshotEvent,
  messageUnreadFor,
  needsThreadSnapshotAfterEvent,
  prependJumpedOlderPage,
  reconcileRefreshedThreadView,
  rememberTerminalRun,
  runThreadSubscription,
  visibleThreadMessages,
  visibleThreadOlderCursor,
} from "@rakazo/core";
import { fetchFresh } from "@rakazo/core/query";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  newLogoAvatarActivitySource,
  openLogoAvatarActivityFeed,
  webLogoAvatarActivity,
} from "../../../lib/bots/logo-avatar-activity.js";
import {
  firstVisibleTranscriptRow,
  transcriptCanSnapAfterFrame,
  transcriptIsNearEnd,
  transcriptIsNearNewerEdge,
} from "../../../lib/chat/transcript-scroll";
import { relistPagesForBlocks } from "../../../lib/pages/page-actions";
import { markOnce } from "../../../lib/platform/performance";
import type { SpaceQueries } from "../../../lib/query/query";
import { queryClient } from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { isComputerStatusEvent, reduceComputerStatus } from "../../../lib/query/thread-events";
import { useEventListener } from "../../../lib/use-event-listener";
import type { ComputerState } from "../computers/use-computer";
import type { useBrowserNotifications } from "../use-browser-notifications";
import type { ThreadState, WebThreadView } from "./use-thread-state";

function applyThreadEvent(
  event: ProductEvent,
  commitView: (next: WebThreadView | null) => void,
  commitComputer: (next: ComputerStatus | null) => void,
  viewRef: RefObject<WebThreadView | null>,
  computerRef: RefObject<ComputerStatus | null>,
) {
  if (isThreadSnapshotEvent(event)) {
    const current = viewRef.current;
    if (current) commitView(applyEventToThreadView(current, event));
  }
  if (isComputerStatusEvent(event)) {
    const next = reduceComputerStatus(computerRef.current, event);
    commitComputer(next);
  }
}

/** Loads the open chat, keeps it live, and pages in its older history. */
export function useThreadSync({
  rpc,
  queries,
  thread,
  computerState,
  seed,
  active,
  inGroup,
  groupId,
  activeGroup,
  activeBotId,
  activeGroupId,
  botsRef,
  searchParamsRef,
  refreshBots,
  notifyBrowserForEvent,
  markBotReadIfVisible,
  markGroupReadOnReply,
  clearReadBoundary,
  meId,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  queries: SpaceQueries;
  thread: ThreadState;
  computerState: ComputerState;
  seed: AppBootstrap | undefined;
  active: Bot | undefined;
  inGroup: boolean;
  groupId: string | undefined;
  activeGroup: Group | undefined;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  botsRef: RefObject<Bot[]>;
  searchParamsRef: RefObject<URLSearchParams>;
  refreshBots: (includeArchived?: boolean) => Promise<void>;
  notifyBrowserForEvent: ReturnType<typeof useBrowserNotifications>["notifyBrowserForEvent"];
  markBotReadIfVisible: (botId: string) => void;
  markGroupReadOnReply: (groupId: string) => void;
  clearReadBoundary?: () => void;
  /** The signed-in person: another member's message is new to them, their own is not. */
  meId: string | undefined;
}) {
  const {
    view,
    viewRef,
    snapshot,
    commitView,
    updateView,
    setRoutines,
    setRoutinesBotId,
    setTaughtSkills,
    setTaughtSkillsBotId,
    bootstrappedThread,
    historyEpoch,
    jumpGeneration,
    messageScroll,
    resetHistory,
  } = thread;
  const {
    computerRef,
    commitComputer,
    cacheComputerFor,
    showCachedComputer,
    computerOpenRef,
    computerBotIdRef,
    refreshComputerScreen,
    isOwnControlEvent,
    isOwnAnswer,
  } = computerState;
  function readControlEventScreen(botId: string, event: ProductEvent) {
    const own =
      event.payload.answered === true
        ? isOwnAnswer(botId)
        : isOwnControlEvent(botId, event.type, event.payload.leaseId);
    if (!own) void refreshComputerScreen(botId).catch(() => undefined);
    return own;
  }

  const threadRefreshEpoch = useRef(0);
  const groupRefreshEpoch = useRef(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const loadingNewerMeta = useRef<{
    epoch: number;
    jumpGen: number;
    targetKey: string;
  } | null>(null);
  const failedNewerProbe = useRef<{
    threadId: string;
    probeSeq: number;
    jumpGen: number;
  } | null>(null);
  const resetNewerLoad = () => {
    loadingNewerMeta.current = null;
    setLoadingNewer(false);
    failedNewerProbe.current = null;
  };
  const resetNewerLoadFailed = useCallback(() => {
    const hadFailure = failedNewerProbe.current !== null;
    failedNewerProbe.current = null;
    return hadFailure;
  }, []);
  const readerScrollEpoch = useRef(0);
  const pendingSnaps = useRef(new Set<number>());
  useEventListener(
    document,
    "scroll",
    (event) => {
      if (event.target === messageScroll.current) readerScrollEpoch.current += 1;
    },
    true,
  );
  useEffect(() => {
    return () => {
      readerScrollEpoch.current += 1;
      for (const frame of pendingSnaps.current) window.cancelAnimationFrame(frame);
      pendingSnaps.current.clear();
    };
  }, [messageScroll]);

  // A very fast run can finish over SSE while its threads.send response is still
  // returning. Do not let that late receipt resurrect terminal work as queued.
  const terminalRunReceipts = useRef(new Set<string>());

  /**
   * Each chat's last snapshot, so reopening it paints at once. The live load and
   * subscription still run and replace it, so it is only ever a first frame.
   */
  function cachedThreadKey(target: { botId: string } | { groupId: string }) {
    return queries.threads.get.queryKey({ input: target });
  }

  function snapTranscriptToEndAfterFrame() {
    const queuedElement = messageScroll.current;
    if (!queuedElement) return;
    const queuedScrollTop = queuedElement.scrollTop;
    const epoch = historyEpoch.current;
    const readerEpoch = readerScrollEpoch.current;
    const botId = activeBotId.current;
    const groupId = activeGroupId.current;
    const frame = window.requestAnimationFrame(() => {
      pendingSnaps.current.delete(frame);
      if (
        epoch !== historyEpoch.current ||
        readerEpoch !== readerScrollEpoch.current ||
        botId !== activeBotId.current ||
        groupId !== activeGroupId.current ||
        viewRef.current?.jumpedWindow ||
        viewRef.current?.expandedHistory
      )
        return;
      const element = messageScroll.current;
      if (!element) return;
      if (transcriptCanSnapAfterFrame(element, queuedElement, queuedScrollTop)) {
        element.scrollTop = element.scrollHeight;
      } else if (element !== queuedElement && !queuedElement.isConnected) {
        // A bot switch remounts the transcript, so the queued element is the
        // detached one. The scroll epoch still guards the replacement's reader position.
        element.scrollTop = element.scrollHeight;
      }
    });
    pendingSnaps.current.add(frame);
  }

  async function refreshGroupThread(id: string, signal?: AbortSignal) {
    const readerEpoch = readerScrollEpoch.current;
    const preRequestElement = messageScroll.current;
    const stickToEnd = !preRequestElement || transcriptIsNearEnd(preRequestElement);
    markOnce("rk:renderer:thread-request-start");
    const request = ++groupRefreshEpoch.current;
    const snap = await rpc.threads.get({ groupId: id }, signal ? { signal } : undefined);
    markOnce("rk:renderer:thread-response");
    if (activeGroupId.current !== id || request !== groupRefreshEpoch.current) return snap;
    const reconciled = reconcileRefreshedThreadView(
      viewRef.current,
      snap,
      computerRef.current,
      true,
    );
    // Re-read the scroller: the await gave a chat switch time to remount the
    // transcript, so the pre-request element may now be detached. The replacement
    // can start at the top; only stick if no scroll occurred during the load.
    const scrollElement = messageScroll.current;
    const transcriptRemounted = scrollElement !== null && scrollElement !== preRequestElement;
    webLogoAvatarActivity.reconcile(snap);
    commitView(reconciled.view);
    if (!computerOpenRef.current) commitComputer(null);
    setRoutines([]);
    setRoutinesBotId(null);
    // Keep the search-jump or expanded-history viewport; live tail still accepts events.
    if (
      stickToEnd &&
      readerEpoch === readerScrollEpoch.current &&
      (transcriptRemounted || !scrollElement || transcriptIsNearEnd(scrollElement)) &&
      !reconciled.view.expandedHistory &&
      !reconciled.view.jumpedWindow
    ) {
      snapTranscriptToEndAfterFrame();
    }
    return snap;
  }

  /** `readScreen: false` leaves the screen to a caller that already reads it. */
  async function refreshThread(
    id: string,
    signal?: AbortSignal,
    { readScreen = true }: { readScreen?: boolean } = {},
  ) {
    const readerEpoch = readerScrollEpoch.current;
    const preRequestElement = messageScroll.current;
    const stickToEnd = !preRequestElement || transcriptIsNearEnd(preRequestElement);
    markOnce("rk:renderer:thread-request-start");
    const epoch = historyEpoch.current;
    const request = ++threadRefreshEpoch.current;
    // Apply threads.get as soon as it returns so stop/takeover status is not held behind
    // routines/skills/screen fetches (progress can advance the cursor meanwhile).
    const snap = await rpc.threads.get({ botId: id }, signal ? { signal } : undefined);
    markOnce("rk:renderer:thread-response");
    if (
      activeBotId.current !== id ||
      epoch !== historyEpoch.current ||
      request !== threadRefreshEpoch.current
    ) {
      return snap;
    }
    // Re-read the scroller: the await gave a bot switch time to remount the
    // transcript, so the pre-request element may now be detached. The replacement
    // can start at the top; only stick if no scroll occurred during the load.
    const scrollElement = messageScroll.current;
    const transcriptRemounted = scrollElement !== null && scrollElement !== preRequestElement;
    const reconciled = reconcileRefreshedThreadView(
      viewRef.current,
      snap,
      computerRef.current,
      true,
    );
    webLogoAvatarActivity.reconcile(snap);
    commitView(reconciled.view);
    commitComputer(reconciled.computer);
    cacheComputerFor(id, { computer: reconciled.computer });
    if (
      stickToEnd &&
      readerEpoch === readerScrollEpoch.current &&
      (transcriptRemounted || !scrollElement || transcriptIsNearEnd(scrollElement)) &&
      !reconciled.view.expandedHistory &&
      !reconciled.view.jumpedWindow
    ) {
      snapTranscriptToEndAfterFrame();
    }
    void Promise.all([
      // Runs after routine changes too, so an older read in flight is not reused.
      fetchFresh(queryClient, queries.routines.list.queryOptions({ input: { botId: id } })).catch(
        () => null,
      ),
      fetchFresh(queryClient, queries.skills.list.queryOptions({ input: { botId: id } })).catch(
        () => null,
      ),
      readScreen ? refreshComputerScreen(id).catch(() => null) : null,
    ]).then(([routines, skills]) => {
      if (
        activeBotId.current !== id ||
        epoch !== historyEpoch.current ||
        request !== threadRefreshEpoch.current
      ) {
        return;
      }
      if (routines) {
        setRoutines(routines);
        setRoutinesBotId(id);
      }
      if (skills) {
        setTaughtSkills(skills);
        setTaughtSkillsBotId(id);
      }
    });
    return snap;
  }

  /** An open run history that already lists the finished run shows its outcome without its poll. */
  function refreshRoutineHistory(runId: string | null | undefined) {
    if (!runId) return;
    void queryClient.invalidateQueries({
      queryKey: queries.routines.history.key(),
      predicate: (query) =>
        (query.state.data as { pages?: RoutineHistory[] } | undefined)?.pages?.some((page) =>
          page.runs.some((run) => run.id === runId),
        ) ?? false,
    });
  }

  async function loadOlderMessages() {
    const targetBotId = inGroup ? undefined : active?.id;
    const targetGroupId = inGroup ? groupId : undefined;
    const snapshotMatchesTarget = targetGroupId
      ? snapshot?.groupId === targetGroupId
      : snapshot?.botId === targetBotId;
    const before = visibleThreadOlderCursor(view);
    if (
      (!targetBotId && !targetGroupId) ||
      !snapshotMatchesTarget ||
      before == null ||
      loadingOlder
    )
      return;
    const scrollElement = messageScroll.current;
    // Hold the first visible row steady: a plain height delta would also count
    // content appended at the bottom while the older page was loading.
    const anchorRow = firstVisibleTranscriptRow(scrollElement);
    const anchorTop = anchorRow?.offsetTop ?? null;
    const previousHeight = scrollElement?.scrollHeight ?? 0;
    const epoch = historyEpoch.current;
    const wasJumped = Boolean(view?.jumpedWindow);
    const stillCurrent = () =>
      epoch === historyEpoch.current &&
      activeBotId.current === targetBotId &&
      activeGroupId.current === targetGroupId;
    setLoadingOlder(true);
    try {
      const page = await rpc.threads.messages({
        ...(targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! }),
        before,
      });
      if (!stillCurrent()) return;
      const current = viewRef.current;
      if (
        !current ||
        visibleThreadOlderCursor(current) !== before ||
        Boolean(current.jumpedWindow) !== wasJumped
      ) {
        return;
      }
      updateView((prev) =>
        prev &&
        visibleThreadOlderCursor(prev) === before &&
        Boolean(prev.jumpedWindow) === wasJumped
          ? prependJumpedOlderPage(prev, page)
          : prev,
      );
      window.requestAnimationFrame(() => {
        const element = messageScroll.current;
        // The saved row and height belong to this history and this particular viewport.
        if (
          !element ||
          element !== scrollElement ||
          !stillCurrent() ||
          Boolean(viewRef.current?.jumpedWindow) !== wasJumped
        )
          return;
        element.scrollTop +=
          anchorRow?.isConnected && anchorTop !== null
            ? anchorRow.offsetTop - anchorTop
            : element.scrollHeight - previousHeight;
      });
    } finally {
      setLoadingOlder(false);
    }
  }

  async function loadNewerMessages() {
    const targetBotId = inGroup ? undefined : active?.id;
    const targetGroupId = inGroup ? groupId : undefined;
    const current = viewRef.current;
    const jumped = current?.jumpedWindow;
    const snapshotMatchesTarget = targetGroupId
      ? current?.live.groupId === targetGroupId
      : current?.live.botId === targetBotId;
    const jumpGen = jumpGeneration?.current ?? 0;
    const epoch = historyEpoch.current;
    const targetKey = targetGroupId ? `group:${targetGroupId}` : `bot:${targetBotId}`;
    const inFlight = loadingNewerMeta.current;
    if (
      (!targetBotId && !targetGroupId) ||
      !snapshotMatchesTarget ||
      !jumped ||
      (inFlight &&
        inFlight.epoch === epoch &&
        inFlight.jumpGen === jumpGen &&
        inFlight.targetKey === targetKey) ||
      (failedNewerProbe.current?.threadId === jumped.threadId &&
        failedNewerProbe.current.probeSeq === jumped.probeSeq &&
        failedNewerProbe.current.jumpGen === jumpGen)
    ) {
      return;
    }
    const probe = jumped.probeSeq;
    const jumpedThreadId = jumped.threadId;
    const scrollElement = messageScroll.current;
    const readerEpoch = readerScrollEpoch.current;
    const nearEndBeforeLoad = Boolean(scrollElement && transcriptIsNearEnd(scrollElement));
    const stillCurrent = () =>
      epoch === historyEpoch.current &&
      jumpGen === (jumpGeneration?.current ?? 0) &&
      activeBotId.current === targetBotId &&
      activeGroupId.current === targetGroupId;
    const sameWindow = (viewState: WebThreadView | null) =>
      Boolean(
        viewState?.jumpedWindow &&
          viewState.jumpedWindow.threadId === jumpedThreadId &&
          viewState.jumpedWindow.probeSeq === probe,
      );
    const meta = { epoch, jumpGen, targetKey };
    loadingNewerMeta.current = meta;
    setLoadingNewer(true);
    let visibleUnchanged = false;
    let stalled = false;
    try {
      const page = await bestEffort(
        "load newer messages",
        rpc.threads.messages({
          ...(targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! }),
          around: { seq: probe },
        }),
      );
      if (!stillCurrent() || !sameWindow(viewRef.current)) return;
      if (!page) {
        failedNewerProbe.current = { threadId: jumpedThreadId, probeSeq: probe, jumpGen };
        return;
      }
      let bridged = false;
      updateView((prev) => {
        if (!prev || !sameWindow(prev)) return prev;
        const visibleBefore = visibleThreadMessages(prev).length;
        const next = appendJumpedNewerPage(prev, page, page.coveredThroughSeq);
        if (next === prev) {
          stalled = true;
          return prev;
        }
        bridged = next.jumpedWindow === null;
        visibleUnchanged = visibleThreadMessages(next).length === visibleBefore;
        return next;
      });
      if (stalled) {
        failedNewerProbe.current = { threadId: jumpedThreadId, probeSeq: probe, jumpGen };
        return;
      }
      failedNewerProbe.current = null;
      if (bridged && nearEndBeforeLoad && readerEpoch === readerScrollEpoch.current) {
        const frame = window.requestAnimationFrame(() => {
          pendingSnaps.current.delete(frame);
          const element = messageScroll.current;
          if (
            !element ||
            element !== scrollElement ||
            !stillCurrent() ||
            readerEpoch !== readerScrollEpoch.current ||
            viewRef.current?.jumpedWindow
          ) {
            return;
          }
          if (transcriptIsNearEnd(element)) element.scrollTop = element.scrollHeight;
        });
        pendingSnaps.current.add(frame);
      }
    } finally {
      if (loadingNewerMeta.current === meta) {
        loadingNewerMeta.current = null;
        setLoadingNewer(false);
      }
      if (
        !stalled &&
        visibleUnchanged &&
        stillCurrent() &&
        viewRef.current?.jumpedWindow &&
        scrollElement &&
        scrollElement === messageScroll.current &&
        scrollElement.clientHeight > 0 &&
        transcriptIsNearNewerEdge(scrollElement)
      ) {
        void loadNewerMessages();
      }
    }
  }

  useEffect(() => {
    if (!active) return;
    resetNewerLoad();
    const pendingJump = searchParamsRef.current.get("m");
    showCachedComputer(active.id);
    if (!pendingJump) {
      resetHistory();
    } else {
      historyEpoch.current += 1;
    }
    const threadKey = cachedThreadKey({ botId: active.id });
    const cachedThread = pendingJump
      ? undefined
      : (queryClient.getQueryData(threadKey) ??
        (seed?.thread?.botId === active.id ? seed.thread : undefined));
    if (
      cachedThread &&
      viewRef.current?.live.botId !== active.id &&
      (active.threadStatus === undefined ||
        activeThreadRuns(cachedThread).some((run) => isRunWorking(run.status)) ===
          isRunWorking(active.threadStatus))
    )
      commitView(applyCachedSnapshot(viewRef.current, cachedThread));
    const sidebarRefresh = createRefreshCoalescer(() => refreshBots());
    const snapshotRefresh = createRefreshCoalescer(() => refreshThread(active.id));
    const abort = new AbortController();
    const avatarSource = newLogoAvatarActivitySource();
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: async () => {
        const primed = bootstrappedThread.current;
        bootstrappedThread.current = null;
        // Pending search jumps load the around-page separately; avoid replacing it with latest.
        return primed?.botId === active.id
          ? primed
          : pendingJump
            ? rpc.threads.get({ botId: active.id }, { signal: abort.signal })
            : refreshThread(active.id, abort.signal);
      },
      loadHead: () => rpc.threads.head({ botId: active.id }, { signal: abort.signal }),
      refresh: () => refreshThread(active.id, abort.signal),
      currentSnapshot: () => viewRef.current?.live ?? null,
      subscribe: (cursor, signal) =>
        openLogoAvatarActivityFeed(
          avatarSource,
          viewRef.current?.live ?? null,
          cursor,
          signal,
          () => rpc.threads.subscribe({ botId: active.id, cursor }, { signal }),
        ),
      beforeEvent: (event) => {
        webLogoAvatarActivity.apply(avatarSource, event);
        rememberTerminalRun(terminalRunReceipts.current, event);
      },
      applyEvent: (event) =>
        applyThreadEvent(event, commitView, commitComputer, viewRef, computerRef),
      onEvent: (event, initial) => {
        const currentBot = botsRef.current.find((bot) => bot.id === active.id);
        notifyBrowserForEvent(
          event,
          initial.threadId,
          initial.cursor,
          true,
          currentBot?.name ?? active.name,
          currentBot?.notifyOnFinish ?? false,
          undefined,
        );
        if (event.type === "thread.cleared") {
          resetHistory();
          clearReadBoundary?.();
          resetNewerLoad();
        }
        if (event.type === "bot.archived") {
          void refreshBots(true).catch(() => undefined);
        } else if (
          event.type === "bot.spawned" ||
          event.type === "bot.deleted" ||
          event.type === "bot.updated" ||
          event.type === "group.created" ||
          event.type === "run.started" ||
          isRunTerminalEvent(event) ||
          event.type === "thread.cleared"
        ) {
          void sidebarRefresh.invalidate().catch(() => undefined);
        }
        if (event.type === "thread.message.created") {
          const blocks = (event.payload.blocks as Array<{ kind?: string }>) ?? [];
          relistPagesForBlocks(queries, queryClient, blocks);
          if (blocks.some((block) => block.kind === "child_bot")) {
            void sidebarRefresh.invalidate().catch(() => undefined);
          }
          if (messageUnreadFor(event.payload, meId)) markBotReadIfVisible(active.id);
        }
        if (needsThreadSnapshotAfterEvent(event) || event.type === "skill.teaching.stopped") {
          // waiting_input: reconcile ask cards if a stale post-send refresh raced SSE.
          void bestEffort("refresh thread snapshot", snapshotRefresh.invalidate());
        } else if (
          event.type === "computer.status" &&
          event.payload.status === "running" &&
          event.botId === active.id &&
          computerRef.current?.botId !== active.id
        ) {
          void bestEffort("read started computer status", snapshotRefresh.invalidate());
        } else if (isComputerStatusEvent(event)) {
          // This tab's own take or release already reads the new screen.
          const own = readControlEventScreen(active.id, event);
          // In a shared Space the event does not say who took control; the snapshot does. An own
          // grant may still be someone else's while this tab's call is out, so it reconciles too.
          if (event.type === "computer.takeover.granted" && computerRef.current?.shared) {
            if (own)
              void refreshThread(active.id, undefined, { readScreen: false }).catch(
                () => undefined,
              );
            else void snapshotRefresh.invalidate().catch(() => undefined);
          }
        }
        if (isRunTerminalEvent(event)) refreshRoutineHistory(event.runId);
      },
    });
    return () => {
      sidebarRefresh.dispose();
      snapshotRefresh.dispose();
      abort.abort();
      webLogoAvatarActivity.resetSource(avatarSource);
      const left = cacheableThreadSnapshot(viewRef.current);
      if (left?.botId === active.id && !left.groupId) queryClient.setQueryData(threadKey, left);
    };
  }, [active?.id, markBotReadIfVisible, notifyBrowserForEvent, meId]);

  useEffect(() => {
    if (!groupId || !activeGroup) return;
    resetNewerLoad();
    const pendingJump = searchParamsRef.current.get("m");
    if (!pendingJump) {
      resetHistory();
    } else {
      historyEpoch.current += 1;
    }
    const threadKey = cachedThreadKey({ groupId });
    const cachedThread = pendingJump ? undefined : queryClient.getQueryData(threadKey);
    if (cachedThread && viewRef.current?.live.groupId !== groupId) {
      commitView(applyCachedSnapshot(viewRef.current, cachedThread));
    }
    const sidebarRefresh = createRefreshCoalescer(() => refreshBots());
    const snapshotRefresh = createRefreshCoalescer(() => refreshGroupThread(groupId));
    const abort = new AbortController();
    const avatarSource = newLogoAvatarActivitySource();
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: () =>
        pendingJump
          ? rpc.threads.get({ groupId }, { signal: abort.signal })
          : refreshGroupThread(groupId, abort.signal),
      loadHead: () => rpc.threads.head({ groupId }, { signal: abort.signal }),
      refresh: () => refreshGroupThread(groupId, abort.signal),
      currentSnapshot: () => viewRef.current?.live ?? null,
      subscribe: (cursor, signal) =>
        openLogoAvatarActivityFeed(
          avatarSource,
          viewRef.current?.live ?? null,
          cursor,
          signal,
          () => rpc.threads.subscribe({ groupId, cursor }, { signal }),
        ),
      beforeEvent: (event) => webLogoAvatarActivity.apply(avatarSource, event),
      applyEvent: (event) =>
        applyThreadEvent(
          event,
          commitView,
          (next) => {
            if (isComputerStatusEvent(event) && event.botId !== computerBotIdRef.current) return;
            commitComputer(next);
          },
          viewRef,
          computerRef,
        ),
      onEvent: (event, initial) => {
        const eventBot = botsRef.current.find((bot) => bot.id === event.botId);
        notifyBrowserForEvent(
          event,
          initial.threadId,
          initial.cursor,
          true,
          eventBot?.name ?? activeGroup.name,
          true,
          groupId,
        );
        if (event.type === "thread.cleared") {
          resetHistory();
          clearReadBoundary?.();
          resetNewerLoad();
        }
        if (event.type === "thread.message.created" && messageUnreadFor(event.payload, meId)) {
          markGroupReadOnReply(groupId);
        }
        if (event.type === "thread.message.created") {
          relistPagesForBlocks(
            queries,
            queryClient,
            (event.payload.blocks as Array<{ kind?: string }>) ?? [],
          );
        }
        if (
          event.type === "run.started" ||
          event.type === "bot.updated" ||
          event.type === "group.updated" ||
          isRunTerminalEvent(event) ||
          event.type === "thread.cleared"
        ) {
          void sidebarRefresh.invalidate().catch(() => undefined);
        }
        if (needsThreadSnapshotAfterEvent(event)) {
          // waiting_input: reconcile ask cards if a stale post-send refresh raced SSE.
          void bestEffort("refresh group snapshot", snapshotRefresh.invalidate());
        }
        // The initiating tab already reads the screen; request answers do not change it.
        const computerBotId = computerBotIdRef.current;
        if (isComputerStatusEvent(event) && computerBotId && event.botId === computerBotId) {
          readControlEventScreen(computerBotId, event);
        }
        if (isRunTerminalEvent(event)) refreshRoutineHistory(event.runId);
      },
    });
    return () => {
      sidebarRefresh.dispose();
      snapshotRefresh.dispose();
      abort.abort();
      webLogoAvatarActivity.resetSource(avatarSource);
      const left = cacheableThreadSnapshot(viewRef.current);
      if (left?.groupId === groupId) queryClient.setQueryData(threadKey, left);
    };
  }, [activeGroup?.id, groupId, notifyBrowserForEvent, markGroupReadOnReply, meId]);

  // Memoized children take these, so they stay referentially stable across renders.
  const refreshThreadRef = useRef(refreshThread);
  refreshThreadRef.current = refreshThread;
  const refreshGroupThreadRef = useRef(refreshGroupThread);
  refreshGroupThreadRef.current = refreshGroupThread;
  const loadOlderMessagesRef = useRef(loadOlderMessages);
  loadOlderMessagesRef.current = loadOlderMessages;
  const loadOlder = useCallback(() => loadOlderMessagesRef.current(), []);
  const loadNewerMessagesRef = useRef(loadNewerMessages);
  loadNewerMessagesRef.current = loadNewerMessages;
  const loadNewer = useCallback(() => loadNewerMessagesRef.current(), []);
  const refreshActiveThread = useCallback(async () => {
    const groupId = activeGroupId.current;
    if (groupId) {
      await refreshGroupThreadRef.current(groupId);
      return;
    }
    const id = activeBotId.current;
    if (!id) return;
    await refreshThreadRef.current(id);
  }, []);

  return {
    refreshThread,
    refreshGroupThread,
    refreshThreadRef,
    refreshGroupThreadRef,
    refreshActiveThread,
    loadOlder,
    loadingOlder,
    loadNewer,
    loadingNewer,
    resetNewerLoadFailed,
    terminalRunReceipts,
  };
}
