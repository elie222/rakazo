import { useLingui } from "@lingui/react/macro";
import type {
  AppBootstrap,
  Bot,
  BotSection,
  ComputerStatus,
  Group,
  Me,
  Space,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { reorderBotTo } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { replaceEqualDeep } from "@tanstack/react-query";
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { linkedPlanSearch } from "../../../lib/billing/plan-selection";
import {
  applyAccountCapabilities,
  peekBootstrapSeed,
  takeInitialBootstrap,
} from "../../../lib/bootstrap";
import {
  initialBootstrapTarget,
  linkedBotRoute,
  linkedGroupRoute,
} from "../../../lib/bootstrap-target";
import { markOnce } from "../../../lib/platform/performance";
import type { ChatTarget } from "../../../lib/query/query";
import {
  lastChatKey,
  lastChatOf,
  queryClient,
  seedOnLeave,
  spaceSeedKey,
} from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import { useEventListener } from "../../../lib/use-event-listener";
import type { ThreadState } from "../chat/use-thread-state";
import type { useShellNavigation } from "../use-shell-navigation";
import { firstThreadRoute } from "../use-shell-navigation";
import type { RosterDropTarget } from "./roster-drop";
import { resolveRosterDrop } from "./roster-drop";
import { createRosterSignals } from "./roster-signals";

type Navigation = ReturnType<typeof useShellNavigation>;
type ChatRoute = NonNullable<ReturnType<typeof initialBootstrapTarget>>;

type OrderQueueHooks = {
  /** After a refused save with nothing newer queued; the saving flag is still set. */
  rollback?: () => Promise<unknown> | void;
  /** Once the queue is empty and the flag is clear, with whether any save was refused. */
  onDrained?: (refused: boolean) => Promise<unknown>;
};

/**
 * Saves the newest queued order, one request at a time, so a slow answer cannot land after a
 * later one. A refused save runs `rollback` only once nothing newer is queued.
 */
async function saveOrderQueue(
  pending: { current: string[] | null },
  saving: { current: boolean },
  save: (ids: string[]) => Promise<unknown>,
  hooks: OrderQueueHooks,
  refusedBefore = false,
): Promise<void> {
  if (saving.current) return;
  saving.current = true;
  let refused = refusedBefore;
  try {
    while (pending.current) {
      const ids = pending.current;
      pending.current = null;
      try {
        await save(ids);
      } catch {
        refused = true;
        if (pending.current === null) await hooks.rollback?.();
      }
    }
  } finally {
    saving.current = false;
  }
  // A reorder may have arrived while saving and returned early; its own drain reports.
  if (pending.current) return saveOrderQueue(pending, saving, save, hooks, refused);
  await hooks.onDrained?.(refused);
}

function routeChatListed(route: ChatRoute, bots: readonly Bot[], groups: readonly Group[]) {
  return route.groupId
    ? groups.some((group) => group.id === route.groupId)
    : bots.some((bot) => bot.id === route.botId);
}

/** Start a revisited Space with its last roster while fresh bootstrap data loads. */
export function useSpaceRosterSeed(
  userId: string | null,
  spaceId: string | null,
  botId: string | undefined,
  groupId: string | undefined,
) {
  const [initial] = useState(() => {
    const primed = peekBootstrapSeed(botId);
    if (primed) return { seed: primed, startChat: undefined };
    const seed = queryClient.getQueryData(spaceSeedKey(userId, spaceId));
    const lastChat = queryClient.getQueryData(lastChatKey(userId, spaceId));
    return { seed, startChat: botId || groupId ? undefined : lastChatOf(seed, lastChat) };
  });
  return initial;
}

/** The space's bots, groups, sections and spaces, refreshed while the shell is open. */
export function useSpaceRoster({
  rpc,
  seed,
  navigate,
  redirectKeepingOverlay,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  seed: AppBootstrap | undefined;
  navigate: Navigation["navigate"];
  redirectKeepingOverlay: Navigation["redirectKeepingOverlay"];
}) {
  const [groups, setGroups] = useState<Group[]>(seed?.groups ?? []);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const [bots, setBots] = useState<Bot[]>(seed?.bots ?? []);
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const botOrderEpochRef = useRef(0);
  const pendingBotOrderRef = useRef<string[] | null>(null);
  const savingBotOrderRef = useRef(false);
  const [botSections, setBotSections] = useState<BotSection[]>(seed?.botSections ?? []);
  const botSectionsRef = useRef(botSections);
  botSectionsRef.current = botSections;
  const sectionOrderEpochRef = useRef(0);
  const pendingSectionOrderRef = useRef<string[] | null>(null);
  const savingSectionOrderRef = useRef(false);
  const confirmedSectionsRef = useRef<BotSection[]>(botSections);
  /** Set when a re-read left the sections alone because a save was on its way. */
  const sectionsSkippedRef = useRef(false);
  const [spaces, setSpaces] = useState<Space[]>(seed?.spaces ?? []);
  // Until the server says otherwise, an account with nothing in sight is treated as new.
  const [firstBotDue, setFirstBotDue] = useState(true);
  const [archivedBots, setArchivedBots] = useState<Bot[]>(seed?.archivedBots ?? []);
  const [archivedGroups, setArchivedGroups] = useState<Group[]>(seed?.archivedGroups ?? []);
  const [initialBotsLoaded, setInitialBotsLoaded] = useState(Boolean(seed));
  // A failed first load falls back to the shell, whose re-reads and footer can still recover.
  const [initialLoadFailed, setInitialLoadFailed] = useState(false);
  const [bootstrapMe, setBootstrapMe] = useState<Me | null | undefined>(seed?.me);
  // Set when the first load failed without a seed: roster re-reads then fetch the account too,
  // or what it decides (Labs, Billing, ...) would stay hidden until a reload.
  const meMissingRef = useRef(false);
  const accountLoadFailed = useCallback(() => {
    meMissingRef.current = true;
    setBootstrapMe(null);
  }, []);
  // An account arriving another way (a settings save) is newer than a pending re-read, and a
  // shell that is gone must not apply its account over the next one's.
  useEffect(() => {
    if (bootstrapMe) meMissingRef.current = false;
  }, [bootstrapMe]);
  useEffect(
    () => () => {
      meMissingRef.current = false;
    },
    [],
  );
  const callsEnabledRef = useRef(false);
  useEffect(() => {
    callsEnabledRef.current = bootstrapMe?.phoneCallsEnabled === true;
  }, [bootstrapMe?.phoneCallsEnabled]);
  const botsRefreshEpoch = useRef(0);
  const botsRefreshApplied = useRef(0);
  const archivedBotsRefreshEpoch = useRef(0);
  const renderedPath = useRef("");
  renderedPath.current = useLocation().pathname;
  /** Whether the switch to another space that has begun is still on its way; null between switches. */
  const switchingSpace = useRef<(() => boolean) | null>(null);

  /** The chat the URL names now, not at the shell's last render; null on another page's URL. */
  const liveRoute = useCallback((): ChatRoute | null => {
    const { pathname } = window.location;
    const route = initialBootstrapTarget(pathname, false);
    if (!route || route.botId || route.groupId) return route;
    // Only the router knows which chatless paths under /app are the shell's: those it rendered.
    return pathname === renderedPath.current ? route : null;
  }, []);

  const refreshBots = useCallback(
    async (includeArchived = false, replaceBotOrder = false) => {
      markOnce("rk:renderer:bots-request-start");
      const request = ++botsRefreshEpoch.current;
      const botOrderEpoch = botOrderEpochRef.current;
      const sectionOrderEpoch = sectionOrderEpochRef.current;
      const preserveSectionOrder =
        savingSectionOrderRef.current || pendingSectionOrderRef.current !== null;
      const preserveBotOrder = savingBotOrderRef.current || pendingBotOrderRef.current !== null;
      const archivedRequest = includeArchived ? ++archivedBotsRefreshEpoch.current : null;
      if (meMissingRef.current) {
        // Apart from the roster, so a failing account read cannot hold it back. The RPC client
        // reports a transport failure and the API a server one; the flag stays set, so the next
        // re-read tries again.
        void rpc.me().then(
          (me) => {
            if (!meMissingRef.current) return;
            meMissingRef.current = false;
            applyAccountCapabilities(me);
            setBootstrapMe((previous) => previous ?? me);
          },
          () => {},
        );
      }
      const [navigation, archived, archivedGroupList] = await Promise.all([
        rpc.spaces.list({ avatarFiles: true }),
        includeArchived ? rpc.bots.listArchived() : Promise.resolve(null),
        includeArchived ? rpc.groups.listArchived() : Promise.resolve(null),
      ]);
      const { bots: list, botSections: sections, groups: groupList } = navigation.current;
      markOnce("rk:renderer:bots-response");
      const botsFresh = request === botsRefreshEpoch.current;
      const archivedFresh =
        archivedRequest != null && archivedRequest === archivedBotsRefreshEpoch.current;
      // A newer non-archived refresh can win the bots epoch while an older
      // includeArchived request still owns archivedBotsRefreshEpoch — apply
      // whichever slices are still current.
      if (!botsFresh && !archivedFresh) return;
      // Keeping unchanged values lets a re-read that found nothing new skip rendering.
      if (archivedFresh && archived)
        setArchivedBots((previous) => replaceEqualDeep(previous, archived));
      if (archivedFresh && archivedGroupList)
        setArchivedGroups((previous) => replaceEqualDeep(previous, archivedGroupList));
      if (!botsFresh) return;
      if (
        botOrderEpoch === botOrderEpochRef.current &&
        (replaceBotOrder || (!preserveBotOrder && !savingBotOrderRef.current))
      ) {
        setBots((previous) => replaceEqualDeep(previous, list));
      }
      if (sectionOrderEpoch === sectionOrderEpochRef.current && !preserveSectionOrder) {
        sectionsSkippedRef.current = false;
        setBotSections((previous) => replaceEqualDeep(previous, sections));
      } else {
        // The drain of the section saves reads again, or this answer's names and membership
        // would not show until some other refresh.
        sectionsSkippedRef.current = true;
      }
      setGroups((previous) => replaceEqualDeep(previous, groupList));
      setSpaces((previous) => replaceEqualDeep(previous, navigation.spaces));
      setFirstBotDue(navigation.firstBotDue !== false);
      setInitialBotsLoaded(true);
      botsRefreshApplied.current = request;
      const route = liveRoute();
      if (!route) return;
      if (
        includeArchived &&
        list.length === 0 &&
        archived?.length === 0 &&
        groupList.length === 0 &&
        archivedGroupList?.length === 0 &&
        !navigation.spaces.some((space) => space.hasContent) &&
        navigation.firstBotDue !== false
      ) {
        // Only the very first bot everywhere needs onboarding, which the server
        // says: an empty space beside used ones, or in a new organization of
        // someone who has chatted before, stays in the app so it can be
        // switched from, filled or deleted instead of trapping the user.
        navigate(`/onboarding${linkedPlanSearch(window.location.search)}`, { replace: true });
        return;
      }
      // The chat a switch is opening is in the other space's roster, and moving the route cancels it.
      if (switchingSpace.current?.()) return;
      if (!routeChatListed(route, list, groupList)) {
        redirectKeepingOverlay(firstThreadRoute(list, groupList));
      }
    },
    [navigate, liveRoute],
  );

  /**
   * Leaves the route alone while `live` says a switch to another space is on its way. The switch
   * calls the returned function when it is over; one that stayed in this space has its route
   * checked then, since nothing repaired it meanwhile.
   */
  const beginSpaceSwitch = useCallback(
    (live: () => boolean) => {
      switchingSpace.current = live;
      return (leftSpace: boolean) => {
        // A newer switch has taken over, and checks the route when it ends.
        if (switchingSpace.current !== live) return;
        switchingSpace.current = null;
        if (!leftSpace) void refreshBots().catch(() => undefined);
      };
    },
    [refreshBots],
  );

  const flushBotOrder = useCallback(
    () =>
      saveOrderQueue(
        pendingBotOrderRef,
        savingBotOrderRef,
        (botIds) => rpc.bots.reorder({ botIds }),
        { rollback: () => refreshBots(false, true).catch(() => undefined) },
      ),
    [refreshBots],
  );
  const reorderRosterBot = useCallback(
    (sourceId: string, targetId: string, groupBotIds: string[]) => {
      if (!groupBotIds.includes(sourceId) || !groupBotIds.includes(targetId)) return;
      const current = botsRef.current;
      const reordered = reorderBotTo(current, sourceId, targetId);
      if (reordered === current) return;
      const next = [...reordered];
      botOrderEpochRef.current += 1;
      botsRef.current = next;
      setBots(next);
      pendingBotOrderRef.current = next.map((bot) => bot.id);
      void flushBotOrder();
    },
    [flushBotOrder],
  );

  const flushSectionOrder = useCallback(
    () =>
      saveOrderQueue(
        pendingSectionOrderRef,
        savingSectionOrderRef,
        async (sectionIds) => {
          await rpc.botSections.reorder({ sectionIds });
          const byId = new Map(
            confirmedSectionsRef.current.map((section) => [section.id, section]),
          );
          confirmedSectionsRef.current = sectionIds.flatMap((id) => byId.get(id) ?? []);
        },
        {
          // At once, so a read that fails cannot leave the refused order on screen.
          rollback: () => {
            botSectionsRef.current = confirmedSectionsRef.current;
            setBotSections(confirmedSectionsRef.current);
          },
          // After the flag is clear, so this read, or any refresh that supersedes it, applies
          // the sections itself unless the user has moved again (the epoch check).
          onDrained: async (refused) => {
            if (!refused && !sectionsSkippedRef.current) return;
            await bestEffort("re-read the roster after a section order save", refreshBots());
          },
        },
      ),
    [refreshBots],
  );
  /** Puts a section where the target section is, like a bot dropped on a sibling row. */
  const reorderRosterSection = useCallback(
    (sourceId: string, targetId: string) => {
      const current = botSectionsRef.current;
      const reordered = reorderBotTo(current, sourceId, targetId);
      if (reordered === current) return;
      const next = [...reordered];
      // Shown with nothing queued is what the server has: the order a refused save returns to.
      if (!savingSectionOrderRef.current && pendingSectionOrderRef.current === null) {
        confirmedSectionsRef.current = current;
      }
      sectionOrderEpochRef.current += 1;
      botSectionsRef.current = next;
      setBotSections(next);
      pendingSectionOrderRef.current = next.map((section) => section.id);
      void flushSectionOrder();
    },
    [flushSectionOrder],
  );

  /** Shows a bot created here at once: a roster requested before creation may omit it. */
  function addCreatedBot(bot: Bot) {
    botsRefreshEpoch.current += 1;
    setBots((current) =>
      current.some((item) => item.id === bot.id) ? current : [bot, ...current],
    );
  }

  return {
    groups,
    setGroups,
    groupsRef,
    bots,
    setBots,
    botsRef,
    botSections,
    spaces,
    setSpaces,
    firstBotDue,
    setFirstBotDue,
    archivedBots,
    setArchivedBots,
    archivedGroups,
    setArchivedGroups,
    setBotSections,
    initialBotsLoaded,
    setInitialBotsLoaded,
    initialLoadFailed,
    setInitialLoadFailed,
    bootstrapMe,
    setBootstrapMe,
    accountLoadFailed,
    callsEnabledRef,
    botsRefreshApplied,
    switchingSpace,
    liveRoute,
    beginSpaceSwitch,
    refreshBots,
    reorderRosterBot,
    reorderRosterSection,
    addCreatedBot,
  };
}

export type SpaceRoster = ReturnType<typeof useSpaceRoster>;

/**
 * Loads the space's bootstrap, keeps the roster current, and saves what the shell showed so a
 * revisit paints at once. Returns what the server's roster signals drive.
 */
export function useSpaceBootstrap({
  roster,
  thread,
  commitComputer,
  userId,
  shellSpaceId,
  seed,
  startChat,
  botId,
  groupId,
  chat,
  navigate,
  redirectKeepingOverlay,
  openSpaceChat,
}: {
  roster: SpaceRoster;
  thread: ThreadState;
  commitComputer: (next: ComputerStatus | null) => void;
  userId: string | undefined;
  shellSpaceId: string | null;
  seed: AppBootstrap | undefined;
  startChat: ChatTarget | undefined;
  botId: string | undefined;
  groupId: string | undefined;
  chat: ChatTarget | undefined;
  navigate: Navigation["navigate"];
  redirectKeepingOverlay: Navigation["redirectKeepingOverlay"];
  /** Opens a linked chat that lives in another of the user's Spaces. */
  openSpaceChat: RefObject<(spaceId: string, path: string) => void>;
}) {
  const {
    bots,
    setBots,
    groups,
    setGroups,
    botSections,
    setBotSections,
    archivedBots,
    setArchivedBots,
    archivedGroups,
    setArchivedGroups,
    spaces,
    setSpaces,
    setFirstBotDue,
    setInitialBotsLoaded,
    setInitialLoadFailed,
    bootstrapMe,
    setBootstrapMe,
    accountLoadFailed,
    callsEnabledRef,
    botsRefreshApplied,
    switchingSpace,
    liveRoute,
    refreshBots,
  } = roster;
  const { snapshotRef, commitSnapshot, setRoutines, setRoutinesBotId, bootstrappedThread } = thread;
  // Until the route names the chat reopened from cache, that chat stands in for it.
  const routeChat = botId || groupId ? undefined : startChat;
  const refreshRosterRef = useRef<() => void>(() => {});
  const [rosterSignals] = useState(() => createRosterSignals(() => refreshRosterRef.current()));

  function saveSeed(bootstrap: AppBootstrap, chat?: ChatTarget) {
    // With no space chosen the server picks one, so a shell reopened that way looks there too.
    for (const spaceId of shellSpaceId ? [bootstrap.me.spaceId] : [bootstrap.me.spaceId, null]) {
      queryClient.setQueryData(spaceSeedKey(userId ?? null, spaceId), bootstrap);
      if (chat) queryClient.setQueryData(lastChatKey(userId ?? null, spaceId), chat);
    }
  }
  const seedStateRef = useRef<
    | (Omit<AppBootstrap, "thread" | "routines" | "me" | "firstBotDue"> & {
        me?: Me | null;
        chat: ChatTarget | undefined;
      })
    | null
  >(null);
  seedStateRef.current = {
    chat,
    me: bootstrapMe,
    bots,
    groups,
    botSections,
    archivedBots,
    archivedGroups,
    spaces,
  };
  useLayoutEffect(() => {
    if (routeChat) {
      redirectKeepingOverlay(
        routeChat.groupId ? `/app/g/${routeChat.groupId}` : `/app/${routeChat.botId}`,
      );
    }
    // Leaving for another page or space keeps the sidebar and open chat to reopen with.
    return () => {
      const state = seedStateRef.current;
      if (!state?.me) return;
      const { me, chat, ...lists } = state;
      const previous = queryClient.getQueryData(spaceSeedKey(userId ?? null, me.spaceId));
      if (!previous) return;
      saveSeed(seedOnLeave(previous, { ...lists, me }, chat, snapshotRef.current), chat);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const appliedAtStart = botsRefreshApplied.current;
    void takeInitialBootstrap(botId ?? startChat?.botId, groupId)
      .then((bootstrap) => {
        // Kept for the space it belongs to, so switching back to it can paint at once.
        saveSeed(bootstrap);
        if (cancelled) return;
        const groupList = bootstrap.groups;
        setBootstrapMe(bootstrap.me);
        // Skip list/route writes only if a later refreshBots() successfully
        // committed (failed refreshes bump epoch but not botsRefreshApplied).
        const applyBotLists = appliedAtStart === botsRefreshApplied.current;
        if (applyBotLists) {
          setBots(bootstrap.bots);
          setBotSections(bootstrap.botSections);
          setArchivedBots(bootstrap.archivedBots);
          setArchivedGroups(bootstrap.archivedGroups);
          setGroups(groupList);
          setSpaces(bootstrap.spaces);
          setFirstBotDue(bootstrap.firstBotDue !== false);
          setInitialBotsLoaded(true);
        }
        // A seeded shell already loads its chat live; this older copy must not replace it.
        if (!seed && !groupId && bootstrap.thread) {
          bootstrappedThread.current = bootstrap.thread;
          commitSnapshot(bootstrap.thread);
          commitComputer(bootstrap.thread.computer ?? null);
          setRoutines(bootstrap.routines);
          setRoutinesBotId(bootstrap.thread.botId ?? null);
          markOnce("rk:renderer:bots-response");
          markOnce("rk:renderer:thread-response");
        }
        // The user may have opened another chat while this loaded, so the route is read now.
        const route = liveRoute();
        // A switch begun meanwhile is taking the user elsewhere, and moving the route cancels it.
        if (!route || switchingSpace.current?.()) return;
        // Checked before the roster gate: a refresh that landed first may already have moved away.
        // The server placed the chat this load asked about, so the route must still name it.
        const linked =
          route.botId !== botId || route.groupId !== groupId
            ? undefined
            : groupId
              ? linkedGroupRoute(bootstrap, groupId, window.location.search)
              : linkedBotRoute(bootstrap, botId, window.location.search);
        if (linked) {
          openSpaceChat.current(linked.spaceId, linked.path);
          return;
        }
        if (!applyBotLists) return;
        // The shell moves only if the chat its route names is gone.
        if (routeChatListed(route, bootstrap.bots, groupList)) return;
        if (
          bootstrap.bots.length === 0 &&
          bootstrap.archivedBots.length === 0 &&
          groupList.length === 0 &&
          bootstrap.archivedGroups.length === 0 &&
          !bootstrap.spaces.some((space) => space.hasContent) &&
          bootstrap.firstBotDue !== false
        ) {
          navigate(`/onboarding${linkedPlanSearch(window.location.search)}`, { replace: true });
          return;
        }
        if (route.groupId) {
          redirectKeepingOverlay(firstThreadRoute(bootstrap.bots, groupList));
          return;
        }
        const selectedBotId = bootstrap.thread?.botId ?? bootstrap.bots[0]?.id;
        if (selectedBotId) redirectKeepingOverlay(`/app/${selectedBotId}`);
      })
      .catch(() => {
        if (cancelled) return;
        if (!seed) accountLoadFailed();
        return refreshBots(true).catch(() => {
          if (!cancelled) setInitialLoadFailed(true);
        });
      })
      // Only the load whose answer was applied lets held re-reads go: one answering for an effect
      // already torn down would let them repair the route before the kept load places its chat.
      .finally(() => {
        if (!cancelled) rosterSignals.firstLoadSettled();
      });
    let refreshTimer: number | undefined;
    refreshRosterRef.current = () => {
      if (document.visibilityState !== "visible" && !callsEnabledRef.current) return;
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => void refreshBots().catch(() => undefined), 50);
    };
    return () => {
      cancelled = true;
      refreshRosterRef.current = () => {};
      window.clearTimeout(refreshTimer);
    };
  }, []);
  // Held back like the server's signals, so neither re-reads before the first load has answered.
  useEventListener(window, "focus", rosterSignals.changed);
  useEventListener(document, "visibilitychange", rosterSignals.changed);
  return rosterSignals;
}

/**
 * Dragging in the roster: a bot is reordered, moved to a section or added to a group; a
 * section header is dropped on another section to put it there.
 */
export function useRosterDrop({
  rpc,
  bots,
  reorderRosterBot,
  reorderRosterSection,
  refreshBots,
  refreshGroupThread,
  activeGroupId,
  setSendError,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  bots: Bot[];
  reorderRosterBot: SpaceRoster["reorderRosterBot"];
  reorderRosterSection: SpaceRoster["reorderRosterSection"];
  refreshBots: () => Promise<void>;
  refreshGroupThread: (groupId: string) => Promise<ThreadSnapshot>;
  activeGroupId: RefObject<string | undefined>;
  setSendError: (error: string | null) => void;
}) {
  const { t } = useLingui();
  const [draggedBotId, setDraggedBotId] = useState<string | null>(null);
  const [rosterDropKey, setRosterDropKey] = useState<string | null>(null);
  const [draggedSectionId, setDraggedSectionId] = useState<string | null>(null);
  // Drags only act on bots of the active space; other spaces are read-only here.
  const draggedBot = draggedBotId ? bots.find((bot) => bot.id === draggedBotId) : undefined;
  const rosterDropAction = useCallback(
    (target: RosterDropTarget, sameList: boolean) =>
      draggedBot ? resolveRosterDrop({ dragged: draggedBot, target, sameList }) : null,
    [draggedBot],
  );
  const applyRosterDrop = useCallback(
    (target: RosterDropTarget, sameList: boolean, groupBotIds: string[]) => {
      const action = rosterDropAction(target, sameList);
      setDraggedBotId(null);
      setRosterDropKey(null);
      if (!action || !draggedBot) return;
      setSendError(null);
      if (action.action === "reorder") {
        reorderRosterBot(draggedBot.id, action.targetBotId, groupBotIds);
        return;
      }
      const request =
        action.action === "move"
          ? rpc.bots.update({ botId: draggedBot.id, sectionId: action.sectionId })
          : rpc.groups.update({
              groupId: action.groupId,
              botIds: action.botIds,
              expectedBotIds: action.botIds.filter((id) => id !== draggedBot.id),
            });
      void request
        .then(async () => {
          await refreshBots();
          if (action.action === "join" && activeGroupId.current === action.groupId) {
            await refreshGroupThread(action.groupId);
          }
        })
        .catch((error) => {
          setSendError(errorText(error, t`Could not save`));
          void refreshBots().catch(() => undefined);
        });
    },
    [draggedBot, refreshBots, reorderRosterBot, rosterDropAction, t],
  );
  const applySectionDrop = useCallback(
    (targetSectionId: string) => {
      const sourceId = draggedSectionId;
      setDraggedSectionId(null);
      setRosterDropKey(null);
      if (sourceId && sourceId !== targetSectionId) reorderRosterSection(sourceId, targetSectionId);
    },
    [draggedSectionId, reorderRosterSection],
  );
  return {
    draggedBotId,
    setDraggedBotId,
    draggedSectionId,
    setDraggedSectionId,
    applySectionDrop,
    rosterDropKey,
    setRosterDropKey,
    rosterDropAction,
    applyRosterDrop,
  };
}
