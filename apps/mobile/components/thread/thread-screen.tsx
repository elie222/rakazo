import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import {
  activeThreadRuns,
  buildComposerMentionOptions,
  canMentionTeammates,
  chatUserBubbleColors,
  composerMentionGroup,
  isComposingProgress,
  isRunWaitingOnUser,
  isRunWorking,
  liveActivityLine,
  messageAuthorName,
  newClientId,
  newestPageCards,
  resolvePersonaColorDef,
  displayName as safeDisplayName,
  shownBotThreadId,
  workingRoutineName,
} from "@rakazo/core";
import { cronLabels } from "@rakazo/i18n/cron";
import { imageSkipFailedLabel } from "@rakazo/i18n/image-skip";
import { replyPageDescription } from "@rakazo/i18n/page-review";
import { modelRetryLabel } from "@rakazo/i18n/run-error";
import { workingFallback } from "@rakazo/i18n/working-label";
import { Stack, useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Alert, I18nManager, Platform, View } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLiveStream } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";
import { useCallSession } from "../../lib/calls/call-session";
import { composerDraftScope } from "../../lib/composer/composer-draft";
import { useComposerModel } from "../../lib/composer/composer-model";
import { ComposerOfferContext } from "../../lib/composer/composer-offer";
import { useUiLocale } from "../../lib/i18n/i18n";
import { readableGutters } from "../../lib/layout/adaptive-layout";
import {
  ThreadDockHeightContext,
  useContentBottomInset,
} from "../../lib/layout/content-bottom-inset";
import { useSplitView } from "../../lib/layout/split-view";
import { announceToScreenReader } from "../../lib/native/announce";
import { useThemedStyles } from "../../lib/native/native";
import { NewestPageCards } from "../../lib/pages/page-card";
import { useChatOnScreen } from "../../lib/pages/page-card-detail";
import { useDeviceCalendar } from "../../lib/personal-calendar/use-device-calendar";
import { useAppForeground } from "../../lib/platform/app-foreground";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useInboxBot } from "../../lib/search/search-inbox";
import { displayedFrontierSeq } from "../../lib/thread/displayed-frontier";
import { ThreadColumnLayoutContext } from "../../lib/thread/scroll/thread-column";
import {
  THREAD_HEADER_PILL_BOTTOM_INSET,
  threadColumnPadding,
  threadHeaderClearance,
  threadHeaderFloats,
} from "../../lib/thread/scroll/thread-edges";
import { useThreadKeyboard } from "../../lib/thread/scroll/thread-keyboard";
import { useThreadListScroll } from "../../lib/thread/scroll/thread-list-scroll";
import {
  isOwnThreadMessage,
  latestArrivalMessage,
  latestThreadRowKey,
} from "../../lib/thread/scroll/thread-scroll";
import {
  useIncomingShareImport,
  useThreadAttachments,
} from "../../lib/thread/send/thread-attachments";
import { useThreadFeedback } from "../../lib/thread/send/thread-feedback";
import { useThreadSend } from "../../lib/thread/send/thread-send";
import { useThreadBots } from "../../lib/thread/thread-bots";
import { useThreadFocus } from "../../lib/thread/thread-focus";
import { useThreadSnapshot } from "../../lib/thread/thread-history";
import { useThreadMentionCatalog } from "../../lib/thread/thread-mention-catalog";
import { botDisplayName } from "../../lib/thread/thread-message-text";
import { useThreadPaging } from "../../lib/thread/thread-paging";
import { useThreadRead } from "../../lib/thread/thread-read";
import { useThreadSelection } from "../../lib/thread/thread-selection";
import { threadGroupMembers } from "../../lib/thread/thread-snapshot";
import { useThreadSync } from "../../lib/thread/thread-sync";
import { useThreadTranscript } from "../../lib/thread/thread-transcript";
import {
  useAutoSpeakReply,
  useSpeakMessages,
  useThreadVoiceCall,
} from "../../lib/thread/thread-voice";
import { liveEndRunError } from "../../lib/thread/thread-window";
import { RunErrorSheet } from "../cards/run-error-sheet";
import { ThreadComposer } from "../composer/thread-composer";
import { SelectTextSheet } from "../messages/select-text-sheet";
import { FailedSendBubble } from "./failed-send-bubble";
import { createThreadHeaderStyles } from "./header/thread-header-styles";
import { QuoteSheet } from "./quote-sheet";
import { SelectionBar } from "./selection-bar";
import { useSideChats } from "./side-chats";
import { useThreadCart } from "./thread-cart";
import { ThreadCartContext } from "./thread-cart-context";
import { ThreadComposerDock } from "./thread-composer-dock";
import { ThreadEdgeFade } from "./thread-edge-fade";
import { ThreadErrorNotice, ThreadFetchErrorNotice } from "./thread-error-notice";
import { ThreadFindBar } from "./thread-find-bar";
import { useThreadHeader } from "./thread-header";
import { LoadEarlierButton, ThreadWorkingFooter } from "./thread-list-controls";
import { ThreadMessageList } from "./thread-message-list";
import { useThreadPins } from "./thread-pins";
import { useLatestRowActions, useThreadRows } from "./thread-rows";
import { useThreadRunError } from "./thread-run-error";
import { useMobileReplies } from "./use-mobile-replies";

function isActiveStatus(status: string | undefined): boolean {
  return isRunWorking(status) || isRunWaitingOnUser(status);
}

const noAgentSkills: AgentSkillCatalogEntry[] = [];

/**
 * The chat screen. Hook order is effect order: the snapshot, scroll, sync and send hooks run their
 * effects at the positions the screen ran them before they were split out.
 */
export function Thread({ sessionEpoch, userId }: { sessionEpoch: number; userId: string }) {
  useChatOnScreen();
  const tokens = mobileTokens();
  const styles = useThemedStyles(createThreadHeaderStyles);
  const { t } = useLingui();
  const locale = useUiLocale();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const router = useRouter();
  // Beside the chat list on a wide window, the chat has only the width the list leaves.
  const { inboxShown, contentWidth: windowWidth } = useSplitView();
  const nativeHeaderHeight = useHeaderHeight();
  const headerHeight = threadHeaderFloats() ? nativeHeaderHeight : 0;
  const call = useCallSession();
  const headerClearance = threadHeaderClearance(
    headerHeight + (call && Platform.OS === "ios" ? 88 : 0),
  );
  const insets = useSafeAreaInsets();
  const paneInsets = {
    left: inboxShown && !I18nManager.isRTL ? 0 : insets.left,
    right: inboxShown && I18nManager.isRTL ? 0 : insets.right,
  };
  // An unfolded or tablet window keeps messages and the composer in a centred reading column.
  const columnInsets = readableGutters(windowWidth, paneInsets);
  const columnWidth = windowWidth - columnInsets.left - columnInsets.right;
  const columnLayout = useMemo(
    () => ({ columnWidth, insets: paneInsets }),
    [columnWidth, paneInsets.left, paneInsets.right],
  );
  const columnPadding = useMemo(
    () => threadColumnPadding(columnInsets, I18nManager.isRTL),
    [columnInsets.left, columnInsets.right],
  );
  const {
    botId,
    groupId,
    name,
    chainId,
    messageId,
    threadId,
    sideThreadId,
    readOnly: readOnlyParam,
  } = useLocalSearchParams<{
    botId?: string;
    groupId?: string;
    name?: string;
    chainId?: string;
    messageId?: string;
    threadId?: string;
    sideThreadId?: string;
    readOnly?: string;
  }>();
  const readOnly = readOnlyParam === "1";
  const requestedThreadId = typeof threadId === "string" && threadId ? threadId : undefined;
  const inGroup = Boolean(groupId);
  useLiveStream(focused);
  const rootAvoidsKeyboard = useContext(CallKeyboardContext);
  const contentBottomInset = useContentBottomInset();
  const onCall = Boolean(botId) && call?.botId === botId;
  useDeviceCalendar(botId, !sideThreadId && focused && !readOnly && !inGroup && !onCall);
  // The composer floats over the list, which scrolls underneath; this keeps the newest message
  // clear of it. A read-only chat has no composer.
  const [dockHeight, setDockHeight] = useState(0);
  const activeDockHeight = useContext(ThreadDockHeightContext);
  useLayoutEffect(() => {
    if (!focused || !activeDockHeight) return;
    activeDockHeight.value = dockHeight;
    return () => {
      activeDockHeight.value = 0;
    };
  }, [activeDockHeight, dockHeight, focused]);
  const keyboard = useThreadKeyboard({ restoreOnFocus: Platform.OS === "android" });
  const keyboardPadding = useAnimatedStyle(() => ({
    paddingBottom: rootAvoidsKeyboard ? 0 : keyboard.height.value,
  }));
  const bottomInset = Math.max(dockHeight, readOnly ? contentBottomInset : 0);
  const activeBotId = useRef(botId);
  activeBotId.current = botId;
  const activeGroupId = useRef(groupId);
  activeGroupId.current = groupId;
  // Refresh chat preferences and model availability on focus and when the app returns.
  const uploadConfig = useScreenQuery(rpcQuery("me")).data;
  const history = useThreadSnapshot(uploadConfig?.chatPreferences?.streamReplies);
  const { snap, composingBots, showingSaved } = history;
  // Highest sequence actually rendered. The read ack is capped here so a cached snapshot cannot
  // acknowledge messages the user has not seen (#8449). While a search/pinned window is open the
  // backing snapshot still retains the live tail, which the list hides behind newerCursor; use the
  // same window filter as ThreadMessageList so the cap never runs past what is on screen.
  const pinnedTarget = history.pinnedAroundRef.current;
  const showPinnedWindow = Boolean(
    history.jumpScrollTarget.current ||
      (pinnedTarget &&
        ((pinnedTarget.botId && pinnedTarget.botId === botId) ||
          (pinnedTarget.groupId && pinnedTarget.groupId === groupId))),
  );
  const pinnedNewerCursor = showPinnedWindow ? (pinnedTarget?.newerCursor ?? null) : null;
  const displayedSeq = useMemo(
    () => (snap ? displayedFrontierSeq(snap.messages, pinnedNewerCursor) : undefined),
    [snap, pinnedNewerCursor],
  );
  const {
    threadKey,
    activeThreadId,
    readVisit,
    readVisibleTarget,
    readBoundary,
    setReadBoundary,
    markedUnreadMessageId,
    markUnreadFrom,
    markReadIfVisible,
  } = useThreadRead({
    sideThreadId,
    botId,
    groupId,
    focused,
    readOnly,
    displayedSeq,
    // A filtered view cannot acknowledge the whole chat.
    snapshotReady: snap !== null && !chainId,
    hasNewerMessages: pinnedNewerCursor !== null,
  });
  const markCaughtUp = () => setReadBoundary({ visit: readVisit.current.visit, seq: null });
  const artifactTarget: MobileArtifactTarget | undefined = groupId
    ? { groupId }
    : botId
      ? { botId }
      : undefined;
  const needsModel = uploadConfig?.needsModel;

  const {
    mentionBots,
    mentionBotsRef,
    mentionGroups,
    rosterSource,
    refreshMentionBots,
    refreshMentionGroups,
    refreshMentionRoster,
  } = useThreadBots({
    botId,
    groupId,
    name,
    activeBotId,
  });
  const {
    routines: mentionRoutines,
    connectors: mentionConnectors,
    onMentionRequested,
  } = useThreadMentionCatalog(
    JSON.stringify([userId, sessionEpoch, botId, groupId, requestedThreadId]),
    mentionBots,
  );
  // Until the chat's own roster arrives, the bot as the inbox last loaded it.
  const inboxBot = useInboxBot(botId);
  const currentBot =
    botId && rosterSource ? mentionBots.find((bot) => bot.id === botId) : undefined;
  const chatThreadId =
    sideThreadId ??
    (groupId
      ? undefined
      : ((rosterSource === "live" ? currentBot?.threadId : undefined) ??
        requestedThreadId ??
        (inboxBot && "threadId" in inboxBot ? inboxBot.threadId : undefined) ??
        currentBot?.threadId));
  // The bot's thread on screen; switching between its shared and private chats changes it.
  const shownThreadId = groupId ? undefined : shownBotThreadId(botId, snap, chatThreadId);
  const shownThreadIdRef = useRef(shownThreadId);
  shownThreadIdRef.current = shownThreadId;
  const draftScope = useMemo(
    () => composerDraftScope(userId, botId, groupId, shownThreadId),
    [userId, botId, groupId, shownThreadId],
  );
  const attachments = useThreadAttachments({ botId, groupId, readOnly, uploadConfig, draftScope });
  const feedback = useThreadFeedback(
    sideThreadId ?? threadKey,
    newClientId,
    snap && (snap.groupId ?? snap.botId) === threadKey ? snap.messages : undefined,
  );
  const { error, errorFromFetch, setError } = feedback;
  const setFetchError = (value: string | null) => setError(value, { fetch: true });
  const [selectableText, setSelectableText] = useState<string | null>(null);
  const chain = useMobileReplies(
    { ...(groupId ? { groupId } : { botId, sideThreadId }), messageId: chainId ?? "" },
    snap?.messages,
  );
  const transcript = useThreadTranscript(
    chain?.messages ?? snap?.messages,
    inGroup,
    pinnedNewerCursor,
    userId,
  );
  const { reactionView, peerTranscript, setExpandedPeerMarkers } = transcript;
  const visibleMessages = transcript.visibleMessages;
  const selection = useThreadSelection({ threadKey, focused, messages: visibleMessages });
  const newestPages = useMemo(() => newestPageCards(visibleMessages), [visibleMessages]);
  const latestMessage = latestArrivalMessage(reactionView.visibleMessages, peerTranscript.markerOf);
  // The group's members in its order, once the chat or its group list has loaded them; the
  // title seats the inbox's copy until then.
  const groupMembers = threadGroupMembers(groupId, snap, mentionGroups);
  const spaceId = uploadConfig?.spaceId;
  const showPeople = !sideThreadId && (inGroup || canMentionTeammates(currentBot));
  const roster = useScreenQuery(rpcQuery("spaces/members/list", { spaceId: spaceId ?? "" }), {
    enabled: showPeople && Boolean(spaceId),
  }).data?.members;
  const people = showPeople && spaceId ? roster : undefined;
  const composerMentionTargets = useMemo(
    () =>
      buildComposerMentionOptions({
        query: "",
        ...composerMentionGroup(groupId, groupMembers),
        people,
        myUserId: userId,
        bots: mentionBots,
        groups: mentionGroups,
        routines: mentionRoutines,
        connectors: mentionConnectors,
        cronLabels: cronLabels(locale),
      }),
    [
      groupId,
      groupMembers,
      people,
      userId,
      locale,
      mentionBots,
      mentionConnectors,
      mentionGroups,
      mentionRoutines,
    ],
  );
  const composerModel = useComposerModel(inGroup ? undefined : botId, uploadConfig);
  const titleBot = currentBot ?? inboxBot;
  // Without a name yet (a notification can leave it out), the title shows a placeholder.
  const titleName = currentBot?.name ?? name ?? inboxBot?.name;
  const displayName = safeDisplayName(titleName, inGroup ? t`Group` : t`Bot`);
  const composerPrompt = displayName ? t`Message ${ph({ name: displayName })}` : t`Message…`;
  const notificationThreadId =
    sideThreadId ?? snap?.threadId ?? requestedThreadId ?? currentBot?.threadId;
  activeThreadId.current = notificationThreadId;
  const currentBotStatus =
    snap && (!showingSaved || error)
      ? snap.run?.status
      : (titleBot?.threadStatus ?? snap?.run?.status);
  // Only reply text being written replaces the footer; earlier sentences above a tool call don't.
  const hasLiveProgress = visibleMessages.some(isComposingProgress);
  const activity = liveActivityLine(snap?.messages ?? []);
  const retryLabel = modelRetryLabel(activity);
  const activityLine = retryLabel ?? (activity?.text.trim() || undefined);
  useEffect(() => {
    if (focused && retryLabel) announceToScreenReader(retryLabel);
  }, [focused, retryLabel]);
  const workingRuns = activeThreadRuns(snap ?? null).filter((run) => isRunWorking(run.status));
  const workingRoutine = workingRoutineName(workingRuns);
  const userBubble = useMemo(
    () => (!inGroup && titleBot ? chatUserBubbleColors(titleBot.color, titleBot.id) : undefined),
    [inGroup, titleBot?.color, titleBot?.id],
  );
  const activeGroupBots = useMemo(() => {
    if (!inGroup) return [];
    const seen = new Set<string>();
    const active = snap?.activeRuns ?? (snap?.run ? [snap.run] : []);
    return active.flatMap((run) => {
      if (!run.botId || seen.has(run.botId) || !isActiveStatus(run.status)) return [];
      const member = snap?.members?.find((candidate) => candidate.botId === run.botId);
      if (!member) return [];
      seen.add(run.botId);
      return [{ ...member, status: run.status }];
    });
  }, [inGroup, snap?.activeRuns, snap?.members, snap?.run]);
  // A bot waiting on the user (an ask card, a computer takeover) can still be stopped, but its
  // card is the state: no typing dots under it.
  const workingGroupBots = activeGroupBots.filter((bot) => isRunWorking(bot.status));

  const speakFinishedReplyRef = useAutoSpeakReply({
    botId,
    inGroup,
    currentBot,
    snap,
    showingSaved,
  });

  const agentSkills: AgentSkillCatalogEntry[] =
    useScreenQuery(rpcQuery("agentSkills/list"), { onFocus: false, onForeground: false }).data ??
    noAgentSkills;

  const scroll = useThreadListScroll({
    history,
    threadKey,
    botId,
    groupId,
    anchor: headerClearance.anchor,
    visibleBottomInset: bottomInset,
    latestRowKey: latestThreadRowKey(
      latestMessage?.id ?? null,
      feedback.unsentSends.map((attempt) => attempt.clientNonce),
      isOwnThreadMessage(latestMessage, userId),
    ),
  });

  useThreadFocus({
    botId,
    readOnly,
    notificationThreadId,
    refreshMentionBots: inGroup ? refreshMentionRoster : refreshMentionBots,
    markReadIfVisible,
    speakFinishedReplyRef,
  });

  const handleMentionRequested = useCallback(() => {
    onMentionRequested();
    if (!inGroup) void refreshMentionGroups();
  }, [inGroup, onMentionRequested, refreshMentionGroups]);

  const { isCurrentTarget, refresh, applyMessageJump, showLatest } = useThreadSync({
    sideThreadId,
    history,
    scroll,
    botId,
    chatThreadId,
    groupId,
    messageId,
    readOnly,
    foreground,
    focused,
    sessionEpoch,
    userId,
    activeBotId,
    activeGroupId,
    readVisibleTarget,
    setExpandedPeerMarkers,
    setError: setFetchError,
    onRefreshed: feedback.refreshed,
    refreshMentionBots,
    markReadIfVisible,
  });

  const paging = useThreadPaging({
    sideThreadId,
    history,
    scroll,
    botId,
    groupId,
    visibleMessages,
    anchor: headerClearance.anchor,
    setError,
    showLatest,
  });

  const sideChats = useSideChats(
    !inGroup && !sideThreadId && !readOnly ? botId : undefined,
    visibleMessages,
  );
  const composer = useThreadSend({
    chainReplyId: chain?.replyId,
    startSideChat: sideChats.start,
    sideThreadId,
    botId,
    groupId,
    readOnly,
    threadKey: sideThreadId ?? threadKey,
    history,
    scroll,
    feedback,
    attachments,
    mentionBotsRef,
    activeBotId,
    activeGroupId,
    isCurrentTarget,
    refresh,
    showLatest,
    markCaughtUp,
    // The voice hook below owns bot switching; a send only switches after this render.
    openBotChat: (target, ring) => openBotChat(target, ring),
    shownThreadIdRef,
  });
  const { replyTarget, replyToMessage, replyQuotes, quoteTarget, setQuoteTarget } = composer;
  // A reply tapped on one of this chat's pages, full screen, lands in the composer unsent.
  useFocusEffect(composer.receivePageReply);
  useIncomingShareImport({
    attachments,
    composerRef: composer.composerRef,
    focused,
    readOnly,
    threadKey,
    uploadConfig,
  });

  const openBot = useCallback(
    (id: string, botName: string) =>
      router.push({ pathname: "/thread", params: { botId: id, name: botName } }),
    [router],
  );

  const openComputer = useCallback(
    (id: string, botName: string) =>
      router.push({ pathname: "/computer", params: { botId: id, name: botName } }),
    [router],
  );

  const speak = useSpeakMessages({
    visibleMessages,
    botId,
    members: snap?.members,
    displayName,
    mentionBots,
  });

  const { startVoiceCall, openBotChat } = useThreadVoiceCall({
    botId,
    readOnly,
    displayName,
    mentionBots,
    mentionBotsRef,
    shownThreadIdRef,
    activeBotId,
  });

  const {
    runError,
    normalizedRunError,
    runErrorAction,
    expiringSignIn,
    retry,
    detailsOpen,
    setDetailsOpen,
  } = useThreadRunError(snap?.run, { botId, sideThreadId, groupId, userId, isCurrentTarget });

  // Event actions read the latest committed screen state without invalidating settled rows.
  const openMessage = useCallback(
    (messageId: string, words?: string) => {
      if (chainId) router.setParams({ chainId: undefined });
      return applyMessageJump({ botId, groupId, messageId, words });
    },
    [applyMessageJump, botId, chainId, groupId, router],
  );
  const jump = useCallback(
    (id: string) => {
      setError(null);
      openMessage(id).catch((err: unknown) =>
        setFetchError(errorText(err, t`Could not open message`)),
      );
    },
    [openMessage],
  );
  const pins = useThreadPins({
    target: groupId ? { groupId } : { botId, sideThreadId },
    enabled: Boolean(botId || groupId),
    focused,
    readOnly,
    jump,
  });
  const cart = useThreadCart({
    target: groupId ? { groupId } : { botId, sideThreadId },
    expectedThreadId:
      snap && (groupId ? snap.groupId === groupId : botId && snap.botId === botId)
        ? snap.threadId
        : undefined,
    focused: focused && foreground,
    readOnly,
    checkoutComposer: showingSaved || selection.ids ? undefined : composer.checkoutComposer,
  });

  const [finding, setFinding] = useState(false);
  const openFind = useCallback(() => {
    // The bar covers the microphone too.
    composer.composerRef.current?.stopDictation();
    setFinding(true);
  }, []);
  const closeFind = useCallback(() => setFinding(false), []);
  // The bar covers the message box, so a reply or an attachment gives the box back.
  useEffect(closeFind, [
    threadKey,
    replyTarget?.id,
    replyQuotes.length,
    attachments.activePendingAttachments.length,
  ]);
  // A thread's id may arrive after its chat is open; a second one is the bot's other chat.
  const findThreadId = useRef(shownThreadId);
  useEffect(() => {
    if (findThreadId.current) closeFind();
    findThreadId.current = shownThreadId;
  }, [shownThreadId]);
  const emptied = snap?.messages.length === 0;
  useEffect(() => {
    if (emptied) closeFind();
  }, [emptied]);

  const headerOptions = useThreadHeader({
    threadId: shownThreadId,
    botId,
    groupId,
    inGroup,
    readOnly,
    displayName: sideThreadId ? t`Side chat` : displayName,
    titleBot,
    titleName,
    groupMembers,
    currentBotStatus,
    canManageAccess: currentBot?.canManageAccess,
    composingBots,
    pinnedPages: pins.pages,
    onFind: readOnly || sideThreadId || selection.ids ? undefined : openFind,
    onShowPins: pins.show,
    onShowCart: cart.show,
    cartCount: cart.count,
    onCleared: history.clear,
  });

  const retryRefresh = useSave({
    save: () => refresh(),
    onFailed: (err) => setFetchError(errorText(err)),
  });
  const replyPage = useSave({
    save: (messageId: string, send) =>
      send("threads/createReplyPage", {
        ...(groupId ? { groupId } : { botId, sideThreadId }),
        messageId,
      }),
    onSaved: ({ pageId }) => router.push({ pathname: "/page-share", params: { pageId } }),
    onFailed: (error) => Alert.alert(t`Could not create page`, errorText(error, t`Try again.`)),
  });
  const skipImage = useSave<{ messageId: string; artifactId: string }>({
    save: (input, send) =>
      send("threads/skipImage", { ...(groupId ? { groupId } : { botId, sideThreadId }), ...input }),
    onFailed: (error) => Alert.alert(imageSkipFailedLabel(), errorText(error, t`Try again.`)),
  });
  const rowActions = useLatestRowActions({
    viewReplies: chain
      ? undefined
      : (id) =>
          router.push({
            pathname: "/thread",
            params: {
              botId,
              groupId,
              name,
              threadId,
              sideThreadId,
              readOnly: readOnlyParam,
              chainId: id,
            },
          }),
    sharePage: (id, hasChart) =>
      Alert.alert(t`Create a private page?`, replyPageDescription(hasChart), [
        { text: t`Cancel`, style: "cancel" },
        { text: t`Create page`, onPress: () => replyPage.run(id) },
      ]),
    skipImage: skipImage.run,
    helperToggle: scroll.helperToggle,
    reply: replyToMessage,
    quote: setQuoteTarget,
    select: setSelectableText,
    startSelection: selection.start,
    toggleSelection: selection.toggle,
    speak,
    react: composer.react,
    markUnread: markUnreadFrom,
    answer: composer.answer,
    openBot,
    openComputer,
    // A chat attachment opens the version it was sent with, not the newest.
    previewFile: (artifactId) =>
      router.push({ pathname: "/artifact", params: { artifactId, exact: "1" } }),
    previewImage: (target, gallery, messageId) =>
      router.push({
        pathname: "/image",
        params: {
          artifactId: target.artifactId,
          name: target.name,
          mimeType: target.mimeType,
          ...(groupId ? { groupId } : { botId }),
          // Where the picture is shown, which a markup of it is sent back to.
          ...(shownThreadId ? { threadId: shownThreadId } : {}),
          ...(messageId ? { messageId } : {}),
          ...(gallery
            ? {
                gallery: JSON.stringify(
                  gallery.map(({ artifactId: id, name, mimeType }) => ({ id, name, mimeType })),
                ),
              }
            : {}),
        },
      }),
    jump,
    setPin: pins.set,
    dismissChoice: transcript.dismissChoice,
    openPeerChat: (peer) => {
      if (!botId) return;
      const other = mentionBots.find((bot) => bot.id === peer.peerBotId);
      router.push({
        pathname: "/peer-chat",
        params: {
          botId,
          botName: displayName,
          botColor: currentBot && resolvePersonaColorDef(botId, currentBot.color).hex,
          peerBotColor: other && resolvePersonaColorDef(other.id, other.color).hex,
          ...peer,
        },
      });
    },
    layout: scroll.layoutJumpRow,
  });

  const { liveItems, renderMessageRow, renderItem, listExtraData } = useThreadRows({
    receipts: sideChats.receipts,
    snap,
    userId,
    transcript,
    rowActions,
    pinnedIds: pins.ids,
    botId,
    groupId,
    inGroup,
    readOnly,
    onCall,
    displayName,
    mentionBots,
    currentBot,
    currentBotStatus,
    userBubble,
    columnWidth,
    readSeq: readBoundary?.visit === readVisit.current.visit ? readBoundary.seq : null,
    markedUnreadMessageId,
    highlightedMessageId: scroll.highlightedMessageId,
    selectedIds: selection.ids,
  });

  const workingBots =
    !inGroup &&
    titleBot &&
    isRunWorking(currentBotStatus) &&
    (!hasLiveProgress || Boolean(retryLabel))
      ? [
          {
            id: titleBot.id,
            name: titleBot.name,
            color: titleBot.color,
            avatarSet: titleBot.avatarSet,
            status: currentBotStatus,
          },
        ]
      : inGroup
        ? workingGroupBots.map((bot) => ({
            id: bot.botId,
            name: bot.name,
            color: bot.color,
            avatarSet: bot.avatarSet,
            status: bot.status,
          }))
        : [];
  const workingFooter = (
    <ThreadWorkingFooter
      bots={workingBots.map((bot) => ({
        ...bot,
        composing: composingBots.split(",").includes(bot.id),
      }))}
      atBottom={!scroll.state.detached}
      label={activityLine ?? workingFallback(snap?.messages ?? [], workingRoutine)}
    />
  );

  const loadEarlierControl =
    (chain ?? snap)?.olderCursor != null ? (
      <LoadEarlierButton
        loading={chain?.loadingOlder ?? paging.loadingOlder}
        onPress={() => void (chain ? chain.onLoadOlder() : paging.loadOlderMessages())}
      />
    ) : null;

  const failedSendBubbles = feedback.unsentSends.map((attempt) => (
    <FailedSendBubble
      key={attempt.clientNonce}
      attempt={attempt}
      needsModel={needsModel}
      onRetry={readOnly ? undefined : () => composer.retry(attempt)}
      onDelete={() => feedback.discard(attempt)}
      userBubble={userBubble}
    />
  ));

  // Fetch failures stay visible at either paging edge; provider recovery belongs to the live end.
  const visibleRunError = liveEndRunError(normalizedRunError, scroll.pinnedNewerCursor);
  const visibleRetry = visibleRunError && !readOnly ? retry : null;
  const visibleExpiringSignIn =
    !visibleRunError && !scroll.pinnedNewerCursor && !readOnly ? expiringSignIn : null;
  const errorNotice = visibleRunError ? (
    <ThreadErrorNotice
      error={null}
      summary={visibleRunError.summary}
      resetAt={visibleRunError.kind === "rate" ? undefined : visibleRunError.resetAt}
      onDetails={() => setDetailsOpen(true)}
      action={runErrorAction}
      retry={visibleRetry}
    />
  ) : visibleExpiringSignIn ? (
    <ThreadErrorNotice
      error={null}
      summary={visibleExpiringSignIn.summary}
      action={{ label: t`Sign in again`, onPress: visibleExpiringSignIn.open }}
      onDismiss={visibleExpiringSignIn.dismiss}
    />
  ) : null;

  return (
    <ThreadCartContext value={cart.context}>
      <Animated.View style={[{ flex: 1, backgroundColor: tokens.background }, keyboardPadding]}>
        <Stack.Screen
          options={
            sideThreadId
              ? {
                  title: chain ? t`Thread` : t`Side chat`,
                  headerRight: () => null,
                  headerBackVisible: true,
                }
              : headerOptions
          }
        />
        {/* The keyboard's padding shrinks this, so the floating composer rides above it. */}
        <View style={{ flex: 1 }}>
          <ThreadColumnLayoutContext.Provider value={columnLayout}>
            <ComposerOfferContext value={composer.offerText}>
              <NewestPageCards.Provider value={newestPages}>
                <ThreadMessageList
                  scroll={scroll}
                  pinnedListHandlers={paging.pinnedListHandlers}
                  threadKey={threadKey}
                  headerClearance={headerClearance}
                  bottomInset={bottomInset}
                  columnPadding={columnPadding}
                  visibleMessages={visibleMessages}
                  liveItems={liveItems}
                  renderItem={renderItem}
                  renderMessageRow={renderMessageRow}
                  extraData={listExtraData}
                  loadEarlierControl={loadEarlierControl}
                  failedSendBubbles={failedSendBubbles}
                  errorNotice={errorNotice}
                  workingFooter={workingFooter}
                  loadingNewer={paging.loadingNewer}
                  showLatest={showLatest}
                />
              </NewestPageCards.Provider>
            </ComposerOfferContext>
          </ThreadColumnLayoutContext.Provider>
          {headerHeight > 0 ? (
            // Ends halfway down the floating header's 44pt pills.
            <ThreadEdgeFade
              edge="top"
              style={{ height: headerHeight - THREAD_HEADER_PILL_BOTTOM_INSET - 22 }}
            />
          ) : null}
          {/* Shrinks (the suggestion lists scroll) so the input and Send stay above the keyboard. */}
          <ThreadComposerDock
            hidden={readOnly}
            keyboardProgress={keyboard.progress}
            columnPadding={columnPadding}
            notice={
              <ThreadFetchErrorNotice
                error={error}
                showingSaved={showingSaved && errorFromFetch}
                retry={
                  errorFromFetch && (showingSaved || !snap)
                    ? { onPress: () => retryRefresh.run(), busy: retryRefresh.pending }
                    : undefined
                }
              />
            }
            onHeight={setDockHeight}
            replyTarget={replyTarget}
            authorOf={(message) =>
              messageAuthorName(
                message ?? {},
                userId,
                (replyBotId) =>
                  botDisplayName(snap?.members, mentionBots, replyBotId) ?? displayName,
                { you: t`You`, bot: t`Bot` },
              )
            }
            replyQuotes={replyQuotes}
            onRemoveQuote={composer.removeQuote}
            onCommentQuote={composer.setQuoteComment}
            threadTarget={artifactTarget}
            onDismissReply={() => replyToMessage(null)}
            attachmentNotice={attachments.attachmentNotice}
            attachments={attachments.activePendingAttachments}
            selectionBar={
              selection.ids || finding ? (
                <>
                  {selection.ids ? (
                    <SelectionBar
                      count={selection.count}
                      onCancel={selection.cancel}
                      onCopy={() => void selection.copy()}
                    />
                  ) : null}
                  {finding ? (
                    // Stays mounted while messages are chosen, so its word and place are kept.
                    <View style={{ display: selection.ids ? "none" : "flex" }}>
                      <ThreadFindBar
                        botId={botId}
                        groupId={groupId}
                        focused={focused && !selection.ids}
                        onJump={openMessage}
                        onClose={closeFind}
                      />
                    </View>
                  ) : null}
                </>
              ) : undefined
            }
            onRemoveAttachment={(id) =>
              attachments.setPendingAttachments((current) =>
                current.filter((item) => item.id !== id),
              )
            }
          >
            <ThreadComposer
              key={shownThreadId ? `${threadKey}:${shownThreadId}` : threadKey}
              ref={composer.composerRef}
              draftScope={draftScope}
              agentSkills={agentSkills}
              composerMentionTargets={composerMentionTargets}
              onMentionRequested={handleMentionRequested}
              composerPrompt={composerPrompt}
              replyTargetId={replyTarget?.id}
              replyQuotes={replyQuotes.map(({ message, text, comment }) => ({
                messageId: message.id,
                text,
                ...(comment ? { comment } : {}),
              }))}
              attachmentIds={attachments.activePendingAttachments.map(
                (attachment) => attachment.id,
              )}
              botId={sideThreadId ? undefined : botId}
              onCall={call !== null}
              // Until the bot's chat is known, a send could land in a chat a mode switch replaced.
              sending={attachments.shareImporting || Boolean(botId && !shownThreadId)}
              styles={styles}
              attachActions={attachments.attachActions}
              attachFrom={attachments.attachFrom}
              send={composer.send}
              startVoiceCall={startVoiceCall}
              allowSideChat={Boolean(sideChats.start)}
              onSlashAction={composer.runSlashAction}
              onEmptied={composer.composerEmptied}
              onTextAdded={closeFind}
              model={composerModel}
            />
          </ThreadComposerDock>
        </View>
        {selectableText !== null ? (
          <SelectTextSheet text={selectableText} onClose={() => setSelectableText(null)} />
        ) : null}
        <RunErrorSheet
          details={detailsOpen ? runError : null}
          summary={normalizedRunError?.summary}
          onClose={() => setDetailsOpen(false)}
          action={runErrorAction}
          retry={visibleRetry}
        />
        {quoteTarget ? (
          <QuoteSheet
            message={quoteTarget}
            onCancel={() => setQuoteTarget(null)}
            quotes={replyQuotes}
            onQuote={(excerpt, comment) => {
              composer.addQuote(quoteTarget, excerpt, comment);
              setQuoteTarget(null);
            }}
          />
        ) : null}
      </Animated.View>
    </ThreadCartContext>
  );
}
