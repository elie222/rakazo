import { useLingui } from "@lingui/react/macro";
import type {
  AppBootstrap,
  Bot,
  BotSection,
  ComputerStatus,
  Group,
  Me,
  ReorderBotsInput,
  Space,
  SpaceBot,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { WORKSPACE_APPS } from "@rakazo/contracts";
import { inSpaceOrder, reorderBotTo } from "@rakazo/core";
import type { RosterDropTarget } from "@rakazo/core/bot-sections";
import { resolveRosterDrop } from "@rakazo/core/bot-sections";
import { bestEffort } from "@rakazo/logging/best-effort";
import { replaceEqualDeep } from "@tanstack/react-query";
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { matchPath, useLocation } from "react-router-dom";
import { linkedPlanSearch } from "../../../lib/billing/plan-selection";
import {
  applyAccountCapabilities,
  peekBootstrapSeed,
  peekLoadedBootstrap,
  takeInitialBootstrap,
} from "../../../lib/bootstrap";
import {
  initialBootstrapTarget,
  linkedBotRoute,
  linkedGroupRoute,
} from "../../../lib/bootstrap-target";
import { localCache } from "../../../lib/cache/local-cache";
import { applyOptimisticUnread } from "../../../lib/chat/optimistic-unread";
import { markOnce } from "../../../lib/platform/performance";
import type { ChatTarget } from "../../../lib/query/query";
import {
  lastChatKey,
  lastChatOf,
  queryClient,
  seedOnLeave,
  spaceQueries,
  spaceSeedKey,
} from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { rpcForSpace } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import { useEventListener } from "../../../lib/use-event-listener";
import { readLabSnapshot } from "../../../lib/use-lab";
import type { ThreadState } from "../chat/use-thread-state";
import type { useShellNavigation } from "../use-shell-navigation";
import { firstThreadRoute } from "../use-shell-navigation";
import { createRosterSignals } from "./roster-signals";
import { useSpaceOrder } from "./use-space-order";

type Navigation = ReturnType<typeof useShellNavigation>;
type ChatRoute = NonNullable<ReturnType<typeof initialBootstrapTarget>>;

function routeChatListed(route: ChatRoute, bots: readonly Bot[], groups: readonly Group[]) {
  return route.groupId
    ? groups.some((group) => group.id === route.groupId)
    : bots.some((bot) => bot.id === route.botId);
}

function workspaceAppAt(pathname: string) {
  return WORKSPACE_APPS.find((app) => matchPath({ path: app.webPath, end: false }, pathname));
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
type BotOrderMove = {
  sourceId: string;
  targetId: string;
  side: "before" | "after";
};

function botOrderIds(bots: readonly Pick<SpaceBot, "id" | "pinned">[]): string[] {
  return [...bots.filter((bot) => bot.pinned), ...bots.filter((bot) => !bot.pinned)].map(
    (bot) => bot.id,
  );
}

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
  const pendingBotOrderRef = useRef<(ReorderBotsInput & { moves: BotOrderMove[] }) | null>(null);
  const savingBotOrderRef = useRef(false);
  // Set until a re-read lands, so a newer one that superseded a repair still replaces the order.
  const replaceBotOrderRef = useRef(false);
  const [botSections, setBotSections] = useState<BotSection[]>(seed?.botSections ?? []);
  const botSectionsRef = useRef(botSections);
  botSectionsRef.current = botSections;
  const [spaces, setSpaces] = useState<Space[]>(seed?.spaces ?? []);
  const spacesRef = useRef(spaces);
  spacesRef.current = spaces;
  const otherSpaceOrderEpochRef = useRef(new Map<string, number>());
  const pendingOtherSpaceOrderRef = useRef(new Map<string, ReorderBotsInput>());
  const savingOtherSpacesRef = useRef(new Set<string>());
  const mergeOtherSpaceOrder = useCallback(
    (previous: Space[], incoming: Space[], capturedEpochs: ReadonlyMap<string, number>) =>
      incoming.map((space) => {
        const movedSinceCapture =
          otherSpaceOrderEpochRef.current.get(space.id) !== capturedEpochs.get(space.id);
        if (
          !movedSinceCapture &&
          !savingOtherSpacesRef.current.has(space.id) &&
          !pendingOtherSpaceOrderRef.current.has(space.id)
        ) {
          return space;
        }
        const local = previous.find((item) => item.id === space.id);
        return local ? { ...space, bots: local.bots } : space;
      }),
    [],
  );
  // Until the server says otherwise, an account with nothing in sight is treated as new.
  const [firstBotDue, setFirstBotDue] = useState(true);
  const [archivedBots, setArchivedBots] = useState<Bot[]>(seed?.archivedBots ?? []);
  const [archivedGroups, setArchivedGroups] = useState<Group[]>(seed?.archivedGroups ?? []);
  const [rosterRefreshed, setRosterRefreshed] = useState(false);
  const [cacheHydrated, setCacheHydrated] = useState(false);
  // A failed first load falls back to the shell, whose re-reads and footer can still recover.
  const [initialLoadFailed, setInitialLoadFailed] = useState(false);
  const [bootstrapMe, setBootstrapMe] = useState<Me | null | undefined>(seed?.me);
  const openSpaceId = useRef(bootstrapMe?.spaceId);
  openSpaceId.current = bootstrapMe?.spaceId;
  // Set when the first load failed without a seed: roster re-reads then fetch the account too,
  // or what it decides (Labs, Billing, ...) would stay hidden until a reload.
  const meMissingRef = useRef(false);
  const pendingRouteDecisionRef = useRef<(() => void) | null>(null);
  const accountLoadFailed = useCallback(() => {
    meMissingRef.current = true;
    setBootstrapMe(null);
  }, []);
  // A missing account recovers from whichever arrives first: the re-read or a settings save.
  const recoverAccount = useCallback((me: Me) => {
    if (!meMissingRef.current) return false;
    meMissingRef.current = false;
    applyAccountCapabilities(me);
    const decide = pendingRouteDecisionRef.current;
    pendingRouteDecisionRef.current = null;
    decide?.();
    return true;
  }, []);
  // An account arriving another way (a settings save) is newer than a pending re-read, and a
  // shell that is gone must not apply its account over the next one's.
  useEffect(() => {
    if (bootstrapMe) recoverAccount(bootstrapMe);
  }, [bootstrapMe, recoverAccount]);
  useEffect(
    () => () => {
      meMissingRef.current = false;
      pendingRouteDecisionRef.current = null;
    },
    [],
  );
  const callsEnabledRef = useRef(false);
  useEffect(() => {
    callsEnabledRef.current = bootstrapMe?.phoneCallsEnabled === true;
  }, [bootstrapMe?.phoneCallsEnabled]);
  const botsRefreshEpoch = useRef(0);
  const botsRefreshApplied = useRef(0);
  const retryTray = useRef<(() => void) | null>(null);
  const archivedBotsRefreshEpoch = useRef(0);
  const renderedPath = useRef("");
  renderedPath.current = useLocation().pathname;
  /** Whether the switch to another space that has begun is still on its way; null between switches. */
  const switchingSpace = useRef<(() => boolean) | null>(null);

  /** The chat the URL names now, not at the shell's last render; null on another page's URL. */
  const liveRoute = useCallback((): ChatRoute | null => {
    const { pathname } = window.location;
    // Bootstrap can enable a workspace route before the router replaces the chat shell.
    const app = workspaceAppAt(pathname);
    if (app && (app.id === "collections" || readLabSnapshot(app.id))) return null;
    const route = initialBootstrapTarget(pathname, false);
    if (!route || route.botId || route.groupId) return route;
    // Only the router knows which chatless paths under /app are the shell's: those it rendered.
    return pathname === renderedPath.current ? route : null;
  }, []);

  const refreshBots = useCallback(
    async (includeArchived = false, replaceBotOrder = false) => {
      markOnce("rk:renderer:bots-request-start");
      if (replaceBotOrder) replaceBotOrderRef.current = true;
      const request = ++botsRefreshEpoch.current;
      const botOrderEpoch = botOrderEpochRef.current;
      const otherSpaceEpochs = new Map(otherSpaceOrderEpochRef.current);
      const preserveBotOrder = savingBotOrderRef.current || pendingBotOrderRef.current !== null;
      const archivedRequest = includeArchived ? ++archivedBotsRefreshEpoch.current : null;
      if (meMissingRef.current) {
        // Apart from the roster, so a failing account read cannot hold it back. The RPC client
        // reports a transport failure and the API a server one; the flag stays set, so the next
        // re-read tries again.
        void rpc.me().then(
          (me) => {
            if (recoverAccount(me)) setBootstrapMe((previous) => previous ?? me);
          },
          () => {},
        );
      }
      // An implicit landing Space can change during a pause. Keep this chat's roster.
      const options = { context: { spaceId: openSpaceId.current } };
      const [navigation, archived, archivedGroupList] = await Promise.all([
        rpc.spaces.list({ avatarFiles: true, inbox: true }, options),
        includeArchived ? rpc.bots.listArchived(undefined, options) : Promise.resolve(null),
        includeArchived ? rpc.groups.listArchived(undefined, options) : Promise.resolve(null),
      ]);
      const { bots: rawList, botSections: sections, groups: rawGroupList } = navigation.current;
      const list = applyOptimisticUnread("bot", rawList);
      const groupList = applyOptimisticUnread("group", rawGroupList);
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
      const replaceOrder = replaceBotOrderRef.current;
      replaceBotOrderRef.current = false;
      if (
        botOrderEpoch === botOrderEpochRef.current &&
        (replaceOrder || (!preserveBotOrder && !savingBotOrderRef.current))
      ) {
        setBots((previous) => replaceEqualDeep(previous, list));
      } else {
        // An optimistic reorder keeps the local order, but a member's own mute still arrives
        // here and must not wait for the reorder to settle.
        setBots((previous) =>
          replaceEqualDeep(
            previous,
            previous.map((bot) => {
              const fresh = list.find((candidate) => candidate.id === bot.id);
              return fresh
                ? { ...bot, muted: fresh.muted, notifyOnFinish: fresh.notifyOnFinish }
                : bot;
            }),
          ),
        );
      }
      setBotSections((previous) => replaceEqualDeep(previous, sections));
      setGroups((previous) => replaceEqualDeep(previous, groupList));
      setSpaces((previous) =>
        replaceEqualDeep(
          previous,
          replaceOrder
            ? navigation.spaces
            : mergeOtherSpaceOrder(previous, navigation.spaces, otherSpaceEpochs),
        ),
      );
      setFirstBotDue(navigation.firstBotDue !== false);
      setRosterRefreshed(true);
      botsRefreshApplied.current = request;
      retryTray.current?.();
      pendingRouteDecisionRef.current = null;
      const decideRoute = (route: ChatRoute) => {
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
      };
      const pathname = window.location.pathname;
      if (meMissingRef.current && workspaceAppAt(pathname)) {
        // The account read may enable this workspace app, so wait for it before moving off.
        pendingRouteDecisionRef.current = () => {
          if (window.location.pathname !== pathname) return;
          const route = liveRoute();
          if (route) decideRoute(route);
        };
        return;
      }
      const route = liveRoute();
      if (!route) return;
      decideRoute(route);
    },
    [navigate, liveRoute, recoverAccount],
  );

  const {
    spaces: orderedSpaces,
    moveSpace,
    ordersDuringBootstrap,
  } = useSpaceOrder({
    rpc,
    spaces,
    setSpaces,
    refreshBots,
  });

  /** Every space as the sidebar shows it now: the open one's lists are newer than its `spaces` row. */
  const shownSpaces = useCallback(
    () =>
      spacesRef.current.map((space) =>
        space.id === openSpaceId.current
          ? {
              ...space,
              bots: botsRef.current,
              groups: groupsRef.current,
              botSections: botSectionsRef.current,
            }
          : space,
      ),
    [],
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

  const flushBotOrder = useCallback(async () => {
    if (savingBotOrderRef.current) return;
    savingBotOrderRef.current = true;
    let repairOrder = false;
    let acceptedBots: readonly Bot[] | undefined;
    try {
      while (pendingBotOrderRef.current) {
        const { moves, ...order } = pendingBotOrderRef.current;
        pendingBotOrderRef.current = null;
        try {
          if (repairOrder) {
            // Later gestures were made over an optimistic order. Replay those gestures
            // over the server's roster without applying the rejected order again.
            const current = acceptedBots ?? (await rpc.spaces.list({})).current.bots;
            const next = moves.reduce<readonly Bot[]>((bots, { sourceId, targetId, side }) => {
              const dragged = bots.find((bot) => bot.id === sourceId);
              const target = bots.find((bot) => bot.id === targetId);
              if (!dragged || !target) return bots;
              const action = resolveRosterDrop({
                dragged,
                target: { kind: "bot", chat: target },
                sameList: true,
              });
              return action?.action === "reorder"
                ? reorderBotTo(bots, sourceId, targetId, side)
                : bots;
            }, current);
            if (next !== current)
              await rpc.bots.reorder({
                botIds: botOrderIds(next),
                expectedBotIds: botOrderIds(current),
              });
            acceptedBots = next;
          } else {
            await rpc.bots.reorder(order);
          }
        } catch {
          repairOrder = true;
          acceptedBots = undefined;
        }
      }
      if (repairOrder) await refreshBots(false, true).catch(() => undefined);
    } finally {
      savingBotOrderRef.current = false;
      // A reorder may have arrived while saving=true and returned early.
      if (pendingBotOrderRef.current) {
        void flushBotOrder();
      }
    }
  }, [refreshBots]);
  const flushOtherSpaceBotOrder = useCallback(
    async (spaceId: string) => {
      if (savingOtherSpacesRef.current.has(spaceId)) return;
      savingOtherSpacesRef.current.add(spaceId);
      let repairOrder = false;
      try {
        while (pendingOtherSpaceOrderRef.current.has(spaceId)) {
          const order = pendingOtherSpaceOrderRef.current.get(spaceId);
          pendingOtherSpaceOrderRef.current.delete(spaceId);
          if (!order) break;
          try {
            await rpcForSpace(spaceId).bots.reorder(order);
          } catch {
            repairOrder = true;
          }
        }
        if (repairOrder) {
          await bestEffort("refresh bots after reorder error", refreshBots(false, true));
        }
      } finally {
        savingOtherSpacesRef.current.delete(spaceId);
        if (pendingOtherSpaceOrderRef.current.has(spaceId)) {
          void flushOtherSpaceBotOrder(spaceId);
        }
      }
    },
    [refreshBots],
  );
  const reorderRosterBot = useCallback(
    (sourceId: string, targetId: string, groupBotIds: string[], spaceId?: string) => {
      if (!groupBotIds.includes(sourceId) || !groupBotIds.includes(targetId)) return;
      if (spaceId && spaceId !== openSpaceId.current) {
        const space = spacesRef.current.find((item) => item.id === spaceId);
        if (!space) return;
        const reordered = reorderBotTo(space.bots, sourceId, targetId);
        if (reordered === space.bots) return;
        const nextBots = [...reordered];
        otherSpaceOrderEpochRef.current.set(
          spaceId,
          (otherSpaceOrderEpochRef.current.get(spaceId) ?? 0) + 1,
        );
        const nextSpaces = spacesRef.current.map((item) =>
          item.id === spaceId ? { ...item, bots: nextBots } : item,
        );
        spacesRef.current = nextSpaces;
        setSpaces(nextSpaces);
        const pending = pendingOtherSpaceOrderRef.current.get(spaceId);
        pendingOtherSpaceOrderRef.current.set(spaceId, {
          botIds: botOrderIds(nextBots),
          expectedBotIds: pending?.expectedBotIds ?? botOrderIds(space.bots),
        });
        void flushOtherSpaceBotOrder(spaceId);
        return;
      }
      const current = botsRef.current;
      const reordered = reorderBotTo(current, sourceId, targetId);
      if (reordered === current) return;
      const next = [...reordered];
      botOrderEpochRef.current += 1;
      botsRef.current = next;
      setBots(next);
      const pending = pendingBotOrderRef.current;
      const side =
        reordered.findIndex((bot) => bot.id === sourceId) <
        reordered.findIndex((bot) => bot.id === targetId)
          ? "before"
          : "after";
      pendingBotOrderRef.current = {
        botIds: botOrderIds(next),
        expectedBotIds: pending?.expectedBotIds ?? botOrderIds(current),
        moves: [...(pending?.moves ?? []), { sourceId, targetId, side }],
      };
      void flushBotOrder();
    },
    [flushBotOrder, flushOtherSpaceBotOrder],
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
    spaces: orderedSpaces,
    setSpaces,
    firstBotDue,
    setFirstBotDue,
    archivedBots,
    setArchivedBots,
    archivedGroups,
    setArchivedGroups,
    setBotSections,
    initialBotsLoaded: Boolean(seed) || rosterRefreshed || cacheHydrated,
    rosterRefreshed,
    setCacheHydrated,
    retryTray,
    setRosterRefreshed,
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
    shownSpaces,
    refreshBots,
    reorderRosterBot,
    moveSpace,
    ordersDuringBootstrap,
    addCreatedBot,
    botOrderEpochRef,
    savingBotOrderRef,
    pendingBotOrderRef,
    otherSpaceOrderEpochRef,
    mergeOtherSpaceOrder,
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
    setRosterRefreshed,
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
  const refreshRosterRef = useRef<(own?: boolean) => void>(() => {});
  const [rosterSignals] = useState(() =>
    createRosterSignals((own) => refreshRosterRef.current(own)),
  );

  function saveSeed(bootstrap: AppBootstrap, chat?: ChatTarget) {
    // With no space chosen the server picks one, so a shell reopened that way looks there too.
    for (const spaceId of shellSpaceId ? [bootstrap.me.spaceId] : [bootstrap.me.spaceId, null]) {
      queryClient.setQueryData(spaceSeedKey(userId ?? null, spaceId), bootstrap);
      if (chat) queryClient.setQueryData(lastChatKey(userId ?? null, spaceId), chat);
    }
    void localCache.persistBootstrap(userId ?? null, bootstrap.me.spaceId, bootstrap);
  }
  // Compared by ID, so new messages in the roster do not re-read the saved chats.
  const listedChats = roster.rosterRefreshed
    ? JSON.stringify(
        spaces.map((space) => [space.id, ...[...space.bots, ...space.groups].map(({ id }) => id)]),
      )
    : null;
  useEffect(() => {
    if (listedChats === null) return;
    void localCache.forgetUnlistedThreads(queryClient, userId ?? null, spaces);
  }, [listedChats, userId]);
  const hydratedSpaceRef = useRef<string | null>(null);
  const hydrationDepsRef = useRef({
    botId,
    groupId,
    rosterRefreshed: roster.rosterRefreshed,
    seed,
    commitSnapshot,
    setCacheHydrated: roster.setCacheHydrated,
  });
  hydrationDepsRef.current = {
    botId,
    groupId,
    rosterRefreshed: roster.rosterRefreshed,
    seed,
    commitSnapshot,
    setCacheHydrated: roster.setCacheHydrated,
  };
  useEffect(() => {
    const targetSpaceId = shellSpaceId ?? bootstrapMe?.spaceId ?? null;
    const hydrationKey = `${userId ?? ""}:${targetSpaceId ?? "__default__"}`;
    if (!userId || hydratedSpaceRef.current === hydrationKey) {
      return;
    }
    let cancelled = false;
    void localCache.hydrateSpace(queryClient, userId, targetSpaceId).then((hydratedSpaceId) => {
      if (cancelled) return;
      hydratedSpaceRef.current = hydrationKey;
      const latest = hydrationDepsRef.current;
      if (!hydratedSpaceId || latest.rosterRefreshed || latest.seed) return;
      const cached = queryClient.getQueryData(spaceSeedKey(userId, hydratedSpaceId));
      if (cached) {
        setBots((current) =>
          current.length ? current : applyOptimisticUnread("bot", cached.bots),
        );
        setGroups((current) =>
          current.length ? current : applyOptimisticUnread("group", cached.groups),
        );
        setBotSections((current) => (current.length ? current : cached.botSections));
        setSpaces((current) => (current.length ? current : cached.spaces));
        setBootstrapMe((current) => current ?? cached.me);
        latest.setCacheHydrated(true);
      }
      if (!snapshotRef.current && (latest.botId || latest.groupId)) {
        const target = latest.groupId ? { groupId: latest.groupId } : { botId: latest.botId! };
        const cachedThread = queryClient.getQueryData(
          spaceQueries(userId, hydratedSpaceId).threads.get.queryKey({ input: target }),
        );
        if (cachedThread) latest.commitSnapshot(cachedThread);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    userId,
    shellSpaceId,
    bootstrapMe?.spaceId,
    setBots,
    setGroups,
    setBotSections,
    setSpaces,
    setBootstrapMe,
    snapshotRef,
  ]);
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
  /** Opens on the chat a load brought with it, so its live updates start without another read. */
  function showLoadedChat({ thread: loaded, routines }: AppBootstrap) {
    if (groupId || !loaded) return;
    bootstrappedThread.current = loaded;
    commitSnapshot(loaded);
    commitComputer(loaded.computer ?? null);
    setRoutines(routines);
    setRoutinesBotId(loaded.botId ?? null);
    markOnce("rk:renderer:bots-response");
    markOnce("rk:renderer:thread-response");
  }
  const [loadedBefore] = useState(() => peekLoadedBootstrap(botId));
  useLayoutEffect(() => {
    // Before the chat's own effects run, which would otherwise read it again.
    if (loadedBefore) showLoadedChat(loadedBefore);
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
      // A pinned search page can have the latest cursor while omitting recent messages.
      saveSeed(
        seedOnLeave(
          previous,
          { ...lists, me },
          chat,
          snapshotRef.current,
          thread.pinnedAroundRef.current?.threadId,
        ),
        chat,
      );
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const appliedAtStart = botsRefreshApplied.current;
    const botOrderEpochAtStart = roster.botOrderEpochRef.current;
    const otherSpaceEpochsAtStart = new Map(roster.otherSpaceOrderEpochRef.current);
    const savedOrders: string[][] = [];
    roster.ordersDuringBootstrap.current = savedOrders;
    void takeInitialBootstrap(botId ?? startChat?.botId, groupId)
      .then((result) => {
        // A cached shell can save moves before this read returns. Replay only the affected
        // Spaces so the rest of the incoming roster stays current, including in the cached seed.
        const bootstrap = savedOrders.length
          ? { ...result, spaces: savedOrders.reduce(inSpaceOrder<Space>, result.spaces) }
          : result;
        // Kept for the space it belongs to, so switching back to it can paint at once.
        saveSeed(bootstrap);
        if (cancelled) return;
        const groupList = bootstrap.groups;
        setBootstrapMe(bootstrap.me);
        // Skip list/route writes only if a later refreshBots() successfully
        // committed (failed refreshes bump epoch but not botsRefreshApplied).
        const applyBotLists = appliedAtStart === botsRefreshApplied.current;
        if (applyBotLists) {
          // A seeded shell shows its roster before this load answers, so the user may already
          // have reordered it. This load was requested before that and would put the old order back.
          if (
            botOrderEpochAtStart === roster.botOrderEpochRef.current &&
            !roster.savingBotOrderRef.current &&
            roster.pendingBotOrderRef.current === null
          ) {
            setBots(applyOptimisticUnread("bot", bootstrap.bots));
          }
          setBotSections(bootstrap.botSections);
          setArchivedBots(bootstrap.archivedBots);
          setArchivedGroups(bootstrap.archivedGroups);
          setGroups(applyOptimisticUnread("group", groupList));
          setSpaces((previous) =>
            roster.mergeOtherSpaceOrder(previous, bootstrap.spaces, otherSpaceEpochsAtStart),
          );
          setFirstBotDue(bootstrap.firstBotDue !== false);
          setRosterRefreshed(true);
        }
        // A seeded shell already loads its chat live; this older copy must not replace it.
        if (!seed) showLoadedChat(bootstrap);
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
        redirectKeepingOverlay(firstThreadRoute(bootstrap.bots, groupList));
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
        if (cancelled) return;
        roster.ordersDuringBootstrap.current = null;
        rosterSignals.firstLoadSettled();
      });
    let refreshTimer: number | undefined;
    refreshRosterRef.current = (own = false) => {
      // A hidden tab still shows notifications, and only the member's own changes (a mute or a
      // snooze) decide whether it may; shared roster changes wait for the tab to return.
      if (document.visibilityState !== "visible" && !callsEnabledRef.current && !own) return;
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => void refreshBots().catch(() => undefined), 50);
    };
    return () => {
      cancelled = true;
      roster.ordersDuringBootstrap.current = null;
      refreshRosterRef.current = () => {};
      window.clearTimeout(refreshTimer);
    };
  }, []);
  // Held back like the server's signals, so neither re-reads before the first load has answered.
  // Coalesce rapid focus/visibility flips within 5s so tab switching does not spam spaces.list.
  const lastFocusRefreshRef = useRef(0);
  const refreshOnFocus = useCallback(() => {
    if (document.visibilityState !== "visible") return;
    const now = Date.now();
    if (now - lastFocusRefreshRef.current < 5_000) return;
    lastFocusRefreshRef.current = now;
    rosterSignals.changed();
  }, [rosterSignals]);
  useEventListener(window, "focus", refreshOnFocus);
  useEventListener(document, "visibilitychange", refreshOnFocus);
  return rosterSignals;
}

/** Dragging a bot in the roster: reorder it, move it to a section, or add it to a group. */
export function useRosterDrop({
  rpc,
  bots,
  spaces = [],
  openSpaceId,
  reorderRosterBot,
  refreshBots,
  refreshGroupThread,
  activeGroupId,
  setSendError,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  bots: Bot[];
  spaces?: Space[];
  openSpaceId?: string;
  reorderRosterBot: SpaceRoster["reorderRosterBot"];
  refreshBots: () => Promise<void>;
  refreshGroupThread: (groupId: string) => Promise<ThreadSnapshot>;
  activeGroupId: RefObject<string | undefined>;
  setSendError: (error: string | null) => void;
}) {
  const { t } = useLingui();
  const [draggedBotId, setDraggedBotId] = useState<string | null>(null);
  const [rosterDropKey, setRosterDropKey] = useState<string | null>(null);
  const draggedBot: Pick<SpaceBot, "id" | "spaceId" | "sectionId" | "pinned"> | undefined =
    draggedBotId
      ? (bots.find((bot) => bot.id === draggedBotId) ??
        spaces.flatMap((space) => space.bots).find((bot) => bot.id === draggedBotId))
      : undefined;
  const rosterDropAction = useCallback(
    (target: RosterDropTarget, sameList: boolean, targetSpaceId?: string) => {
      if (!draggedBot) return null;
      if (targetSpaceId && draggedBot.spaceId !== targetSpaceId) return null;
      return resolveRosterDrop({ dragged: draggedBot, target, sameList });
    },
    [draggedBot],
  );
  const applyRosterDrop = useCallback(
    (
      target: RosterDropTarget,
      sameList: boolean,
      groupBotIds: string[],
      targetSpaceId?: string,
    ) => {
      const action = rosterDropAction(target, sameList, targetSpaceId);
      setDraggedBotId(null);
      setRosterDropKey(null);
      if (!action || !draggedBot) return;
      setSendError(null);
      if (action.action === "reorder") {
        reorderRosterBot(draggedBot.id, action.targetBotId, groupBotIds, draggedBot.spaceId);
        return;
      }
      const client =
        !openSpaceId || draggedBot.spaceId === openSpaceId ? rpc : rpcForSpace(draggedBot.spaceId);
      const request =
        action.action === "move"
          ? client.bots.update({ botId: draggedBot.id, sectionId: action.sectionId })
          : client.groups.update({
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
    [draggedBot, openSpaceId, refreshBots, reorderRosterBot, rosterDropAction, rpc, t],
  );
  return {
    draggedBotId,
    setDraggedBotId,
    rosterDropKey,
    setRosterDropKey,
    rosterDropAction,
    applyRosterDrop,
  };
}
