import type {
  AppBootstrap,
  Bot,
  ComputerStatus,
  Group,
  ProductEvent,
  RoutineHistory,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  activeThreadRuns,
  appendNewerThreadPage,
  createRefreshCoalescer,
  forwardProbeAfterPage,
  isRunTerminalEvent,
  isRunWorking,
  isThreadSnapshotEvent,
  leaveThreadWindow,
  needsThreadSnapshotAfterEvent,
  reconcileRefreshedThread,
  reduceThreadSnapshot,
  rememberTerminalRun,
  runThreadSubscription,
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
import { localCache } from "../../../lib/cache/local-cache";
import { firstFrameThread } from "../../../lib/chat/first-frame";
import { noteThreadCached, takeInflightThread } from "../../../lib/chat/preload-chats";
import {
  firstVisibleTranscriptRow,
  transcriptCanSnapAfterFrame,
  transcriptIsNearEnd,
} from "../../../lib/chat/transcript-scroll";
import { relistPagesForBlocks } from "../../../lib/pages/page-actions";
import { markOnce } from "../../../lib/platform/performance";
import { endReply } from "../../../lib/platform/reply-timing";
import type { SpaceQueries } from "../../../lib/query/query";
import { queryClient, scopeIdsFromQueryKey } from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import {
  isComputerStatusEvent,
  prependThreadMessagePage,
  reduceComputerStatus,
} from "../../../lib/query/thread-events";
import { useEventListener } from "../../../lib/use-event-listener";
import type { ComputerState } from "../computers/use-computer";
import type { useBrowserNotifications } from "../use-browser-notifications";
import type { ThreadState } from "./use-thread-state";

function applyThreadEvent(
  event: ProductEvent,
  commitSnapshot: (next: ThreadSnapshot | null) => void,
  commitComputer: (next: ComputerStatus | null) => void,
  snapshotRef: RefObject<ThreadSnapshot | null>,
  computerRef: RefObject<ComputerStatus | null>,
) {
  if (isThreadSnapshotEvent(event)) {
    const next = reduceThreadSnapshot(snapshotRef.current, event);
    commitSnapshot(next);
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
  routinesVisible = true,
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
  routinesVisible?: boolean;
}) {
  const {
    snapshot,
    snapshotRef,
    commitSnapshot,
    updateSnapshot,
    setRoutines,
    setRoutinesBotId,
    setTaughtSkills,
    setTaughtSkillsBotId,
    bootstrappedThread,
    expandedHistoryThread,
    historyEpoch,
    messageScroll,
    pinnedAroundRef,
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
  const pendingHistory = useRef<{ threadId: string; epoch: number } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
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

  function readingHistory(threadId: string) {
    const pending = pendingHistory.current;
    return (
      expandedHistoryThread.current === threadId ||
      (pending?.threadId === threadId && pending.epoch === historyEpoch.current)
    );
  }

  function reconcileLatestPage(snap: ThreadSnapshot) {
    const pin = pinnedAroundRef.current;
    if (pin && pin.threadId !== snap.threadId) pinnedAroundRef.current = null;
    return reconcileRefreshedThread(
      snapshotRef.current,
      snap,
      computerRef.current,
      readingHistory(snap.threadId),
      pin?.threadId === snap.threadId ? pin.newerCursor : null,
    );
  }

  function cacheLatestThread(threadKey: ReturnType<typeof cachedThreadKey>, value: ThreadSnapshot) {
    // A search window can have a gap before the live tail.
    if (pinnedAroundRef.current?.threadId === value.threadId) return;
    queryClient.setQueryData(threadKey, value);
    noteThreadCached(threadKey);
    const { userId, spaceId } = scopeIdsFromQueryKey(threadKey);
    const target = value.groupId
      ? { groupId: value.groupId }
      : value.botId
        ? { botId: value.botId }
        : null;
    if (target) void localCache.persistThread(userId, spaceId, target, value);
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
        groupId !== activeGroupId.current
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

  /** The first load brings everything the chat shows but these, which say if a skill is being recorded. */
  function loadTaughtSkills(id: string) {
    void bestEffort(
      "load bot skills",
      fetchFresh(queryClient, queries.skills.list.queryOptions({ input: { botId: id } })),
    ).then((skills) => {
      if (!skills || activeBotId.current !== id) return;
      setTaughtSkills(skills);
      setTaughtSkillsBotId(id);
    });
  }

  const routinesVisibleRef = useRef(routinesVisible);
  routinesVisibleRef.current = routinesVisible;

  function fetchBotRoutines(id: string, fresh: boolean) {
    const options = queries.routines?.list?.queryOptions?.({ input: { botId: id } });
    if (!options) return undefined;
    return bestEffort(
      "load bot routines",
      fresh ? fetchFresh(queryClient, options) : queryClient.fetchQuery(options),
    );
  }

  function fetchBotSkills(id: string, fresh: boolean) {
    const options = queries.skills?.list?.queryOptions?.({ input: { botId: id } });
    if (!options) return undefined;
    return bestEffort(
      "load bot skills",
      fresh ? fetchFresh(queryClient, options) : queryClient.fetchQuery(options),
    );
  }

  function loadBotSideData(
    id: string,
    epoch: number,
    request: number,
    { readScreen, fresh = false }: { readScreen: boolean; fresh?: boolean },
  ) {
    const loadRoutines = routinesVisibleRef.current;
    if (!loadRoutines && fresh) {
      const options = queries.routines?.list?.queryOptions?.({ input: { botId: id } });
      if (options?.queryKey) {
        void queryClient.invalidateQueries({ queryKey: options.queryKey, exact: true });
      }
      // The chat's subscription outlives this render, so the loaded list's owner is read late.
      setRoutinesBotId((current) => (current === id ? null : current));
    }
    void Promise.all([
      loadRoutines ? fetchBotRoutines(id, fresh) : undefined,
      fetchBotSkills(id, fresh),
      readScreen ? bestEffort("refresh computer screen", refreshComputerScreen(id)) : undefined,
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
  }

  useEffect(() => {
    if (!active || !routinesVisible || thread.routinesBotId === active.id) return;
    const id = active.id;
    const epoch = historyEpoch.current;
    void fetchBotRoutines(id, false)?.then((routines) => {
      if (!routines || activeBotId.current !== id || epoch !== historyEpoch.current) return;
      setRoutines(routines);
      setRoutinesBotId(id);
    });
  }, [active?.id, routinesVisible, thread.routinesBotId, queries]);

  function refreshGroupThread(
    id: string,
    signal?: AbortSignal,
    options?: { joinPrefetch?: boolean },
  ) {
    return refreshChat({ groupId: id }, signal, options);
  }

  /** `readScreen: false` leaves the screen to a caller that already reads it. */
  function refreshThread(
    id: string,
    signal?: AbortSignal,
    options?: { readScreen?: boolean; joinPrefetch?: boolean },
  ) {
    return refreshChat({ botId: id }, signal, options);
  }

  async function refreshChat(
    target: { botId: string } | { groupId: string },
    signal?: AbortSignal,
    {
      readScreen = true,
      joinPrefetch = false,
    }: { readScreen?: boolean; joinPrefetch?: boolean } = {},
  ) {
    const group = "groupId" in target;
    const id = group ? target.groupId : target.botId;
    const generation = group ? groupRefreshEpoch : threadRefreshEpoch;
    const readerEpoch = readerScrollEpoch.current;
    const preRequestElement = messageScroll.current;
    const stickToEnd = !preRequestElement || transcriptIsNearEnd(preRequestElement);
    markOnce("rk:renderer:thread-request-start");
    const epoch = historyEpoch.current;
    const request = ++generation.current;
    // Apply threads.get as soon as it returns so stop/takeover status is not held behind
    // routines/skills/screen fetches (progress can advance the cursor meanwhile).
    const threadKey = cachedThreadKey(target);
    const snap = await ((joinPrefetch ? takeInflightThread(threadKey, signal) : undefined) ??
      rpc.threads.get(target, signal ? { signal } : undefined));
    markOnce("rk:renderer:thread-response");
    if (
      (group ? activeGroupId : activeBotId).current !== id ||
      epoch !== historyEpoch.current ||
      request !== generation.current
    ) {
      return snap;
    }
    // Re-read the scroller: the await gave a bot switch time to remount the
    // transcript, so the pre-request element may now be detached. The replacement
    // can start at the top; only stick if no scroll occurred during the load.
    const scrollElement = messageScroll.current;
    const transcriptRemounted = scrollElement !== null && scrollElement !== preRequestElement;
    const reconciled = reconcileLatestPage(snap);
    webLogoAvatarActivity.reconcile(snap);
    commitSnapshot(reconciled.snapshot);
    cacheLatestThread(threadKey, reconciled.snapshot);
    if (group) {
      if (!computerOpenRef.current) commitComputer(null);
      setRoutines([]);
      setRoutinesBotId(null);
    } else {
      commitComputer(reconciled.computer);
      cacheComputerFor(id, { computer: reconciled.computer });
    }
    if (
      stickToEnd &&
      readerEpoch === readerScrollEpoch.current &&
      (transcriptRemounted || !scrollElement || transcriptIsNearEnd(scrollElement)) &&
      !readingHistory(snap.threadId)
    ) {
      snapTranscriptToEndAfterFrame();
    }
    if (!group) loadBotSideData(id, epoch, request, { readScreen, fresh: !joinPrefetch });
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

  const pendingNewer = useRef<typeof pinnedAroundRef.current>(null);
  const pin = pinnedAroundRef.current;
  const loadNewer = useCallback(async () => {
    if (!pin || pinnedAroundRef.current !== pin || pendingNewer.current === pin) return;
    const epoch = historyEpoch.current;
    const probe = pin.probeSeq ?? pin.newerCursor + 1;
    pendingNewer.current = pin;
    try {
      const page = await bestEffort(
        "load newer messages",
        rpc.threads.messages({
          ...(pin.groupId ? { groupId: pin.groupId } : { botId: pin.botId! }),
          around: { seq: probe },
        }),
      );
      const current = snapshotRef.current;
      if (
        !page ||
        epoch !== historyEpoch.current ||
        page.threadId !== pin.threadId ||
        current?.threadId !== pin.threadId ||
        pinnedAroundRef.current !== pin
      )
        return;
      const next = appendNewerThreadPage(current, pin.newerCursor, page, page.coveredThroughSeq);
      const step = forwardProbeAfterPage({
        probe,
        newerCursor: pin.newerCursor,
        nextCursor: next.newerCursor,
        reportedCoverage: page.coveredThroughSeq ?? null,
        carriedCoverage: pin.coveredThroughSeq,
      });
      if (step.stalled) return;
      pinnedAroundRef.current =
        next.newerCursor === null
          ? null
          : {
              ...pin,
              newerCursor: next.newerCursor,
              probeSeq: step.probe,
              coveredThroughSeq: step.coverage,
            };
      // A page of hidden messages can advance the probe without changing the rows.
      commitSnapshot({ ...next.snapshot });
    } finally {
      if (pendingNewer.current === pin) pendingNewer.current = null;
    }
  }, [pin, rpc]);

  const showLatest = useCallback(() => {
    const pin = pinnedAroundRef.current;
    const current = snapshotRef.current;
    if (!pin || current?.threadId !== pin.threadId) return;
    resetHistory();
    commitSnapshot(leaveThreadWindow(current, pin.newerCursor));
    // Both the outgoing window and the live tail predate a send that leaves history.
    return current.messages;
  }, []);

  async function loadOlderMessages() {
    const targetBotId = inGroup ? undefined : active?.id;
    const targetGroupId = inGroup ? groupId : undefined;
    const snapshotMatchesTarget = targetGroupId
      ? snapshot?.groupId === targetGroupId
      : snapshot?.botId === targetBotId;
    if (
      (!targetBotId && !targetGroupId) ||
      !snapshotMatchesTarget ||
      snapshot?.olderCursor == null ||
      loadingOlder
    )
      return;
    // Prepending older messages to a search window still leaves its newer messages missing.
    const scrollElement = messageScroll.current;
    const epoch = historyEpoch.current;
    const before = snapshot.olderCursor;
    const stillCurrent = () =>
      epoch === historyEpoch.current &&
      activeBotId.current === targetBotId &&
      activeGroupId.current === targetGroupId;
    // Keep the page boundary stable across an overlapping refresh from the first request.
    const request = { threadId: snapshot.threadId, epoch };
    pendingHistory.current = request;
    setLoadingOlder(true);
    try {
      const page = await rpc.threads.messages({
        ...(targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! }),
        before,
      });
      // A refresh can replace a search window while this page is in flight.
      if (
        pendingHistory.current !== request ||
        !stillCurrent() ||
        snapshotRef.current?.threadId !== request.threadId ||
        snapshotRef.current.olderCursor !== before ||
        page.threadId !== snapshot.threadId
      )
        return;
      // Hold the first visible row where it is on the screen. A windowed list moves the scroll
      // for the new rows itself, so only what is left may be added here.
      const anchorRow = firstVisibleTranscriptRow(scrollElement);
      const anchorTop = anchorRow?.getBoundingClientRect().top;
      const { scrollTop = 0, scrollHeight = 0 } = scrollElement ?? {};
      expandedHistoryThread.current = page.threadId;
      updateSnapshot((prev) => prependThreadMessagePage(prev, page));
      window.requestAnimationFrame(() => {
        const element = messageScroll.current;
        // The saved row and height belong to this history and this particular viewport.
        if (!element || element !== scrollElement || !stillCurrent()) return;
        element.scrollTop =
          anchorRow?.isConnected && anchorTop !== undefined
            ? element.scrollTop + anchorRow.getBoundingClientRect().top - anchorTop
            : scrollTop + element.scrollHeight - scrollHeight;
      });
    } finally {
      if (pendingHistory.current === request) {
        pendingHistory.current = null;
        setLoadingOlder(false);
      }
    }
  }

  useEffect(() => {
    if (!active) return;
    const pendingJump = searchParamsRef.current.get("m");
    if (!pendingJump) {
      pinnedAroundRef.current = null;
    }
    showCachedComputer(active.id);
    const initialComputer = computerRef.current;
    expandedHistoryThread.current = null;
    historyEpoch.current += 1;
    const threadKey = cachedThreadKey({ botId: active.id });
    const cachedThread = pendingJump ? undefined : firstFrameThread(queries, seed, active);
    let paintedCached: ThreadSnapshot | undefined;
    if (cachedThread && snapshotRef.current?.botId !== active.id) {
      paintedCached = cachedThread;
      commitSnapshot(cachedThread);
    }
    const sidebarRefresh = createRefreshCoalescer(() => refreshBots());
    const snapshotRefresh = createRefreshCoalescer(() => refreshThread(active.id));
    const abort = new AbortController();
    const avatarSource = newLogoAvatarActivitySource();
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: async () => {
        const primed = bootstrappedThread.current;
        bootstrappedThread.current = null;
        if (primed?.botId === active.id) {
          loadTaughtSkills(active.id);
          return primed;
        }
        // Pending search jumps load the around-page separately; avoid replacing it with latest.
        if (pendingJump) return rpc.threads.get({ botId: active.id }, { signal: abort.signal });
        const cachedStatusMatches =
          !paintedCached ||
          active.threadStatus === undefined ||
          activeThreadRuns(paintedCached).some((run) => isRunWorking(run.status)) ===
            isRunWorking(active.threadStatus);
        // Disk-hydrated snapshots always revalidate once via threads.get (matching web-thread-cache.tla:
        // memSource="cached" -> "live") so member statuses, runs, and computer state catch up.
        // Once live in this session, skip threads.head when unread or working status changed.
        if (
          paintedCached &&
          !localCache.isDiskHydrated(threadKey) &&
          !active.unread &&
          cachedStatusMatches &&
          typeof rpc.threads.head === "function"
        ) {
          const head = await bestEffort(
            "check bot thread head",
            rpc.threads.head({ botId: active.id }, { signal: abort.signal }),
          );
          // Another tab can dismiss a warning without advancing the chat cursor.
          const local = computerRef.current;
          const verifyWarning =
            local?.botId === active.id &&
            local.diskFullPercent !== paintedCached.computer?.diskFullPercent;
          if (
            !verifyWarning &&
            head &&
            head.threadId === paintedCached.threadId &&
            head.cursor === paintedCached.cursor
          ) {
            webLogoAvatarActivity.reconcile(paintedCached);
            // Keep any fresher live/cached computer state (e.g. a dismissed disk warning that
            // does not advance the thread cursor); only seed from the snapshot when absent.
            if (paintedCached.computer && computerRef.current?.botId !== active.id) {
              commitComputer(paintedCached.computer);
              cacheComputerFor(active.id, { computer: paintedCached.computer });
            }
            loadBotSideData(active.id, historyEpoch.current, ++threadRefreshEpoch.current, {
              readScreen: true,
            });
            return paintedCached;
          }
        }
        return refreshThread(active.id, abort.signal, { joinPrefetch: true });
      },
      loadHead: () => rpc.threads.head({ botId: active.id }, { signal: abort.signal }),
      refresh: () => refreshThread(active.id, abort.signal),
      currentSnapshot: () => snapshotRef.current,
      subscribe: (cursor, signal) =>
        openLogoAvatarActivityFeed(avatarSource, snapshotRef.current, cursor, signal, () =>
          rpc.threads.subscribe({ botId: active.id, cursor }, { signal }),
        ),
      beforeEvent: (event) => {
        webLogoAvatarActivity.apply(avatarSource, event);
        rememberTerminalRun(terminalRunReceipts.current, event);
      },
      applyEvent: (event) =>
        applyThreadEvent(
          event,
          (next) => commitSnapshot(next, event.type === "thread.progress"),
          commitComputer,
          snapshotRef,
          computerRef,
        ),
      onEvent: (event, initial) => {
        if (event.runId && isRunTerminalEvent(event))
          endReply(event.runId, event.type === "run.completed");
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
        if (event.type === "thread.cleared") resetHistory();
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
      const left = snapshotRef.current;
      if (left?.botId === active.id && !left.groupId) {
        // Live computer events update the panel independently of the transcript.
        const computer = computerRef.current;
        if (computer?.botId === active.id && computer !== initialComputer) {
          cacheComputerFor(active.id, { computer });
          cacheLatestThread(threadKey, { ...left, computer });
        } else cacheLatestThread(threadKey, left);
      }
    };
  }, [active?.id, active?.threadId, notifyBrowserForEvent, rpc]);

  // The subscription outlives a mute change, so its callback reads the latest value.
  const groupMutedRef = useRef(activeGroup?.muted ?? false);
  groupMutedRef.current = activeGroup?.muted ?? false;
  useEffect(() => {
    if (!groupId || !activeGroup) return;
    const pendingJump = searchParamsRef.current.get("m");
    if (!pendingJump) {
      pinnedAroundRef.current = null;
      expandedHistoryThread.current = null;
    }
    historyEpoch.current += 1;
    const threadKey = cachedThreadKey({ groupId });
    const cachedThread = pendingJump ? undefined : queryClient.getQueryData(threadKey);
    let paintedCached: ThreadSnapshot | undefined;
    if (cachedThread && snapshotRef.current?.groupId !== groupId) {
      paintedCached = cachedThread;
      commitSnapshot(cachedThread);
    }
    const sidebarRefresh = createRefreshCoalescer(() => refreshBots());
    const snapshotRefresh = createRefreshCoalescer(() => refreshGroupThread(groupId));
    const abort = new AbortController();
    const avatarSource = newLogoAvatarActivitySource();
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: async () => {
        if (pendingJump) return rpc.threads.get({ groupId }, { signal: abort.signal });
        if (
          paintedCached &&
          !localCache.isDiskHydrated(threadKey) &&
          !activeGroup.unread &&
          typeof rpc.threads.head === "function"
        ) {
          const head = await bestEffort(
            "check group thread head",
            rpc.threads.head({ groupId }, { signal: abort.signal }),
          );
          if (
            head &&
            head.threadId === paintedCached.threadId &&
            head.cursor === paintedCached.cursor
          ) {
            webLogoAvatarActivity.reconcile(paintedCached);
            return paintedCached;
          }
        }
        return refreshGroupThread(groupId, abort.signal, { joinPrefetch: true });
      },
      loadHead: () => rpc.threads.head({ groupId }, { signal: abort.signal }),
      refresh: () => refreshGroupThread(groupId, abort.signal),
      currentSnapshot: () => snapshotRef.current,
      subscribe: (cursor, signal) =>
        openLogoAvatarActivityFeed(avatarSource, snapshotRef.current, cursor, signal, () =>
          rpc.threads.subscribe({ groupId, cursor }, { signal }),
        ),
      beforeEvent: (event) => webLogoAvatarActivity.apply(avatarSource, event),
      applyEvent: (event) =>
        applyThreadEvent(
          event,
          (next) => commitSnapshot(next, event.type === "thread.progress"),
          (next) => {
            if (isComputerStatusEvent(event) && event.botId !== computerBotIdRef.current) return;
            commitComputer(next);
          },
          snapshotRef,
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
          // A member who muted the group hears nothing from it in this browser either.
          !groupMutedRef.current,
          groupId,
        );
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
          isRunTerminalEvent(event)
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
      const left = snapshotRef.current;
      if (left?.groupId === groupId) {
        cacheLatestThread(threadKey, left);
      }
    };
  }, [activeGroup?.id, groupId, notifyBrowserForEvent, rpc]);

  // Memoized children take these, so they stay referentially stable across renders.
  const refreshThreadRef = useRef(refreshThread);
  refreshThreadRef.current = refreshThread;
  const refreshGroupThreadRef = useRef(refreshGroupThread);
  refreshGroupThreadRef.current = refreshGroupThread;
  const loadOlderMessagesRef = useRef(loadOlderMessages);
  loadOlderMessagesRef.current = loadOlderMessages;
  const loadOlder = useCallback(() => loadOlderMessagesRef.current(), []);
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
    paging: {
      onLoadNewer: pin && pin.threadId === snapshot?.threadId ? loadNewer : undefined,
      onShowLatest: showLatest,
      onLoadOlder: loadOlder,
      loadingOlder,
    },
    terminalRunReceipts,
  };
}
