import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { accountDisplay, chatSnoozed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Href } from "expo-router";
import {
  Redirect,
  useFocusEffect,
  useGlobalSearchParams,
  useIsFocused,
  usePathname,
  useRouter,
} from "expo-router";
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
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BotOrganizeModal } from "../../components/inbox/bot-organize-modal";
import { GiveTask } from "../../components/inbox/give-task";
import { ActivitySection } from "../../components/inbox/inbox-activity";
import { InboxErrorState } from "../../components/inbox/inbox-error-state";
import { InboxFooter } from "../../components/inbox/inbox-footer";
import { InboxHeader } from "../../components/inbox/inbox-header";
import {
  InboxListFooter,
  InboxNewBot,
  SWIPE_ROWS,
  useInboxRenderItem,
} from "../../components/inbox/inbox-render-item";
import { CompactRowsContext, SelectedChatContext } from "../../components/inbox/inbox-rows";
import { createInboxStyles } from "../../components/inbox/inbox-styles";
import { NativeInboxList } from "../../components/inbox/native-inbox-list";
import { NeedsYou } from "../../components/inbox/needs-you";
import { OrganizationTitleMenu } from "../../components/inbox/organization-menu";
import { PickChatPane } from "../../components/inbox/pick-chat-pane";
import { useUnreadJumpPills } from "../../components/inbox/unread-jump-overlay";
import { currentApiBase } from "../../lib/api/api";
import { selectSpace } from "../../lib/api/api-server";
import type { MobileBot, MobileGroup } from "../../lib/api/mobile-types";
import { useRosterSignals } from "../../lib/api/roster-signals";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  loadSessionToken,
  subscribeSessionGeneration,
} from "../../lib/api/session";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import { signOut } from "../../lib/auth/api-auth";
import { explicitSignInRoute } from "../../lib/auth/auth-routing";
import { offerPasskeyOnce } from "../../lib/auth/passkey";
import { hasSignedInBefore, rememberSignedIn } from "../../lib/auth/returning-user";
import { offerSelfHostedSupportOnce } from "../../lib/billing/self-hosted-support";
import { AvatarViewportScope, createAvatarViewport } from "../../lib/bots/avatar-life";
import { mobileLogoAvatarActivity } from "../../lib/bots/logo-avatar-activity";
import { useUiLocale } from "../../lib/i18n/i18n";
import { useArchivedCount } from "../../lib/inbox/archived/use-archived-count";
import { chatRpc } from "../../lib/inbox/chat-rpc";
import type { CreateAction } from "../../lib/inbox/create-chooser";
import { onOpenChatFromInbox } from "../../lib/inbox/inbox-changes";
import { retainInboxValue } from "../../lib/inbox/inbox-retention";
import type { InboxItem, InboxSpace, PinnedChat } from "../../lib/inbox/inbox-spaces";
import {
  canDeleteInboxSpace,
  deleteSpaceTitle,
  inboxHasNoChats,
  inboxItemKey,
  inboxNeedsCreateHint,
  inboxSignal,
  removeInboxSpace,
  retryInboxSpaceFallback,
  selectInboxSpace,
  spaceInboxItems,
} from "../../lib/inbox/inbox-spaces";
import { applyUnreadOverrides, withoutArchiving } from "../../lib/inbox/inbox-swipe";
import {
  decisionBotIds,
  useInboxDecisions,
  withDecisionAttention,
} from "../../lib/inbox/open-decisions";
import { inboxChats, preloadChats } from "../../lib/inbox/preload-chats";
import { loadSavedInbox } from "../../lib/inbox/saved-chats";
import type { OrganizeTarget } from "../../lib/inbox/sections/organize-target";
import { findOrganizeTarget } from "../../lib/inbox/sections/organize-target";
import { useCollapsedSections } from "../../lib/inbox/sections/use-collapsed-sections";
import { useInbox } from "../../lib/inbox/use-inbox";
import { useRefreshOnInboxChange } from "../../lib/inbox/use-inbox-change-refresh";
import { useInboxChatActions } from "../../lib/inbox/use-inbox-chat-actions";
import { useInboxDay } from "../../lib/inbox/use-inbox-day";
import { useInboxHeader } from "../../lib/inbox/use-inbox-header";
import { useSnoozeClock } from "../../lib/inbox/use-snooze-clock";
import { useSpaceActivity } from "../../lib/inbox/use-space-activity";
import { readableGutters } from "../../lib/layout/adaptive-layout";
import { useContentBottomInset } from "../../lib/layout/content-bottom-inset";
import { useTopBarInset } from "../../lib/layout/floating-header";
import { useSplitView } from "../../lib/layout/split-view";
import { hapticImpact, hapticSelection } from "../../lib/native/haptics";
import { native, useThemedStyles } from "../../lib/native/native";
import { iosAtLeast } from "../../lib/native/native-controls";
import {
  forgetAppBadge,
  syncInboxAppBadge,
  unreadChatCount,
} from "../../lib/notifications/app-badge";
import { registerPushToken } from "../../lib/notifications/push";
import { askForReviewIfDue } from "../../lib/platform/store-review";
import { usePublishSearchInbox } from "../../lib/search/use-publish-search-inbox";
import {
  organizationSwitchActions,
  organizationSwitchEpoch,
  subscribeOrganizationSwitch,
  useOrganizations,
} from "../../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../../lib/thread/send/unsent-send-warning";

/** A row counts as on screen as soon as any of it shows. */
const AVATAR_VIEWABILITY = { itemVisiblePercentThreshold: 1 };
// A list narrower than this, beside an open chat, uses tighter rows.
const COMPACT_LIST_WIDTH = 360;

async function openMobileSpace(spaceId: string | undefined, open: () => void) {
  if (spaceId && !(await selectSpace(spaceId))) {
    Alert.alert(t`Could not switch spaces`, t`Try again.`);
    return;
  }
  open();
}

export default function HomeRoute() {
  const { split } = useSplitView();
  return split ? <PickChatPane /> : <HomeSession />;
}

/** Chats lists every conversation; Activity lists runs by what they need. */
export type InboxView = "chats" | "activity";

/** The chat list beside the open chat on a wide window. */
export type InboxPaneProps = {
  onSelectSpace?: (spaceId: string) => void;
  onShareSelect?: (bot: MobileBot | SpaceBot) => void;
  /** Beside a chat, switching views changes only the list, not the stack. */
  onToggleView?: () => void;
};

export function HomeSession({
  embedded = false,
  view = "chats",
  onSelectSpace,
  onShareSelect,
  onToggleView,
}: InboxPaneProps & { embedded?: boolean; view?: InboxView }) {
  const generation = useSyncExternalStore(subscribeSessionGeneration, currentSessionGeneration);
  const ready = useSyncExternalStore(subscribeSessionGeneration, currentReadySessionGeneration);
  const organizationEpoch = useSyncExternalStore(
    subscribeOrganizationSwitch,
    organizationSwitchEpoch,
  );
  return (
    <Home
      key={`${generation}:${ready}:${organizationEpoch}`}
      embedded={embedded}
      view={view}
      onSelectSpace={onSelectSpace}
      onShareSelect={onShareSelect}
      onToggleView={onToggleView}
    />
  );
}

function Home({
  embedded,
  view,
  onSelectSpace,
  onShareSelect,
  onToggleView,
}: InboxPaneProps & { embedded: boolean; view: InboxView }) {
  const tokens = mobileTokens();
  const appearance = resolveMobileAppearance();
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  const locale = useUiLocale();
  const isFocused = useIsFocused();
  const day = useInboxDay();
  const spaceActionRef = useRef<{ busy: boolean; recoveryId: string | null }>({
    busy: false,
    recoveryId: null,
  });
  const {
    bots,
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
  } = useInbox(spaceActionRef);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [hasSession, setHasSession] = useState(false);
  const [returningUser, setReturningUser] = useState(false);
  const [organizeTarget, setOrganizeTarget] = useState<OrganizeTarget | null>(null);
  const organizeRequestId = useRef(0);
  const activityMode = view === "activity";
  const [spaceBusy, setSpaceBusy] = useState(false);
  const [spaceRecoveryId, setSpaceRecoveryId] = useState<string | null>(null);
  const userId = me?.userId;
  const { collapsed, toggleCollapsed, loaded: collapsedLoaded } = useCollapsedSections(userId);
  // Collapsed sections load before the inbox first renders, so they don't jump on launch.
  const ready = sessionLoaded && collapsedLoaded;

  // Only while the inbox is in front, so the offer waits until signup setup is done.
  useFocusEffect(
    useCallback(() => {
      if (!userId) return;
      let active = true;
      // One prompt per visit: the passkey offer, then the support offer, then the store rating.
      void bestEffort(
        "inbox prompts",
        (async () => {
          if (await offerPasskeyOnce(userId, () => active)) return;
          if (await offerSelfHostedSupportOnce(() => active)) return;
          await askForReviewIfDue(() => active);
        })(),
      );
      return () => {
        active = false;
      };
    }, [userId]),
  );

  const tabRouter = useRouter();
  // Headers without the tab bar (the list beside a chat) still switch between the two views.
  const toggleActivityMode = useCallback(() => {
    hapticSelection();
    if (onToggleView) onToggleView();
    else tabRouter.navigate(activityMode ? "/" : "/activity");
  }, [activityMode, onToggleView, tabRouter]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") forgetAppBadge();
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    void Promise.all([loadSessionToken(), hasSignedInBefore()]).then(([token, before]) => {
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

  // The embedded pane is visible beside the chat, so it keeps following changes even when
  // the chat route owns focus.
  const inboxShown = hasSession && (embedded || isFocused);
  useRosterSignals(loadBots, inboxShown);
  useRefreshOnInboxChange(refreshBots, inboxShown);

  const archivedCount = useArchivedCount(me?.spaceId, hasSession);
  const {
    unreadOverrides,
    archiving,
    updateChat,
    botAction,
    groupAction,
    createSection,
    renameSection,
    organizeFromMenu,
    editSectionFromMenu,
    deleteSection,
    promptRenameSection,
    snoozeChat,
  } = useInboxChatActions({
    confirmationActive: inboxShown,
    loadBots,
    setBots,
    setGroups,
    setSpaces,
  });

  const { activity, activityStatus, clearActivity, activityRequestId, loadActivity } =
    useSpaceActivity({
      hasSession,
      // The chat list shows what needs you, so it reads activity too.
      enabled: !onShareSelect,
      inSight: embedded || isFocused,
      spaceActionRef,
    });

  const visible = useMemo(
    () => withoutArchiving("bot", applyUnreadOverrides("bot", bots, unreadOverrides), archiving),
    [bots, unreadOverrides, archiving],
  );
  const visibleGroups = useMemo(
    () =>
      withoutArchiving("group", applyUnreadOverrides("group", groups, unreadOverrides), archiving),
    [groups, unreadOverrides, archiving],
  );
  // Decisions only the person can make, confirmed against each waiting chat's newest messages.
  const decisions = useInboxDecisions({
    enabled: !activityMode && !onShareSelect,
    active: activity.active,
    bots: visible,
    groups: visibleGroups,
  });
  // The jump pills' "needs attention" follows the same decisions.
  const attentionBots = useMemo(() => decisionBotIds(decisions), [decisions]);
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
  // Chats and Activity each keep an inbox; only the one on screen speaks for Search.
  usePublishSearchInbox(inboxSpaces, me !== null && inboxShown);
  const snoozeNow = useSnoozeClock(
    inboxSpaces.flatMap((space) => [...space.bots, ...space.groups]),
  );
  // Rows read only each space's sections; keeping the list while they are unchanged keeps the row
  // renderer, so a new preview doesn't re-render every row.
  const [keptSections, setKeptSections] = useState<Pick<InboxSpace, "id" | "botSections">[]>([]);
  const spaceSections = retainInboxValue(
    keptSections,
    inboxSpaces.map(({ id, botSections }) => ({ id, botSections })),
  );
  if (spaceSections !== keptSections) setKeptSections(spaceSections);
  const listData = useMemo((): InboxItem[] => {
    // Only bot threads support importing shares; use the same rows for every target.
    if (onShareSelect)
      return spaceInboxItems(
        inboxSpaces
          .filter((space) => space.bots.length > 0)
          .map((space) => ({ ...space, groups: [] })),
        collapsed,
        undefined,
        snoozeNow,
      );
    // Pins sit above the list as tiles, as on desktop.
    const otherSpaces = shownSpaces.filter((space) => space.id !== me?.spaceId);
    const pinned: PinnedChat[] = [
      ...[...visible, ...otherSpaces.flatMap((space) => space.bots)]
        .filter((bot) => bot.pinned && !chatSnoozed(bot, snoozeNow))
        .map((bot) => ({ kind: "bot" as const, bot })),
      ...[...visibleGroups, ...otherSpaces.flatMap((space) => space.groups)]
        .filter((group) => group.pinned && !chatSnoozed(group, snoozeNow))
        .map((group) => ({ kind: "group" as const, group })),
    ];
    // A snoozed pin waits under Snoozed rather than in the tiles.
    const sidebarSpaces = inboxSpaces.map((space) => ({
      ...space,
      bots: space.bots.filter((bot) => !bot.pinned || chatSnoozed(bot, snoozeNow)),
      groups: space.groups.filter((group) => !group.pinned || chatSnoozed(group, snoozeNow)),
    }));
    const items: InboxItem[] = spaceInboxItems(sidebarSpaces, collapsed, me?.spaceId, snoozeNow);
    return pinned.length > 0 ? [{ type: "pinned", chats: pinned }, ...items] : items;
  }, [
    inboxSpaces,
    collapsed,
    me?.spaceId,
    shownSpaces,
    visible,
    visibleGroups,
    locale,
    onShareSelect,
    snoozeNow,
  ]);
  // The first chats the inbox lists open from a saved copy on their first tap.
  useEffect(() => {
    if (inboxLoaded.current && !onShareSelect) void preloadChats(inboxChats(listData));
  }, [listData, onShareSelect]);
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
  const windowWidth = useWindowDimensions().width;
  const { inboxWidth } = useSplitView();
  const compactRows = embedded && inboxWidth < COMPACT_LIST_WIDTH;
  const columnInsets = readableGutters(embedded ? inboxWidth : windowWidth, {
    left: insets.left,
    right: embedded ? 0 : insets.right,
  });
  // Liquid Glass uses the native bar: glass bar items and a native menu.
  // The list beside a chat and the share picker have no navigation bar of their own.
  const nativeHeader = iosAtLeast(26) && !embedded && !onShareSelect;
  const topBarInset = useTopBarInset();
  const listRef = useRef<FlatList<InboxItem>>(null);
  const jumpSignals = useSyncExternalStore(
    mobileLogoAvatarActivity.subscribe,
    useMemo(() => {
      let previous: ReturnType<typeof inboxSignal>[] = [];
      return () => {
        const next = listData.map((item) =>
          withDecisionAttention(item, inboxSignal(item), attentionBots),
        );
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
    }, [listData, attentionBots]),
  );
  const jumpKeys = useMemo(() => listData.map(inboxItemKey), [listData]);
  const unreadJump = useUnreadJumpPills({
    signals: jumpSignals,
    keys: jumpKeys,
    listRef,
    // The Liquid Glass header floats over the list; the older header sits above it.
    topInset: nativeHeader ? topBarInset : 0,
    bottomInset: contentBottomInset,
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
  // The share sheet's inbox picks a chat to share into; only the real inbox opens chats.
  useEffect(
    () => (onShareSelect ? undefined : onOpenChatFromInbox(openChat)),
    [openChat, onShareSelect],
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
            : await selectInboxSpace(spaceId, refresh);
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

  const newBot = useCallback(
    (spaceId?: string) =>
      openCreate({
        pathname: "/new-bot",
        params: { avatarSet: me?.botAvatarSet, ...(spaceId ? { spaceId } : {}) },
      }),
    [me?.botAvatarSet, openCreate],
  );

  const runCreateAction = useCallback(
    (action: CreateAction) => {
      if (action === "bot") newBot();
      else openCreate(action === "group" ? "/new-group" : "/new-space");
    },
    [newBot, openCreate],
  );

  const organizations = useOrganizations(hasSession && !onShareSelect).data;
  const hasOrganizationMenu = organizationSwitchActions(organizations).length > 0;
  const headerTitle = useMemo(
    () => (hasOrganizationMenu ? () => <OrganizationTitleMenu list={organizations} /> : undefined),
    [hasOrganizationMenu, organizations],
  );

  useInboxHeader({
    nativeHeader,
    ready,
    hasSession,
    runCreateAction,
    headerTitle,
  });

  const openBot = useCallback(
    (bot: MobileBot | SpaceBot) => {
      if (spaceActionRef.current.busy || spaceActionRef.current.recoveryId) return;
      void openMobileSpace(bot.spaceId, () => {
        if (onShareSelect) onShareSelect(bot);
        else openChat({ pathname: "/thread", params: { botId: bot.id, name: bot.name } });
      });
    },
    [openChat, onShareSelect],
  );
  const openGroup = useCallback(
    (group: MobileGroup | SpaceGroup) => {
      if (spaceActionRef.current.busy || spaceActionRef.current.recoveryId) return;
      void openMobileSpace(group.spaceId, () =>
        openChat({ pathname: "/group-thread", params: { groupId: group.id, name: group.name } }),
      );
    },
    [openChat],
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
    snoozeChat,
    spaceBusy,
    spaceRecoveryId,
    sharing: !!onShareSelect,
    spaces: spaceSections,
    toggleCollapsed,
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
  const rows = activityView || showLoadFailure ? [] : listData;
  // Shown only while some chat has a question still waiting on the person.
  const showNeedsYou = !activityView && !showLoadFailure && (decisions?.length ?? 0) > 0;
  // Once the check finds nothing waiting, the same place offers to hand out the next task.
  const showGiveTask =
    !activityView &&
    !showLoadFailure &&
    !onShareSelect &&
    decisions !== null &&
    decisions.length === 0 &&
    visible.length > 0;
  const hasListHeader = Boolean(
    inlineError || spaceRecoveryId || showActivity || showNeedsYou || showGiveTask,
  );
  const listHeader = (
    <>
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
      {showNeedsYou ? (
        <NeedsYou decisions={decisions ?? []} bots={visible} openChat={openChat} />
      ) : null}
      {showGiveTask ? <GiveTask bots={visible} openChat={openChat} /> : null}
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
      archivedCount={onShareSelect ? 0 : archivedCount}
    />
  );
  const refreshInbox = async () => {
    await Promise.all([refreshBots(), loadActivity()]);
  };

  return (
    <View style={styles.screen}>
      {nativeHeader || onShareSelect ? null : (
        <InboxHeader
          embedded={embedded}
          initials={initials}
          activityMode={activityMode}
          toggleActivityMode={toggleActivityMode}
          runCreateAction={runCreateAction}
          columnInsets={columnInsets}
          title={headerTitle?.()}
        />
      )}

      <SelectedChatContext.Provider value={embedded ? selectedChatId : null}>
        <CompactRowsContext.Provider value={compactRows}>
          <View style={styles.listArea}>
            <AvatarViewportScope viewport={avatarViewport}>
              {/* iOS shows the inbox as one native list; other platforms keep the FlatList. */}
              {SWIPE_ROWS ? (
                <NativeInboxList<InboxItem>
                  data={rows}
                  keyExtractor={inboxItemKey}
                  renderItem={renderItem}
                  isNativeRow={(item) =>
                    item.type === "heading" ||
                    (!onShareSelect && (item.type === "bot" || item.type === "group"))
                  }
                  header={hasListHeader ? listHeader : null}
                  empty={listEmpty}
                  footer={listFooter}
                  gutters={{
                    left: columnInsets.left - insets.left,
                    right: Math.max(0, columnInsets.right - insets.right),
                  }}
                  column={columnInsets}
                  width={embedded ? inboxWidth : windowWidth}
                  avatarViewport={avatarViewport}
                  onRefresh={refreshInbox}
                  signals={jumpSignals}
                  showJumpPills={!onShareSelect && !refreshing && !inboxHasNoChats(rows)}
                  bottomBar={0}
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
                    { paddingLeft: columnInsets.left, paddingRight: columnInsets.right },
                  ]}
                  contentInsetAdjustmentBehavior="automatic"
                  refreshControl={
                    <RefreshControl
                      refreshing={refreshing}
                      onRefresh={() => {
                        void refreshBots();
                        void loadActivity();
                      }}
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
          </View>
        </CompactRowsContext.Provider>
      </SelectedChatContext.Provider>
      {/* Keep Settings available even if the account details haven't loaded. */}
      {embedded && !onShareSelect ? <InboxFooter columnInsets={columnInsets} /> : null}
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
        />
      ) : null}
    </View>
  );
}
