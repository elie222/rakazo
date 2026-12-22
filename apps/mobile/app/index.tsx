import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { enabledWorkspaceApps } from "@rakazo/contracts";
import { accountDisplay, chatSnoozed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Href } from "expo-router";
import { Redirect, useGlobalSearchParams, useIsFocused, usePathname, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ListViewToken } from "react-native";
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BotOrganizeModal } from "../components/inbox/bot-organize-modal";
import { BotReorderList } from "../components/inbox/bot-reorder-list";
import { ActivitySection } from "../components/inbox/inbox-activity";
import { InboxErrorState } from "../components/inbox/inbox-error-state";
import { InboxFooter, inboxFooterRoom } from "../components/inbox/inbox-footer";
import { InboxHeader, inboxHeaderHeight } from "../components/inbox/inbox-header";
import {
  InboxListFooter,
  InboxNewBot,
  SWIPE_ROWS,
  useInboxRenderItem,
} from "../components/inbox/inbox-render-item";
import { CompactRowsContext, SelectedChatContext } from "../components/inbox/inbox-rows";
import { createInboxStyles, inboxListPadding } from "../components/inbox/inbox-styles";
import { INBOX_TOOLBAR_ROOM, InboxToolbar } from "../components/inbox/inbox-toolbar";
import { NativeInboxList } from "../components/inbox/native-inbox-list";
import {
  OnboardingChecklist,
  useOnboardingChecklist,
} from "../components/inbox/onboarding-checklist";
import { InboxOrganizationFilter } from "../components/inbox/organization-menu";
import { PickChatPane } from "../components/inbox/pick-chat-pane";
import { PinnedPagesSection, usePinnedPages } from "../components/inbox/pinned-pages-section";
import { useUnreadJumpPills } from "../components/inbox/unread-jump-overlay";
import { currentApiBase } from "../lib/api/api";
import type { MobileBot, MobileGroup } from "../lib/api/mobile-types";
import { useRosterSignals, useSpaceChanges } from "../lib/api/roster-signals";
import {
  currentReadySessionGeneration,
  currentSessionAccountGeneration,
  currentSessionGeneration,
  settledSessionToken,
  subscribeSessionGeneration,
} from "../lib/api/session";
import { errorText } from "../lib/api/user-error";
import { mobileTokens, resolveMobileAppearance } from "../lib/appearance/appearance";
import { signOut } from "../lib/auth/api-auth";
import { explicitSignInRoute } from "../lib/auth/auth-routing";
import { hasSignedInBefore, rememberSignedIn } from "../lib/auth/returning-user";
import { AvatarViewportScope, createAvatarViewport } from "../lib/bots/avatar-life";
import { mobileLogoAvatarActivity } from "../lib/bots/logo-avatar-activity";
import { useUiLocale } from "../lib/i18n/i18n";
import { fetchSpaceActivity } from "../lib/inbox/activity";
import { useArchivedCount } from "../lib/inbox/archived/use-archived-count";
import { chatRpc } from "../lib/inbox/chat-rpc";
import type { CreateAction } from "../lib/inbox/create-chooser";
import { creationSpace } from "../lib/inbox/create-chooser";
import { onInboxChanged, onOpenChatFromInbox } from "../lib/inbox/inbox-changes";
import { retainInboxValue } from "../lib/inbox/inbox-retention";
import type { InboxItem, InboxSpace } from "../lib/inbox/inbox-spaces";
import {
  buildInboxListData,
  canDeleteInboxSpace,
  deleteSpaceTitle,
  inboxHasNoChats,
  inboxItemKey,
  inboxNeedsCreateHint,
  inboxSignal,
  removeInboxSpace,
  retryInboxSpaceFallback,
  selectInboxSpace,
} from "../lib/inbox/inbox-spaces";
import { applyUnreadOverrides, withoutArchiving } from "../lib/inbox/inbox-swipe";
import { inboxChats, preloadChats } from "../lib/inbox/preload-chats";
import { loadSavedInbox } from "../lib/inbox/saved-chats";
import type { OrganizeTarget } from "../lib/inbox/sections/organize-target";
import { findOrganizeTarget } from "../lib/inbox/sections/organize-target";
import { useCollapsedSections } from "../lib/inbox/sections/use-collapsed-sections";
import { useBotReorder } from "../lib/inbox/use-bot-reorder";
import { useInbox, useInboxPrompts } from "../lib/inbox/use-inbox";
import { useInboxChatActions } from "../lib/inbox/use-inbox-chat-actions";
import { useInboxDay } from "../lib/inbox/use-inbox-day";
import { useInboxHeader } from "../lib/inbox/use-inbox-header";
import { useInboxView } from "../lib/inbox/use-inbox-view";
import { useSnoozeClock } from "../lib/inbox/use-snooze-clock";
import { useSpaceActivity } from "../lib/inbox/use-space-activity";
import { readableGutters } from "../lib/layout/adaptive-layout";
import { useContentBottomInset } from "../lib/layout/content-bottom-inset";
import { useTopBarInset } from "../lib/layout/floating-header";
import { useSplitView } from "../lib/layout/split-view";
import { hapticImpact, hapticSelection } from "../lib/native/haptics";
import { native, useThemedStyles } from "../lib/native/native";
import { iosAtLeast } from "../lib/native/native-controls";
import { forgetAppBadge, syncInboxAppBadge, unreadChatCount } from "../lib/notifications/app-badge";
import { registerPushToken } from "../lib/notifications/push";
import { loadActivityMode, saveActivityMode } from "../lib/preferences/activity-mode";
import {
  openInboxChat,
  organizationSwitchEpoch,
  selectSpaceAcrossOrganizations,
  subscribeOrganizationSwitch,
} from "../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../lib/thread/send/unsent-send-warning";

/** A row counts as on screen as soon as any of it shows. */
const AVATAR_VIEWABILITY = { itemVisiblePercentThreshold: 1 };
// A list narrower than this, beside an open chat, uses tighter rows.
const COMPACT_LIST_WIDTH = 360;

function openMobileSpace(spaceId: string | undefined, open: () => void) {
  return openInboxChat(spaceId, open, () => Alert.alert(t`Could not switch spaces`, t`Try again.`));
}

export default function HomeRoute() {
  const { split } = useSplitView();
  return split ? <PickChatPane /> : <HomeSession />;
}

/** The chat list beside the open chat on a wide window. */
type InboxPaneProps = {
  visible?: boolean;
  onSelectSpace?: (spaceId: string) => void;
  onShareSelect?: (bot: MobileBot | SpaceBot) => void;
};

export function InboxPane(props: InboxPaneProps) {
  return <HomeSession embedded {...props} />;
}

type HomeProps = InboxPaneProps & { embedded?: boolean };

export function HomeSession(props: HomeProps) {
  const account = useSyncExternalStore(subscribeSessionGeneration, currentSessionAccountGeneration);
  return <AccountInbox key={account} {...props} />;
}

function AccountInbox({ embedded = false, visible = true, ...props }: HomeProps) {
  const generation = useSyncExternalStore(subscribeSessionGeneration, currentSessionGeneration);
  const ready = useSyncExternalStore(subscribeSessionGeneration, currentReadySessionGeneration);
  const inboxFilter = useState<string | null>(null);
  const organizationEpoch = useSyncExternalStore(
    subscribeOrganizationSwitch,
    organizationSwitchEpoch,
  );
  return (
    <Home
      embedded={embedded}
      visible={visible}
      inboxFilter={inboxFilter}
      key={`${generation}:${ready}:${organizationEpoch}`}
      {...props}
    />
  );
}

function Home({
  inboxFilter: [filter, setFilter],
  embedded,
  visible: sidebarVisible = true,
  onSelectSpace,
  onShareSelect,
}: InboxPaneProps & {
  embedded: boolean;
  inboxFilter: [string | null, (id: string | null) => void];
}) {
  const tokens = mobileTokens();
  const appearance = resolveMobileAppearance();
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  const locale = useUiLocale();
  const isFocused = useIsFocused();
  const paneVisible = embedded ? sidebarVisible : isFocused;
  const day = useInboxDay();
  const spaceActionRef = useRef<{ busy: boolean; recoveryId: string | null }>({
    busy: false,
    recoveryId: null,
  });
  const {
    bots,
    unreadOverrides,
    setBots,
    groups,
    setGroups,
    botSections,
    setBotSections,
    spaces,
    setSpaces,
    me,
    setMe,
    error,
    setError,
    inboxLoading,
    loadFailure,
    refreshing,
    badgeLoad,
    inboxRequestId,
    inboxLoaded,
    creatingFirstBot,
    loadBots,
    refreshBots,
  } = useInbox(spaceActionRef, paneVisible);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [hasSession, setHasSession] = useState(false);
  const [returningUser, setReturningUser] = useState(false);
  const [organizeTarget, setOrganizeTarget] = useState<OrganizeTarget | null>(null);
  const organizeRequestId = useRef(0);
  const [activityMode, setActivityMode] = useState(false);
  const [activityModeLoaded, setActivityModeLoaded] = useState(false);
  const [spaceBusy, setSpaceBusy] = useState(false);
  const [spaceRecoveryId, setSpaceRecoveryId] = useState<string | null>(null);
  const userId = me?.userId;
  const { collapsed, toggleCollapsed, loaded: collapsedLoaded } = useCollapsedSections(userId);
  // Collapsed sections and the view load before the inbox first renders, so neither jumps on launch.
  const ready = sessionLoaded && collapsedLoaded && activityModeLoaded;

  useEffect(() => {
    void loadActivityMode().then((on) => {
      setActivityMode(on);
      setActivityModeLoaded(true);
    });
  }, []);

  useInboxPrompts(paneVisible, userId);

  const toggleActivityMode = useCallback(() => {
    hapticSelection();
    setActivityMode((on) => {
      const next = !on;
      void saveActivityMode(next);
      return next;
    });
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") forgetAppBadge();
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    void Promise.all([settledSessionToken(), hasSignedInBefore()]).then(([token, before]) => {
      // Sessions saved before this mark existed are recorded on their first open.
      if (token) void rememberSignedIn();
      setHasSession(Boolean(token));
      setReturningUser(before);
      setSessionLoaded(true);
    });
  }, []);

  useEffect(() => {
    if (!hasSession || onShareSelect) return;
    void registerPushToken().catch(() => undefined);
  }, [hasSession, onShareSelect]);

  // Show the inbox saved on this device until the first live load replaces it.
  useEffect(() => {
    if (!hasSession) return;
    let cancelled = false;
    void loadSavedInbox().then((saved) => {
      if (cancelled || !saved || inboxLoaded.current) return;
      setBots(saved.bots);
      setBotSections(saved.botSections);
      setGroups(saved.groups);
      setSpaces(saved.spaces);
      setMe(saved.me);
    });
    return () => {
      cancelled = true;
    };
  }, [hasSession]);

  const inboxShown = hasSession && paneVisible;
  useRosterSignals(loadBots, inboxShown);
  useSpaceChanges("preferences", loadBots, inboxShown, { onForeground: false });
  useEffect(
    () =>
      paneVisible ? onInboxChanged(() => void refreshBots().catch(() => undefined)) : undefined,
    [paneVisible, refreshBots],
  );

  const hasPinnedPages = usePinnedPages(hasSession && !onShareSelect).length > 0;
  const {
    archiving,
    updateChat,
    botAction,
    groupAction,
    createSection,
    renameSection,
    organizeFromMenu,
    editSectionFromMenu,
    deleteSection,
    promptCreateSection,
    promptRenameSection,
    snoozeChat,
  } = useInboxChatActions({
    confirmationActive: inboxShown,
    inboxRequestId,
    loadBots,
    setBots,
    setGroups,
    setSpaces,
  });

  const { activity, activityStatus, clearActivity, activityRequestId, loadActivity } =
    useSpaceActivity({
      active: hasSession && activityMode,
      inSight: paneVisible,
      readActivity: fetchSpaceActivity,
      spaceActionRef,
    });
  useSpaceChanges("runs", loadActivity, hasSession && activityMode && paneVisible);

  const visible = useMemo(
    () => withoutArchiving("bot", applyUnreadOverrides("bot", bots, unreadOverrides), archiving),
    [bots, unreadOverrides, archiving],
  );
  const visibleGroups = useMemo(
    () =>
      withoutArchiving("group", applyUnreadOverrides("group", groups, unreadOverrides), archiving),
    [groups, unreadOverrides, archiving],
  );
  const shownSpaces = useMemo(
    () =>
      archiving.size === 0
        ? spaces
        : spaces.map((space) => ({
            ...space,
            bots: withoutArchiving("bot", space.bots, archiving),
            groups: withoutArchiving("group", space.groups, archiving),
          })),
    [spaces, archiving],
  );
  const inboxSpaces = useMemo(
    () =>
      shownSpaces.length > 0
        ? shownSpaces.map((space) =>
            space.id === me?.spaceId
              ? { ...space, bots: visible, groups: visibleGroups, botSections }
              : space,
          )
        : me
          ? [
              {
                id: me.spaceId,
                name: t`Personal`,
                isDefault: true,
                hasContent: true,
                bots: visible,
                groups: visibleGroups,
                botSections,
              },
            ]
          : [],
    [shownSpaces, me, visible, visibleGroups, botSections, t, locale],
  );
  const inbox = useInboxView(inboxSpaces, me !== null, filter);
  useEffect(() => {
    if (filter && !inboxLoading && inboxLoaded.current && !inbox.selected) setFilter(null);
  }, [filter, inbox.selected, inboxLoaded, inboxLoading, setFilter]);
  const archivedCount = useArchivedCount(
    me?.spaceId,
    hasSession,
    inbox.spaces,
    inbox.selected?.value,
  );
  const snoozeNow = useSnoozeClock(
    inboxSpaces.flatMap((space) => [...space.bots, ...space.groups]),
  );
  const { reordering, canReorder, reorderSpaces, enterReorder, exitReorder, commitReorder } =
    useBotReorder({
      currentSpaceId: me?.spaceId,
      baseBots: bots,
      baseSpaces: spaces,
      displaySpaces: inbox.spaces,
      now: snoozeNow,
      disabled: Boolean(onShareSelect || activityMode || inbox.labels.size),
      loadBots,
    });
  // Rows read only each space's sections; keeping the list while they are unchanged keeps the row
  // renderer, so a new preview doesn't re-render every row.
  const [keptSections, setKeptSections] = useState<Pick<InboxSpace, "id" | "botSections">[]>([]);
  const spaceSections = retainInboxValue(
    keptSections,
    inboxSpaces.map(({ id, botSections }) => ({ id, botSections })),
  );
  if (spaceSections !== keptSections) setKeptSections(spaceSections);
  const listData = useMemo(
    () => buildInboxListData(inbox, collapsed, me?.spaceId, snoozeNow, Boolean(onShareSelect)),
    [inbox, collapsed, me?.spaceId, locale, onShareSelect, snoozeNow],
  );
  // Inbox changes refresh saved messages even for chats that have never been opened.
  useEffect(() => {
    if (paneVisible && inboxLoaded.current && !onShareSelect)
      void bestEffort("refresh inbox chats", preloadChats(inboxChats(listData)));
  }, [listData, onShareSelect, paneVisible, badgeLoad]);
  // Snoozed chats stay off the icon until they wake.
  const badgeCount = me
    ? unreadChatCount(
        inboxSpaces.map((space) => ({
          bots: space.bots.filter((bot) => !chatSnoozed(bot, snoozeNow)),
          groups: space.groups.filter((group) => !chatSnoozed(group, snoozeNow)),
        })),
      )
    : null;
  useEffect(() => {
    if (badgeCount === null || badgeLoad === null) return;
    void syncInboxAppBadge(badgeCount, badgeLoad.generation);
  }, [badgeCount, badgeLoad]);
  const initials = accountDisplay(me ?? {}, t`You`).initial ?? "?";
  const organizeSpace = organizeTarget
    ? organizeTarget.spaceId === me?.spaceId
      ? { bots, groups, botSections }
      : spaces.find((space) => space.id === organizeTarget.spaceId)
    : undefined;
  const organizeChat = organizeTarget
    ? organizeTarget.kind === "bot"
      ? (organizeSpace?.bots.find((bot) => bot.id === organizeTarget.id) ?? organizeTarget.chat)
      : (organizeSpace?.groups.find((group) => group.id === organizeTarget.id) ??
        organizeTarget.chat)
    : null;
  const insets = useSafeAreaInsets();
  const contentBottomInset = useContentBottomInset();
  // An unfolded or tablet window keeps the inbox in a centred column.
  const { inboxWidth, windowWidth } = useSplitView();
  const inboxInsets = { left: insets.left, right: embedded ? 0 : insets.right };
  const inboxLayoutWidth = embedded ? inboxWidth : windowWidth;
  const columnInsets = readableGutters(inboxLayoutWidth, inboxInsets);
  const compactRows =
    embedded && inboxLayoutWidth - columnInsets.left - columnInsets.right < COMPACT_LIST_WIDTH;
  // Liquid Glass uses the native bar: glass bar items and a native menu.
  // The list beside a chat and the share picker have no navigation bar of their own.
  const nativeHeader = iosAtLeast(26) && !embedded && !onShareSelect;
  const showToolbar = nativeHeader && ready && hasSession && !reordering;
  const topBarRoom = nativeHeader || onShareSelect ? 0 : inboxHeaderHeight(insets.top, embedded);
  const bottomBarRoom = showToolbar
    ? INBOX_TOOLBAR_ROOM
    : embedded && !onShareSelect
      ? inboxFooterRoom(insets.bottom)
      : 0;
  const topBarInset = useTopBarInset();
  const listRef = useRef<FlatList<InboxItem>>(null);
  const jumpSignals = useSyncExternalStore(
    mobileLogoAvatarActivity.subscribe,
    useMemo(() => {
      let previous: ReturnType<typeof inboxSignal>[] = [];
      return () => {
        const next = listData.map(inboxSignal);
        if (
          next.length !== previous.length ||
          next.some(
            (signal, index) =>
              signal.unread !== previous[index]?.unread ||
              signal.attention !== previous[index]?.attention,
          )
        )
          previous = next;
        return previous;
      };
    }, [listData]),
  );
  const jumpKeys = useMemo(() => listData.map(inboxItemKey), [listData]);
  const unreadJump = useUnreadJumpPills({
    signals: jumpSignals,
    keys: jumpKeys,
    listRef,
    topInset: nativeHeader ? topBarInset : topBarRoom,
    bottomInset: contentBottomInset + bottomBarRoom,
    restingOffset: nativeHeader ? -topBarInset : 0,
  });
  const router = useRouter();
  const pathname = usePathname();
  const openParams = useGlobalSearchParams<{ botId?: string; groupId?: string }>();
  const selectedChatId =
    pathname === "/thread"
      ? (openParams.botId ?? null)
      : pathname === "/group-thread"
        ? (openParams.groupId ?? null)
        : null;
  // Beside the list, a chat replaces the open one instead of stacking on it.
  const openChat = useCallback(
    (href: Href) => {
      if (!embedded) router.push(href);
      else if (pathname === "/thread" || pathname === "/group-thread") router.replace(href);
      else {
        if (router.canDismiss()) router.dismissAll();
        router.push(href);
      }
    },
    [embedded, pathname, router],
  );
  // The share sheet's inbox picks a chat to share into; only a visible real inbox opens chats.
  useEffect(
    () => (onShareSelect || !paneVisible ? undefined : onOpenChatFromInbox(openChat)),
    [openChat, onShareSelect, paneVisible],
  );
  // Held from the tap, so a second tap while the unsent-message check runs starts nothing.
  const signingInAgain = useRef(false);
  const signInAgain = useCallback(async () => {
    if (signingInAgain.current) return;
    signingInAgain.current = true;
    try {
      // Signing out deletes the unsent queue, which an expired session is most likely to hold.
      if (!(await confirmUnsentSendLoss("sign-out"))) return;
      // A rejected session cannot sign out on the server; clearing it here is what matters.
      await signOut().catch(() => undefined);
      router.replace("/sign-in");
    } finally {
      signingInAgain.current = false;
    }
  }, [router]);

  const chooseInboxSpace = useCallback(
    async (spaceId: string) => {
      if (spaceActionRef.current.busy) return;
      spaceActionRef.current.busy = true;
      setSpaceBusy(true);
      inboxRequestId.current += 1;
      activityRequestId.current += 1;
      clearActivity();
      // Close a pane in another space before selection can change its request context.
      onSelectSpace?.(spaceId);
      try {
        const refresh = async () => {
          spaceActionRef.current.recoveryId = null;
          setSpaceRecoveryId(null);
          // A space seen before opens as it was saved; polling stays off until it is painted.
          const saved = await loadSavedInbox().catch(() => null);
          if (saved?.me.spaceId === spaceId) {
            setBots(saved.bots);
            setBotSections(saved.botSections);
            setGroups(saved.groups);
            setMe(saved.me);
          }
          spaceActionRef.current.busy = false;
          await refreshBots();
          await loadActivity();
        };
        const selected =
          spaceActionRef.current.recoveryId === spaceId
            ? await retryInboxSpaceFallback(spaceId, refresh)
            : await selectInboxSpace(spaceId, refresh, selectSpaceAcrossOrganizations);
        if (!selected) throw new Error(t`Could not switch spaces`);
      } catch (err) {
        const message = errorText(err, t`Could not switch spaces`);
        setError(message);
        Alert.alert(message, t`Try again.`);
      } finally {
        spaceActionRef.current.busy = false;
        setSpaceBusy(false);
      }
    },
    [refreshBots, loadActivity, onSelectSpace, t],
  );

  const deleteInboxSpace = useCallback(
    async (space: InboxSpace) => {
      if (
        !canDeleteInboxSpace(space) ||
        spaceActionRef.current.busy ||
        spaceActionRef.current.recoveryId
      )
        return;
      spaceActionRef.current.busy = true;
      setSpaceBusy(true);
      inboxRequestId.current += 1;
      activityRequestId.current += 1;
      try {
        const recoveryId = await removeInboxSpace(space.id, async () => {
          spaceActionRef.current.busy = false;
          clearActivity();
          await refreshBots();
          await loadActivity();
        });
        if (recoveryId) {
          spaceActionRef.current.recoveryId = recoveryId;
          setSpaceRecoveryId(recoveryId);
          setError(t`Could not switch spaces`);
        }
      } catch (err) {
        Alert.alert(t`Could not delete space`, errorText(err, t`Try again.`));
      } finally {
        spaceActionRef.current.busy = false;
        setSpaceBusy(false);
      }
    },
    [refreshBots, loadActivity, t],
  );

  const confirmDeleteSpace = useCallback(
    (space: InboxSpace) => {
      if (
        !canDeleteInboxSpace(space) ||
        spaceActionRef.current.busy ||
        spaceActionRef.current.recoveryId
      )
        return;
      Alert.alert(deleteSpaceTitle(space), t`This removes the space for everyone.`, [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Delete`,
          style: "destructive",
          onPress: () => void deleteInboxSpace(space),
        },
      ]);
    },
    [deleteInboxSpace, t],
  );

  // A create screen counts as open from the tap until the route changes, so a second tap
  // before the push lands opens nothing.
  const openingCreate = useRef(false);
  useEffect(() => {
    openingCreate.current = false;
  }, [pathname]);
  const openCreate = useCallback(
    (href: Href) => {
      if (openingCreate.current || spaceActionRef.current.busy || spaceActionRef.current.recoveryId)
        return;
      openingCreate.current = true;
      router.push(href);
    },
    [router],
  );

  const filteredTarget = creationSpace(inbox, me?.spaceId);
  const runCreateAction = useCallback(
    (action: CreateAction, spaceId = filteredTarget) => {
      if (action === "section" && Platform.OS === "ios" && spaces.length === 1 && !spaceId)
        return promptCreateSection();
      openCreate({
        pathname: `/new-${action}`,
        params: {
          ...(spaceId ? { spaceId } : {}),
          ...(action === "bot" ? { avatarSet: me?.botAvatarSet } : {}),
        },
      });
    },
    [filteredTarget, me?.botAvatarSet, openCreate, promptCreateSection, spaces.length],
  );
  const newBot = useCallback(
    (spaceId?: string) => runCreateAction("bot", spaceId),
    [runCreateAction],
  );

  const workspaceApps = useMemo(() => enabledWorkspaceApps(me?.labs), [me?.labs]);
  useInboxHeader({
    nativeHeader,
    ready,
    hasSession,
    reordering,
    onDoneReordering: exitReorder,
    activityMode,
    toggleActivityMode,
    runCreateAction,
    workspaceApps,
  });

  const openBot = useCallback(
    (bot: MobileBot | SpaceBot) => {
      if (spaceActionRef.current.busy || spaceActionRef.current.recoveryId) return;
      void openMobileSpace(bot.spaceId ?? me?.spaceId, () => {
        if (onShareSelect) onShareSelect(bot);
        else openChat({ pathname: "/thread", params: { botId: bot.id, name: bot.name } });
      });
    },
    [openChat, onShareSelect, me?.spaceId],
  );
  const openGroup = useCallback(
    (group: MobileGroup | SpaceGroup) => {
      if (spaceActionRef.current.busy || spaceActionRef.current.recoveryId) return;
      void openMobileSpace(group.spaceId ?? me?.spaceId, () =>
        openChat({ pathname: "/group-thread", params: { groupId: group.id, name: group.name } }),
      );
    },
    [openChat, me?.spaceId],
  );
  const organize = useCallback(
    async (kind: "bot" | "group", chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup) => {
      const requestId = ++organizeRequestId.current;
      const generation = currentSessionGeneration();
      const apiBase = currentApiBase();
      const isCurrent = () =>
        requestId === organizeRequestId.current &&
        generation === currentSessionGeneration() &&
        apiBase === currentApiBase();
      let target: OrganizeTarget | null;
      try {
        target = await findOrganizeTarget(
          kind,
          chat,
          { currentSpaceId: me?.spaceId, current: { bots, groups, botSections }, spaces },
          isCurrent,
        );
      } catch (err) {
        if (isCurrent()) Alert.alert(t`Could not load bots`, errorText(err, t`Try again.`));
        return;
      }
      if (!target) return;
      if (Platform.OS === "android") hapticImpact();
      setOrganizeTarget(target);
      void loadBots();
    },
    [bots, groups, botSections, spaces, me?.spaceId, loadBots, t],
  );
  const organizeBot = useCallback(
    (bot: MobileBot | SpaceBot) => {
      void organize("bot", bot);
    },
    [organize],
  );
  const organizeGroup = useCallback(
    (group: MobileGroup | SpaceGroup) => {
      void organize("group", group);
    },
    [organize],
  );

  const [avatarViewport] = useState(createAvatarViewport);
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) =>
    avatarViewport.update(viewableItems.map((token) => token.key)),
  ).current;
  const renderItem = useInboxRenderItem({
    appearance,
    botAction,
    chooseInboxSpace,
    confirmDeleteSpace,
    createBotInSpace: newBot,
    day,
    now: snoozeNow,
    deleteSection,
    promptRenameSection,
    editSectionFromMenu,
    groupAction,
    spaceId: me?.spaceId,
    openBot,
    openGroup,
    organizeBot,
    organizeFromMenu,
    organizeGroup,
    onReorderBots: canReorder ? enterReorder : undefined,
    snoozeChat,
    spaceBusy,
    spaceRecoveryId,
    sharing: !!onShareSelect,
    spaces: spaceSections,
    toggleCollapsed,
  });

  const checklist = useOnboardingChecklist({
    userId,
    enabled: Boolean(ready && hasSession && !onShareSelect && !creatingFirstBot),
  });

  if (!ready) {
    return (
      <View style={[styles.screen, styles.centered]}>
        <ActivityIndicator color={native.secondaryLabel} />
      </View>
    );
  }
  if (!hasSession) return <Redirect href={returningUser ? explicitSignInRoute : "/sign-in"} />;
  // With nothing to show, the failure takes the screen; over saved chats it stays one line.
  // Headings of empty saved Spaces are not chats, so they do not hide the failure.
  const showLoadFailure = Boolean(loadFailure) && inboxHasNoChats(listData);
  const inlineError = error ?? (showLoadFailure ? null : (loadFailure?.message ?? null));

  // Folds are saved per account, so wait for it before offering them.
  const activityView = !onShareSelect && activityMode && Boolean(userId);
  const showActivity = activityView && !showLoadFailure;
  const showPins = !onShareSelect && !activityView && !showLoadFailure && hasPinnedPages;
  const showOnboarding =
    !onShareSelect && !activityView && !showLoadFailure && !creatingFirstBot && checklist.visible;
  const rows = activityView || showLoadFailure ? [] : listData;
  const showFilter = !onShareSelect && !activityView && inbox.options.length > 1;
  const hasListHeader = Boolean(
    showFilter || inlineError || spaceRecoveryId || showActivity || showPins || showOnboarding,
  );
  const openFirstBotRoutines = () => {
    const first = visible[0];
    if (!first) return newBot();
    void openMobileSpace(first.spaceId ?? me?.spaceId, () =>
      router.push({ pathname: "/routines", params: { botId: first.id, name: first.name } }),
    );
  };
  const listHeader = (
    <>
      {showFilter ? <InboxOrganizationFilter inbox={inbox} setFilter={setFilter} /> : null}
      {inlineError ? <Text style={styles.error}>{inlineError}</Text> : null}
      {spaceRecoveryId ? (
        <Pressable
          accessibilityRole="button"
          disabled={spaceBusy}
          onPress={() => void chooseInboxSpace(spaceRecoveryId)}
          style={styles.recoveryAction}
        >
          <Text style={styles.spaceTitle}>{t`Try again.`}</Text>
        </Pressable>
      ) : null}
      {showPins ? <PinnedPagesSection enabled /> : null}
      {showOnboarding ? (
        <OnboardingChecklist
          checklist={checklist}
          onWriteMessage={() => (visible[0] ? openBot(visible[0]) : newBot())}
          onOpenIntegrations={() => router.push("/integrations")}
          onOpenRoutines={openFirstBotRoutines}
          onCreateBot={() => newBot()}
        />
      ) : null}
      {showActivity ? (
        <ActivitySection
          activity={activity}
          status={activityStatus}
          bots={visible}
          groups={visibleGroups}
          toggledSections={collapsed}
          onToggleSection={toggleCollapsed}
          openChat={openChat}
          swipe={
            SWIPE_ROWS
              ? {
                  botAction,
                  groupAction,
                  sections: botSections,
                  onOrganize: organizeFromMenu,
                  onEditSection: editSectionFromMenu,
                  onSnooze: snoozeChat,
                }
              : undefined
          }
        />
      ) : null}
    </>
  );
  const listEmpty =
    showLoadFailure && loadFailure ? (
      <InboxErrorState
        kind={loadFailure.kind}
        message={loadFailure.message}
        loading={inboxLoading && !refreshing}
        onRetry={() => void refreshBots()}
        onSignIn={() => void signInAgain()}
      />
    ) : activityView || !me || onShareSelect || creatingFirstBot ? undefined : (
      <InboxNewBot onPress={() => newBot()} />
    );
  const listFooter = activityView ? undefined : (
    <InboxListFooter
      onNewBot={
        !onShareSelect && !showLoadFailure && !creatingFirstBot && inboxNeedsCreateHint(listData)
          ? () => newBot()
          : undefined
      }
      organizationId={inbox.selected?.value}
      archivedCount={onShareSelect ? 0 : archivedCount}
    />
  );
  const refreshInbox = () =>
    Promise.all([refreshBots(), loadActivity(), checklist.refresh()]).then(() => undefined);
  return (
    <View style={styles.screen}>
      {showToolbar ? <InboxToolbar /> : null}

      <SelectedChatContext.Provider value={embedded ? selectedChatId : null}>
        <CompactRowsContext.Provider value={compactRows}>
          <View style={styles.listArea}>
            {reordering ? (
              <BotReorderList
                spaces={reorderSpaces}
                now={snoozeNow}
                columnInsets={columnInsets}
                topBar={nativeHeader ? 0 : topBarRoom}
                bottomBar={contentBottomInset}
                onReorder={commitReorder}
              />
            ) : (
              <>
                <AvatarViewportScope viewport={avatarViewport}>
                  {/* iOS shows the inbox as one native list; other platforms keep the FlatList. */}
                  {SWIPE_ROWS ? (
                    <NativeInboxList<InboxItem>
                      data={rows}
                      keyExtractor={inboxItemKey}
                      renderItem={renderItem}
                      isNativeRow={(item) =>
                        item.type === "heading" ||
                        item.type === "pinned" ||
                        (!onShareSelect && (item.type === "bot" || item.type === "group"))
                      }
                      header={hasListHeader ? listHeader : null}
                      headerKey={showOnboarding ? checklist.layoutKey : undefined}
                      empty={listEmpty}
                      footer={listFooter}
                      sideInsets={inboxInsets}
                      width={inboxLayoutWidth}
                      avatarViewport={avatarViewport}
                      onRefresh={refreshInbox}
                      signals={jumpSignals}
                      showJumpPills={!onShareSelect && !refreshing && !inboxHasNoChats(rows)}
                      topBar={topBarRoom}
                      bottomBar={bottomBarRoom}
                    />
                  ) : (
                    <FlatList<InboxItem>
                      ref={listRef}
                      {...unreadJump.listProps}
                      style={{ flex: 1 }}
                      // Rows scrolled out of view freeze their avatars until they come back.
                      onViewableItemsChanged={onViewableItemsChanged}
                      viewabilityConfig={AVATAR_VIEWABILITY}
                      data={rows}
                      keyExtractor={inboxItemKey}
                      keyboardDismissMode="interactive"
                      keyboardShouldPersistTaps="handled"
                      indicatorStyle={appearance === "dark" ? "white" : "black"}
                      contentContainerStyle={[
                        styles.list,
                        inboxListPadding(columnInsets, topBarRoom, bottomBarRoom),
                      ]}
                      contentInsetAdjustmentBehavior="automatic"
                      refreshControl={
                        <RefreshControl
                          refreshing={refreshing}
                          onRefresh={() => void refreshInbox()}
                          progressViewOffset={topBarRoom}
                          tintColor={native.secondaryLabel}
                          colors={[tokens.mutedForeground]}
                          progressBackgroundColor={tokens.muted}
                        />
                      }
                      ListHeaderComponent={listHeader}
                      ListEmptyComponent={listEmpty}
                      ListFooterComponent={listFooter}
                      renderItem={renderItem}
                    />
                  )}
                </AvatarViewportScope>
                {SWIPE_ROWS || onShareSelect || refreshing || inboxHasNoChats(rows)
                  ? null
                  : unreadJump.overlay}
              </>
            )}
          </View>
        </CompactRowsContext.Provider>
      </SelectedChatContext.Provider>
      {nativeHeader || onShareSelect ? null : (
        <InboxHeader
          embedded={embedded}
          initials={initials}
          reordering={reordering}
          onDoneReordering={exitReorder}
          activityMode={activityMode}
          toggleActivityMode={toggleActivityMode}
          runCreateAction={runCreateAction}
          columnInsets={columnInsets}
          workspaceApps={workspaceApps}
        />
      )}
      {/* Keep Settings available even if the account details haven't loaded. */}
      {embedded && !onShareSelect && !reordering ? (
        <InboxFooter columnInsets={columnInsets} />
      ) : null}
      {organizeChat && organizeTarget ? (
        <BotOrganizeModal
          bot={organizeChat}
          sections={organizeSpace?.botSections ?? organizeTarget.sections}
          onClose={() => {
            organizeRequestId.current += 1;
            setOrganizeTarget(null);
          }}
          onUpdate={(update) => updateChat(organizeTarget.kind, organizeChat, update)}
          snoozed={chatSnoozed(organizeChat, Date.now())}
          onSnooze={async (until) => snoozeChat(organizeTarget.kind, organizeChat, until)}
          onCreateSection={(name) =>
            createSection(organizeTarget.kind, organizeChat.id, name, organizeTarget.spaceId)
          }
          onRenameSection={(sectionId, name) =>
            renameSection(sectionId, name, organizeTarget.spaceId)
          }
          onDeleteSection={async (sectionId) => {
            await chatRpc(organizeTarget.spaceId, "botSections/remove", { sectionId });
            await loadBots();
          }}
          onReorder={organizeTarget.kind === "bot" && canReorder ? enterReorder : undefined}
        />
      ) : null}
    </View>
  );
}
