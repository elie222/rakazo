import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { enabledWorkspaceApps } from "@rakazo/contracts";
import { accountDisplay, chatSnoozed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useQuery } from "@tanstack/react-query";
import type { Href } from "expo-router";
import { Redirect, useGlobalSearchParams, useIsFocused, usePathname, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Alert, AppState, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ListRow, ParkedOrganizeChoice } from "../components/inbox/account-inboxes";
import { AccountInboxRow, useAccountInboxes } from "../components/inbox/account-inboxes";
import { BotOrganizeModal, ParkedOrganizeModal } from "../components/inbox/bot-organize-modal";
import { BotReorderList } from "../components/inbox/bot-reorder-list";
import { InboxErrorState } from "../components/inbox/inbox-error-state";
import { InboxFooter, inboxFooterRoom } from "../components/inbox/inbox-footer";
import { InboxHeader, inboxHeaderHeight } from "../components/inbox/inbox-header";
import { InboxList } from "../components/inbox/inbox-list";
import { InboxListHeader } from "../components/inbox/inbox-list-header";
import {
  InboxListFooter,
  InboxNewBot,
  SWIPE_ROWS,
  useInboxRenderItem,
} from "../components/inbox/inbox-render-item";
import { CompactRowsContext, SelectedChatContext } from "../components/inbox/inbox-rows";
import { createInboxStyles } from "../components/inbox/inbox-styles";
import { INBOX_TOOLBAR_ROOM, InboxToolbar } from "../components/inbox/inbox-toolbar";
import { useOnboardingChecklist } from "../components/inbox/onboarding-checklist";
import { PickChatPane } from "../components/inbox/pick-chat-pane";
import { usePinnedPages } from "../components/inbox/pinned-pages-section";
import { currentApiBase } from "../lib/api/api";
import type { MobileBot, MobileGroup } from "../lib/api/mobile-types";
import { useRosterSignals, useSpaceChanges } from "../lib/api/roster-signals";
import {
  currentReadySessionGeneration,
  currentSessionAccountGeneration,
  currentSessionGeneration,
  peekSettledSessionToken,
  settledSessionToken,
  subscribeSessionGeneration,
} from "../lib/api/session";
import { errorText } from "../lib/api/user-error";
import { resolveMobileAppearance } from "../lib/appearance/appearance";
import { signOut } from "../lib/auth/api-auth";
import { explicitSignInRoute } from "../lib/auth/auth-routing";
import {
  getCachedSignedInBefore,
  hasSignedInBefore,
  rememberSignedIn,
} from "../lib/auth/returning-user";
import { useUiLocale } from "../lib/i18n/i18n";
import { fetchSpaceActivity } from "../lib/inbox/activity";
import { useArchivedCount } from "../lib/inbox/archived/use-archived-count";
import { chatRpc } from "../lib/inbox/chat-rpc";
import type { CreateAction } from "../lib/inbox/create-chooser";
import { creationSpace } from "../lib/inbox/create-chooser";
import { getSettledStartupSession } from "../lib/inbox/inbox-cache-disk";
import { onInboxChanged, onOpenChatFromInbox } from "../lib/inbox/inbox-changes";
import { retainInboxValue } from "../lib/inbox/inbox-retention";
import type { InboxSpace } from "../lib/inbox/inbox-spaces";
import {
  buildInboxListData,
  canDeleteInboxSpace,
  deleteSpaceTitle,
  inboxHasNoChats,
  inboxNeedsCreateHint,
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
import { useSpaceActivity } from "../lib/inbox/use-space-activity";
import { readableGutters } from "../lib/layout/adaptive-layout";
import { useContentBottomInset } from "../lib/layout/content-bottom-inset";
import { useSplitView } from "../lib/layout/split-view";
import { hapticImpact, hapticSelection } from "../lib/native/haptics";
import { native, useThemedStyles } from "../lib/native/native";
import { iosAtLeast } from "../lib/native/native-controls";
import { forgetAppBadge, syncInboxAppBadge, unreadChatCount } from "../lib/notifications/app-badge";
import { registerPushToken } from "../lib/notifications/push";
import {
  getCachedActivityMode,
  loadActivityMode,
  saveActivityMode,
} from "../lib/preferences/activity-mode";
import { queryClient, rpcQuery } from "../lib/query/query";
import {
  openInboxChat,
  organizationSwitchEpoch,
  selectSpaceAcrossOrganizations,
  subscribeOrganizationSwitch,
} from "../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../lib/thread/send/unsent-send-warning";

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
    moveSpace,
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
  } = useInbox(spaceActionRef);
  const [initialSession] = useState(() => {
    const startup = getSettledStartupSession();
    if (startup) return startup;
    const peeked = peekSettledSessionToken();
    const before = getCachedSignedInBefore();
    return peeked !== undefined && before !== null
      ? { hasSession: Boolean(peeked), returningUser: before }
      : null;
  });
  const [sessionLoaded, setSessionLoaded] = useState(() => initialSession !== null);
  const [hasSession, setHasSession] = useState(() => initialSession?.hasSession ?? false);
  const [returningUser, setReturningUser] = useState(() => initialSession?.returningUser ?? false);
  const [organizeTarget, setOrganizeTarget] = useState<OrganizeTarget | null>(null);
  const [parkedOrganizeTarget, setParkedOrganizeTarget] = useState<ParkedOrganizeChoice | null>(
    null,
  );
  const organizeRequestId = useRef(0);
  const [initialActivityMode] = useState(() => getCachedActivityMode());
  const [activityMode, setActivityMode] = useState(() => initialActivityMode ?? false);
  const [activityModeLoaded, setActivityModeLoaded] = useState(() => initialActivityMode !== null);
  const [spaceBusy, setSpaceBusy] = useState(false);
  const [spaceRecoveryId, setSpaceRecoveryId] = useState<string | null>(null);
  const userId = me?.userId;
  const { collapsed, toggleCollapsed, loaded: collapsedLoaded } = useCollapsedSections(userId);
  const ready = sessionLoaded && collapsedLoaded && activityModeLoaded;

  useEffect(() => {
    if (activityModeLoaded) return;
    void loadActivityMode().then((on) => {
      setActivityMode(on);
      setActivityModeLoaded(true);
    });
  }, [activityModeLoaded]);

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
    if (sessionLoaded) return;
    void Promise.all([settledSessionToken(), hasSignedInBefore()]).then(([token, before]) => {
      if (token) void rememberSignedIn();
      setHasSession(Boolean(token));
      setReturningUser(before);
      setSessionLoaded(true);
    });
  }, [sessionLoaded]);

  useEffect(() => {
    if (!hasSession || onShareSelect) return;
    void registerPushToken().catch(() => undefined);
  }, [hasSession, onShareSelect]);

  useEffect(() => {
    if (!hasSession || me !== null || inboxLoaded.current) return;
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
  }, [hasSession, me]);

  const inboxShown = hasSession && paneVisible;
  // Keep phone inbox live while a chat sits above it so Back paints up-to-date bots with zero reload.
  const rosterActive = hasSession && (onShareSelect || embedded ? paneVisible : true);
  useRosterSignals(loadBots, rosterActive);
  useSpaceChanges("preferences", loadBots, rosterActive, { onForeground: false });
  useEffect(
    () =>
      rosterActive
        ? onInboxChanged(
            () => void (paneVisible ? refreshBots() : loadBots()).catch(() => undefined),
          )
        : undefined,
    [rosterActive, paneVisible, refreshBots, loadBots],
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
  const accounts = useAccountInboxes(
    hasSession && !onShareSelect && !activityMode,
    paneVisible,
    inboxSpaces,
    me?.userId,
  );
  const snoozeNow = accounts.now;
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

  const collectionsQuery = useQuery(
    { ...rpcQuery("collections/list", {}), enabled: hasSession && ready },
    queryClient,
  );
  const hasCollections = (collectionsQuery.data?.length ?? 0) > 0;
  const workspaceApps = useMemo(
    () => enabledWorkspaceApps(me?.labs, { showCollections: hasCollections }),
    [me?.labs, hasCollections],
  );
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
  const organizeScope = {
    currentSpaceId: me?.spaceId,
    current: { bots, groups, botSections },
    spaces,
  };
  const organizeScopeRef = useRef(organizeScope);
  organizeScopeRef.current = organizeScope;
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
        target = await findOrganizeTarget(kind, chat, organizeScopeRef.current, isCurrent);
      } catch (err) {
        if (isCurrent()) Alert.alert(t`Could not load bots`, errorText(err, t`Try again.`));
        return;
      }
      if (!target) return;
      if (Platform.OS === "android") hapticImpact();
      setOrganizeTarget(target);
      void loadBots();
    },
    [loadBots, t],
  );
  const organizeBot = useCallback(
    (bot: MobileBot | SpaceBot) => void organize("bot", bot),
    [organize],
  );
  const organizeGroup = useCallback(
    (group: MobileGroup | SpaceGroup) => void organize("group", group),
    [organize],
  );

  const renderActiveItem = useInboxRenderItem({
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
    moveSpace,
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
  const refreshInbox = useCallback(
    () =>
      Promise.all([refreshBots(), loadActivity(), checklist.refresh(), accounts.refresh()]).then(
        () => undefined,
      ),
    [refreshBots, loadActivity, checklist.refresh, accounts.refresh],
  );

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
  const activeRows = activityView || showLoadFailure ? [] : listData;
  const activeChatCount = inbox.spaces.reduce(
    (total, space) =>
      total +
      space.bots.filter((bot) => !chatSnoozed(bot, snoozeNow)).length +
      space.groups.filter((group) => !chatSnoozed(group, snoozeNow)).length,
    0,
  );
  const showFilter = !onShareSelect && !activityView && inbox.options.length > 1;
  const hasActiveHeader = Boolean(
    showFilter || inlineError || spaceRecoveryId || showActivity || showPins || showOnboarding,
  );
  const activeHeaderKey = hasActiveHeader
    ? showOnboarding
      ? `accountHeader:${checklist.layoutKey}`
      : "accountHeader"
    : undefined;
  const showNewBotFooter =
    !onShareSelect && !showLoadFailure && !creatingFirstBot && inboxNeedsCreateHint(listData);
  const visibleArchivedCount = onShareSelect ? 0 : archivedCount;
  const hasActiveEnd = Boolean(
    (!activeRows.length &&
      (Boolean(showLoadFailure && loadFailure) ||
        (!activityView && Boolean(me) && !onShareSelect && !creatingFirstBot))) ||
      (!activityView && (showNewBotFooter || visibleArchivedCount > 0)),
  );
  const rows: ListRow[] = accounts.multiAccount
    ? accounts.buildRows({
        activeRows,
        activeChatCount,
        activeHeaderKey,
        hasActiveEnd,
        openSections: collapsed,
      })
    : activeRows;
  const openFirstBotRoutines = () => {
    const first = visible[0];
    if (!first) return newBot();
    void openMobileSpace(first.spaceId ?? me?.spaceId, () =>
      router.push({ pathname: "/routines", params: { botId: first.id, name: first.name } }),
    );
  };
  const listHeader = (
    <InboxListHeader
      filter={showFilter ? { inbox, setFilter } : undefined}
      inlineError={inlineError}
      spaceRecoveryId={spaceRecoveryId}
      spaceBusy={spaceBusy}
      onRetrySpace={(spaceId) => void chooseInboxSpace(spaceId)}
      showPins={showPins}
      onboarding={
        showOnboarding
          ? {
              checklist,
              onWriteMessage: () => (visible[0] ? openBot(visible[0]) : newBot()),
              onOpenIntegrations: () => router.push("/integrations"),
              onOpenRoutines: openFirstBotRoutines,
              onCreateBot: () => newBot(),
            }
          : undefined
      }
      activity={
        showActivity
          ? {
              activity,
              status: activityStatus,
              bots: visible,
              groups: visibleGroups,
              toggledSections: collapsed,
              onToggleSection: toggleCollapsed,
              openChat,
              swipe: SWIPE_ROWS
                ? {
                    botAction,
                    groupAction,
                    sections: botSections,
                    onOrganize: organizeFromMenu,
                    onEditSection: editSectionFromMenu,
                    onSnooze: snoozeChat,
                  }
                : undefined,
            }
          : undefined
      }
    />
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
  const renderItem = !accounts.multiAccount
    ? (renderActiveItem as ({ item }: { item: ListRow }) => ReturnType<typeof renderActiveItem>)
    : ({ item }: { item: ListRow }) =>
        item.type === "accountHeader" ||
        item.type === "accountEnd" ||
        item.type === "accountTitle" ||
        item.type === "accountPinned" ||
        item.type === "accountChat" ? (
          <AccountInboxRow
            item={item}
            accounts={accounts}
            appearance={appearance}
            day={day}
            now={snoozeNow}
            canOpen={() => !spaceActionRef.current.busy && !spaceActionRef.current.recoveryId}
            onOpenBot={openBot}
            onOpenGroup={openGroup}
            onSelectParkedOrganize={setParkedOrganizeTarget}
            activeHeader={listHeader}
            activeEnd={
              <>
                {!activeRows.length ? listEmpty : null}
                {listFooter}
              </>
            }
          />
        ) : (
          renderActiveItem({ item })
        );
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
              <InboxList
                rows={rows}
                renderItem={renderItem}
                listHeader={!accounts.multiAccount && hasActiveHeader ? listHeader : undefined}
                headerKey={showOnboarding ? checklist.layoutKey : undefined}
                listEmpty={listEmpty}
                listFooter={accounts.multiAccount ? undefined : listFooter}
                sharing={!!onShareSelect}
                inboxInsets={inboxInsets}
                inboxLayoutWidth={inboxLayoutWidth}
                nativeHeader={nativeHeader}
                refreshing={refreshing}
                refreshInbox={refreshInbox}
                topBarRoom={topBarRoom}
                bottomBarRoom={bottomBarRoom}
              />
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
      {embedded && !onShareSelect && !reordering && <InboxFooter columnInsets={columnInsets} />}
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
      {parkedOrganizeTarget ? (
        <ParkedOrganizeModal
          target={parkedOrganizeTarget}
          accounts={accounts}
          onClose={() => setParkedOrganizeTarget(null)}
        />
      ) : null}
    </View>
  );
}
