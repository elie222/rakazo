import { I18nProvider } from "@lingui/react";
import { useLingui } from "@lingui/react/macro";
import type { LinkFavicons } from "@rakazo/chat-ui/native";
import {
  CodeCopyButtonContext,
  LinkFaviconsContext,
  MarkdownLinkPromptProvider,
  MermaidDiagramContext,
  RemoteImagesContext,
} from "@rakazo/chat-ui/native";
import { SplitReplyBubblesContext } from "@rakazo/chat-ui/reply-bubbles";
import { analyticsScreen } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  DarkTheme,
  DefaultTheme,
  Stack,
  ThemeProvider,
  useGlobalSearchParams,
  usePathname,
  useRouter,
  useSegments,
} from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AppState,
  I18nManager,
  LogBox,
  Platform,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import type { SharedValue } from "react-native-reanimated";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BotDeletionProgress } from "../components/bots/bot-deletion-progress";
import { CallCard } from "../components/calls/CallCard";
import { CallKeyboardFrame } from "../components/calls/call-keyboard-frame";
import { IncomingCall } from "../components/calls/IncomingCall";
import { VoicePlayerBar } from "../components/calls/voice-player-bar";
import { ComputerUpdateProgress } from "../components/computers/computer-update-progress";
import { CodeCopyButton } from "../components/messages/code-copy-button";
import { MermaidDiagram } from "../components/messages/mermaid-diagram";
import { MessageMenuHost } from "../components/messages/message-action-menu";
import { MessageActionSheetHost } from "../components/messages/message-action-sheet-host";
import { floatingHeaderOptions, glassHeaderOptions } from "../components/native/glass-title";
import { NativeSymbol } from "../components/native/native-symbol";

if (process.env.EXPO_PUBLIC_HIDE_LOGBOX === "1") LogBox.ignoreAllLogs();

import { chatRouteHeader } from "../components/thread/header/chat-route-header";
import { AppErrorBoundary } from "../components/ui/app-error-boundary";
import {
  currentApiBase,
  rpc,
  selectedSpaceId,
  subscribeAiConsentGranted,
  subscribeApiBase,
  subscribeSessionRejected,
  subscribeSpaceSelection,
} from "../lib/api/api";
import { loadApiBase, subscribeConfirmedSpaceSwitch } from "../lib/api/api-server";
import { installClientUpdates, watchForegroundUpdates } from "../lib/api/client-update";
import { registerAccountCacheInvalidator } from "../lib/api/server-sessions";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  loadSessionToken,
  registerSessionDiskCache,
  sessionOnlyInMemory,
  snapshotSessionToken,
  subscribeSessionGeneration,
} from "../lib/api/session";
import { untilSessionReadable } from "../lib/api/session-readable";
import { loadAppearancePreference, mobileTokens } from "../lib/appearance/appearance";
import { capTextScaling } from "../lib/appearance/text-scale";
import { replaceWithSignIn } from "../lib/auth/auth-routing";
import { AccessGate, AppAccess, useAppAccess } from "../lib/billing/access-gate";
import { useReferral } from "../lib/billing/referral";
import { AvatarScreenFocus } from "../lib/bots/avatar-life";
import { CallKeyboardContext } from "../lib/calls/call-keyboard-context";
import { useCallActive } from "../lib/calls/call-session";
import { startIncomingCalls } from "../lib/calls/incoming-calls";
import { loadComposerEnterToSendPreference } from "../lib/composer/composer-enter-to-send-preference";
import { loadComposerModelPickerPreference } from "../lib/composer/composer-model-picker-preference";
import { useDeviceRuntime } from "../lib/devices/device-runtime";
import { bootstrapI18n, i18n, refreshDeviceDateFormat } from "../lib/i18n/i18n";
import { registerInboxCacheDiskAdapter } from "../lib/inbox/inbox-cache";
import {
  clearAllCachedAccountInboxes,
  forgetCachedAccountInbox,
  forgetCachedServerInboxes,
  hydrateParkedAccountInbox,
  preloadStartupInbox,
  writeCachedAccountInbox,
} from "../lib/inbox/inbox-cache-disk";
import { clearLastBot } from "../lib/inbox/last-bot";
import { invalidateHomeBotsForSpace, publishHomeBots } from "../lib/inbox/publish-home-bots";
import { clearSavedChats } from "../lib/inbox/saved-chats";
import { ThreadDockHeightContext } from "../lib/layout/content-bottom-inset";
import { InboxBesideContext } from "../lib/layout/side-insets";
import {
  chooseInboxWidth,
  closesSplitPane,
  inboxPaneWidthDuringDrag,
  loadInboxWidth,
  useSplitView,
} from "../lib/layout/split-view";
import { loadLinkFavicon } from "../lib/messages/link-favicons";
import { OpenPageContext } from "../lib/messages/message-mentions";
import { loadHapticsPreference } from "../lib/native/haptics";
import { native, useMobileTokens, useResolvedAppearance } from "../lib/native/native";
import { useNavigatorMounted } from "../lib/navigation/navigator-mounted";
import { forgetOpenChat, loadOpenChat, useOpenChatRestore } from "../lib/navigation/open-chat";
import { clearAppBadge } from "../lib/notifications/app-badge";
import {
  configureForegroundNotifications,
  resumeLiveNotifications,
} from "../lib/notifications/live-notifications";
import { useNotificationResponses } from "../lib/notifications/open-notification";
import { invalidateWatchChat } from "../lib/notifications/watch-chat";
import { startWorkActivities } from "../lib/notifications/work-activity";
import { clearPageWidgets } from "../lib/pages/page-widget";
import { subscribeAppState } from "../lib/platform/app-foreground";
import { analyticsAppVersion } from "../lib/platform/app-version";
import { setMobileMonitoringScreen } from "../lib/platform/monitoring";
import {
  completeMobileStartup,
  markMobileStartupMounted,
  trackMobileStartup,
} from "../lib/platform/startup";
import {
  getCachedRemoteImagesEnabled,
  loadRemoteImagesPreference,
  subscribeRemoteImages,
} from "../lib/preferences/remote-images-preference";
import { loadResponseStreamingPreference } from "../lib/preferences/response-streaming";
import { splitReplyBubbles, useSplitReplyBubbles } from "../lib/preferences/split-reply-bubbles";
import {
  clearQueries,
  queryClient,
  resetRpcQueries,
  retryUnreachableQueries,
} from "../lib/query/query";
import { clearSavedReads, keepSavedReads } from "../lib/query/saved-reads";
import {
  loadTrustedLinkSites,
  trustLinkSite,
  useOpenLinksWithoutPrompt,
  useTrustedLinkSites,
} from "../lib/settings/trusted-link-sites";
import { startUnsentSends } from "../lib/thread/send/unsent-sends";
import { InboxPane } from "./index";

// Before anything renders: text grows with the iOS text size only up to a fixed maximum.
capTextScaling();
configureForegroundNotifications();
registerSessionDiskCache(clearSavedChats);
registerAccountCacheInvalidator({
  forgetAccount: forgetCachedAccountInbox,
  forgetServer: forgetCachedServerInboxes,
  clearAll: clearAllCachedAccountInboxes,
});
registerInboxCacheDiskAdapter({
  writeAccount: writeCachedAccountInbox,
  hydrateParked: hydrateParkedAccountInbox,
});
registerSessionDiskCache(() => publishHomeBots(null));
registerSessionDiskCache(clearPageWidgets);
registerSessionDiskCache(clearQueries);
keepSavedReads(queryClient);
retryUnreachableQueries();
registerSessionDiskCache(clearSavedReads);
subscribeAiConsentGranted(() => void resetRpcQueries("aiConsent/status"));
registerSessionDiskCache((sameAccount) => {
  if (!sameAccount) return Promise.all([clearLastBot(), forgetOpenChat()]).then(() => undefined);
});
installClientUpdates(analyticsAppVersion());
registerSessionDiskCache(() => void clearAppBadge());
// Keep the splash up until the saved appearance applies, so the first frame isn't in the OS scheme.
void SplashScreen.preventAutoHideAsync().catch(() => undefined);

const DIVIDER_GRAB_WIDTH = 24;
// Critically-damped spring matching iOS split-view sidebar motion without overshoot.
const SIDEBAR_SPRING = { damping: 34, stiffness: 340, mass: 0.9 };
// Screens that take the whole window even when it is wide enough for the chat list beside them.
const FULL_WINDOW_ROUTES = new Set([
  "/sign-in",
  "/server",
  "/pair",
  "/image",
  "/computer",
  "/share",
]);

function SinglePaneFrame({ children }: { children: ReactNode }) {
  const tokens = useMobileTokens();
  const access = useAppAccess();
  return (
    <View style={{ flex: 1, backgroundColor: tokens.background }}>
      <AppAccess.Provider value={access}>
        <InboxBesideContext.Provider value={false}>{children}</InboxBesideContext.Provider>
      </AppAccess.Provider>
    </View>
  );
}

/** On a wide window the chat list stays on the left and the stack shows the open chat beside it. */
function SplitFrame({ children }: { children: ReactNode }) {
  const splitView = useSplitView();
  if (!splitView.split) return <SinglePaneFrame>{children}</SinglePaneFrame>;
  return <WideSplitFrame splitView={splitView}>{children}</WideSplitFrame>;
}

function WideSplitFrame({
  splitView,
  children,
}: {
  splitView: ReturnType<typeof useSplitView>;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const segments = useSegments();
  const router = useRouter();
  const params = useGlobalSearchParams();
  const routeKey = JSON.stringify([pathname, params]);
  const paneSpace = useRef<string | null>(null);
  // Capture the space when any route opens, including another entity on the same route.
  useEffect(() => {
    paneSpace.current = pathname === "/" ? null : selectedSpaceId();
  }, [routeKey]);
  const { split, inboxShown, inboxWidth, foldGap, foldActive, windowWidth, edgeInset } = splitView;
  const tokens = useMobileTokens();
  // iOS presents settings as a sheet over the window; Android pushes them as a page, which
  // takes the whole window rather than sitting beside the chat list.
  const settingsPage = Platform.OS !== "ios" && segments[0] === "(settings)";
  const access = useAppAccess();
  const canShowInbox =
    access.state === "allowed" && split && !FULL_WINDOW_ROUTES.has(pathname) && !settingsPage;
  const showsInbox = canShowInbox && inboxShown;
  // Dragging resizes the list natively; the width is kept when the finger lifts.
  const paneWidth = useSharedValue(inboxWidth);
  const openProgress = useSharedValue(showsInbox ? 1 : 0);
  const dragStart = useRef(inboxWidth);
  const prevCanShow = useRef(canShowInbox);
  useEffect(() => {
    paneWidth.value = inboxWidth;
  }, [inboxWidth, paneWidth]);
  useEffect(() => {
    const target = showsInbox ? 1 : 0;
    if (prevCanShow.current !== canShowInbox) {
      prevCanShow.current = canShowInbox;
      openProgress.value = target;
      return;
    }
    openProgress.value = withSpring(target, SIDEBAR_SPRING);
  }, [canShowInbox, openProgress, showsInbox]);
  const rtl = I18nManager.isRTL;
  const resize = Gesture.Pan()
    .enabled(showsInbox && !foldActive)
    .runOnJS(true)
    .activeOffsetX([-4, 4])
    .onStart(() => {
      dragStart.current = paneWidth.value;
    })
    .onUpdate((event) => {
      paneWidth.value = inboxPaneWidthDuringDrag(
        windowWidth,
        dragStart.current,
        event.translationX,
        rtl,
        edgeInset,
      );
    })
    .onEnd((_event, success) => {
      if (success) chooseInboxWidth(paneWidth.value);
    });
  const paneClipStyle = useAnimatedStyle(() => ({
    width: paneWidth.value * openProgress.value,
    overflow: "hidden",
  }));
  const paneContentStyle = useAnimatedStyle(() => ({
    flex: 1,
    width: paneWidth.value,
    transform: [{ translateX: (openProgress.value - 1) * paneWidth.value * (rtl ? -1 : 1) }],
  }));
  const handleStyle = useAnimatedStyle(() => {
    const edge = paneWidth.value * openProgress.value - DIVIDER_GRAB_WIDTH / 2;
    return {
      ...(rtl ? { right: edge } : { left: edge }),
      opacity: openProgress.value,
    };
  });
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: tokens.background }}>
      {canShowInbox ? (
        <Animated.View
          pointerEvents={showsInbox ? "auto" : "none"}
          accessibilityElementsHidden={!showsInbox}
          importantForAccessibility={showsInbox ? "yes" : "no-hide-descendants"}
          style={paneClipStyle}
        >
          <Animated.View style={paneContentStyle}>
            <InboxPane
              visible={showsInbox}
              onSelectSpace={(spaceId) => {
                if (closesSplitPane(pathname, paneSpace.current, spaceId)) {
                  router.dismissTo("/");
                }
              }}
            />
          </Animated.View>
        </Animated.View>
      ) : null}
      {/* Keeps its place among the children so the navigation stack survives folding. */}
      <View style={{ flex: 1, marginLeft: showsInbox ? foldGap : 0 }}>
        <AppAccess.Provider value={access}>
          <InboxBesideContext.Provider value={showsInbox}>{children}</InboxBesideContext.Provider>
        </AppAccess.Provider>
      </View>
      {canShowInbox && !foldActive ? (
        <GestureDetector gesture={resize}>
          {/* The divider line resizes the list: drawn last, with a grab area wider than the line
              over both panes, so it is easy to grab without a handle on show. */}
          <Animated.View
            accessible={false}
            collapsable={false}
            pointerEvents={showsInbox ? "auto" : "none"}
            style={[
              {
                position: "absolute",
                top: 0,
                bottom: 0,
                width: DIVIDER_GRAB_WIDTH,
                alignItems: "center",
                backgroundColor: "transparent",
              },
              handleStyle,
            ]}
          >
            <View
              style={{ flex: 1, width: StyleSheet.hairlineWidth, backgroundColor: tokens.border }}
            />
          </Animated.View>
        </GestureDetector>
      ) : null}
    </View>
  );
}

function LinkGlobe() {
  const tokens = useMobileTokens();
  return (
    <NativeSymbol ios="globe" android="globe-outline" size={16} color={tokens.mutedForeground} />
  );
}

function ChatContentProviders({
  loadRemoteImages,
  threadDockHeight,
  children,
}: {
  loadRemoteImages: boolean;
  threadDockHeight: SharedValue<number>;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const endpoint = useSyncExternalStore(subscribeApiBase, currentApiBase, currentApiBase);
  const splitReplies = useSplitReplyBubbles();
  const linkFavicons = useMemo<LinkFavicons>(
    () => ({ endpoint, load: (origin) => loadLinkFavicon(origin, endpoint), globe: <LinkGlobe /> }),
    [endpoint],
  );
  const session = useSyncExternalStore(subscribeSessionGeneration, currentReadySessionGeneration);
  const trustedSites = useTrustedLinkSites();
  const openAllLinks = useOpenLinksWithoutPrompt();
  const router = useRouter();
  const openPage = useCallback(
    (pageId: string) => router.push({ pathname: "/page", params: { pageId } }),
    [router],
  );
  const linkPromptCopy = useMemo(
    () => ({
      title: t`Open external link?`,
      cancel: t`Cancel`,
      open: t`Open`,
      alwaysOpen: (site: string) => t`Always open ${site}`,
    }),
    [t],
  );
  useEffect(() => {
    void loadTrustedLinkSites().catch(() => undefined);
  }, [endpoint, session]);
  return (
    <MarkdownLinkPromptProvider
      appOrigin={endpoint}
      copy={linkPromptCopy}
      trustedSites={openAllLinks ? "all" : trustedSites}
      trustSite={trustLinkSite}
    >
      <RemoteImagesContext.Provider value={loadRemoteImages}>
        <LinkFaviconsContext.Provider value={linkFavicons}>
          <MermaidDiagramContext.Provider value={MermaidDiagram}>
            <CodeCopyButtonContext.Provider value={CodeCopyButton}>
              <ThreadDockHeightContext.Provider value={threadDockHeight}>
                <OpenPageContext.Provider value={openPage}>
                  <SplitReplyBubblesContext.Provider value={splitReplies}>
                    {children}
                  </SplitReplyBubblesContext.Provider>
                </OpenPageContext.Provider>
              </ThreadDockHeightContext.Provider>
            </CodeCopyButtonContext.Provider>
          </MermaidDiagramContext.Provider>
        </LinkFaviconsContext.Provider>
      </RemoteImagesContext.Provider>
    </MarkdownLinkPromptProvider>
  );
}

/** Keeps route-change analytics and monitoring out of LayoutContent so navigation does not re-render the root stack. */
function ScreenAnalyticsObserver({ ready }: { ready: boolean }) {
  const pathname = usePathname();
  const screen = analyticsScreen(pathname);
  const monitoringScreen = pathname === "/share" ? "share" : screen;
  useEffect(() => setMobileMonitoringScreen(monitoringScreen), [monitoringScreen]);
  useEffect(() => {
    const surface = Platform.OS;
    if (!ready || !screen || (surface !== "ios" && surface !== "android")) return;
    let active = true;
    void loadSessionToken()
      .then((token) => {
        if (active && token)
          return rpc("analytics/screen", { screen, surface }, { skipSpaceAuthRecovery: true });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [ready, screen]);
  return null;
}

/** Isolates pathname and safe-area inset updates to the bottom media tray. */
function BottomMediaTray({
  bottomControlsHeight,
  backgroundColor,
}: {
  bottomControlsHeight: SharedValue<number>;
  backgroundColor: string;
}) {
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  const floatingCall =
    Platform.OS === "ios" && (pathname === "/thread" || pathname === "/group-thread");
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      onLayout={({ nativeEvent }) => {
        bottomControlsHeight.value = nativeEvent.layout.height;
      }}
      style={{
        flexGrow: 0,
        flexShrink: 1,
        maxHeight: "50%",
        backgroundColor,
      }}
    >
      {!floatingCall ? <CallCard /> : null}
      <VoicePlayerBar style={{ marginTop: 8, marginBottom: insets.bottom + 8 }} />
    </ScrollView>
  );
}

export const unstable_settings = { anchor: "index" };

function LayoutContent() {
  const bottomControlsHeight = useSharedValue(0);
  const threadDockHeight = useSharedValue(0);
  const call = useCallActive();
  const { t } = useLingui();
  // Beside the list a chat swaps in place, the way it does when picked from a sidebar.
  const { split, inboxHidden, foldActive } = useSplitView();
  const canInvite = Boolean(useReferral());
  const router = useRouter();
  const chatAnimation = split ? "none" : undefined;
  const [ready, setReady] = useState(false);
  useNavigatorMounted(ready);
  useOpenChatRestore(ready);
  useNotificationResponses(ready);
  useDeviceRuntime();
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let active = true;
    const unsubscribeSwitch = subscribeConfirmedSpaceSwitch(() =>
      invalidateHomeBotsForSpace(selectedSpaceId()),
    );
    let previousSpace = selectedSpaceId();
    const unsubscribeSpace = subscribeSpaceSelection(() => {
      const space = selectedSpaceId();
      // Recovery can drop an inaccessible space without committing a replacement.
      if (previousSpace && !space) publishHomeBots(null);
      previousSpace = space;
      invalidateWatchChat("space", space ?? "");
    });
    const unsubscribe = subscribeSessionGeneration(() => {
      invalidateWatchChat("sessionUnavailable");
      const generation = currentSessionGeneration();
      if (generation !== currentReadySessionGeneration()) return;
      void loadSessionToken().then((token) => {
        // The native relay reads durable credentials only. A failed wipe or in-memory fallback
        // must never re-enable an earlier bearer from the iPhone's Keychain.
        if (active && token && generation === currentSessionGeneration() && !sessionOnlyInMemory())
          invalidateWatchChat("sessionReady");
      });
    });
    return () => {
      active = false;
      unsubscribe();
      unsubscribeSpace();
      unsubscribeSwitch();
    };
  }, []);
  const callSession = useSyncExternalStore(
    subscribeSessionGeneration,
    currentReadySessionGeneration,
  );
  useEffect(() => {
    if (!ready) return;
    return startIncomingCalls();
  }, [ready, callSession]);
  const [appearanceReady, setAppearanceReady] = useState(false);
  const resolved = useResolvedAppearance();
  const loadRemoteImages = useSyncExternalStore(
    subscribeRemoteImages,
    getCachedRemoteImagesEnabled,
    () => false,
  );
  const navigationTheme = useMemo(() => {
    const tokens = mobileTokens();
    const base = resolved === "dark" ? DarkTheme : DefaultTheme;
    return {
      ...base,
      dark: resolved === "dark",
      colors: {
        ...base.colors,
        background: tokens.background,
        card: tokens.background,
        text: tokens.foreground,
        border: tokens.border,
        primary: tokens.primary,
        notification: tokens.foreground,
      },
    };
  }, [resolved]);

  useEffect(() => {
    if (appearanceReady && ready)
      void SplashScreen.hideAsync()
        .then(completeMobileStartup)
        .catch(() => undefined);
  }, [appearanceReady, ready]);

  useEffect(() => {
    if (!ready) return;
    // A session revoked or expired on the server ends here, from whichever screen noticed it.
    return subscribeSessionRejected(() => replaceWithSignIn());
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    return startUnsentSends();
  }, [ready]);

  // Only once the saved server is restored: the card's check sends the session to it.
  useEffect(() => {
    if (!ready) return;
    return startWorkActivities();
  }, [ready]);

  useEffect(() => watchForegroundUpdates(), []);

  useEffect(
    () =>
      subscribeAppState((state) => {
        if (state === "active") void refreshDeviceDateFormat();
      }),
    [],
  );

  useEffect(() => {
    markMobileStartupMounted();
    void loadHapticsPreference();
    // Chat-only preferences update subscribers asynchronously and do not need to block the splash.
    bestEffort(
      "load mobile chat startup preferences",
      Promise.all([
        trackMobileStartup("streaming", loadResponseStreamingPreference()),
        trackMobileStartup("splitReplyBubbles", splitReplyBubbles.load()),
        trackMobileStartup("images", loadRemoteImagesPreference()),
        trackMobileStartup("enterToSend", loadComposerEnterToSendPreference()),
        trackMobileStartup("modelPicker", loadComposerModelPickerPreference()),
      ]),
    );
    const appearance = bestEffort(
      "load mobile appearance preference",
      trackMobileStartup("appearance", loadAppearancePreference()).finally(() =>
        setAppearanceReady(true),
      ),
    );
    const inbox = bestEffort(
      "load mobile inbox width",
      trackMobileStartup("inbox", loadInboxWidth()),
    );
    const openChat = bestEffort(
      "load mobile open chat",
      trackMobileStartup("openChat", loadOpenChat()),
    );
    const language = bestEffort(
      "bootstrap mobile language",
      trackMobileStartup("language", bootstrapI18n()),
    );
    const server = bestEffort(
      "load mobile server startup state",
      untilSessionReadable(
        async () => (await snapshotSessionToken()).ok,
        () => AppState.currentState,
        subscribeAppState,
      ).then(() =>
        trackMobileStartup("server", loadApiBase()).then(() =>
          bestEffort(
            "preload local-first inbox cache",
            trackMobileStartup("inboxCache", preloadStartupInbox()),
          ),
        ),
      ),
    );

    void Promise.all([server, appearance, inbox, openChat, language])
      .then(() => {
        // The native poller stores the locale its notification copy uses, so the
        // restart waits for the language to load rather than saving the default.
        // Notification restoration must not keep the native splash visible.
        const generation = currentSessionGeneration();
        void loadSessionToken()
          .then((token) => {
            if (generation !== currentSessionGeneration()) return;
            if (!token || sessionOnlyInMemory()) publishHomeBots(null);
            if (token)
              return resumeLiveNotifications(currentApiBase(), token, selectedSpaceId() ?? "");
          })
          .catch(() => undefined);
      })
      .finally(() => setReady(true));
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: navigationTheme.colors.background }}>
      <KeyboardProvider>
        {ready ? (
          <ChatContentProviders
            loadRemoteImages={loadRemoteImages}
            threadDockHeight={threadDockHeight}
          >
            <ThemeProvider value={navigationTheme}>
              <StatusBar style={resolved === "light" ? "dark" : "light"} />
              <SplitFrame>
                <CallKeyboardContext.Provider value={call}>
                  <CallKeyboardFrame call={call}>
                    <Stack
                      screenLayout={({ navigation, options, children, route }) => (
                        <AvatarScreenFocus navigation={navigation}>
                          <AccessGate route={route.name}>
                            {/* Sheets and modals cover the window, so the chat list is not beside them. */}
                            {options.presentation && options.presentation !== "card" ? (
                              <InboxBesideContext.Provider value={false}>
                                <CallKeyboardContext.Provider
                                  value={Platform.OS === "ios" ? false : call}
                                >
                                  {children}
                                </CallKeyboardContext.Provider>
                              </InboxBesideContext.Provider>
                            ) : (
                              children
                            )}
                          </AccessGate>
                        </AvatarScreenFocus>
                      )}
                      screenOptions={{
                        headerStyle: { backgroundColor: navigationTheme.colors.background },
                        ...floatingHeaderOptions(),
                        headerTintColor: navigationTheme.colors.text,
                        headerShadowVisible: false,
                        headerBackButtonDisplayMode: "minimal",
                        statusBarStyle: resolved === "light" ? "dark" : "light",
                        contentStyle: { backgroundColor: String(native.page) },
                      }}
                    >
                      <Stack.Screen
                        name="index"
                        options={{ headerShown: false, title: "Rakazo" }}
                      />
                      <Stack.Screen
                        name="search"
                        options={{
                          headerShown: false,
                          presentation: Platform.OS === "ios" ? "formSheet" : "card",
                          sheetAllowedDetents: [1],
                          sheetGrabberVisible: false,
                          sheetExpandsWhenScrolledToEdge: false,
                        }}
                      />
                      <Stack.Screen name="share" options={{ headerShown: false }} />
                      <Stack.Screen name="sign-in" options={{ headerShown: false }} />
                      <Stack.Screen
                        name="paywall"
                        options={{
                          headerShown: false,
                          presentation: "fullScreenModal",
                          gestureEnabled: false,
                        }}
                      />
                      <Stack.Screen
                        name="(settings)"
                        options={{
                          headerShown: false,
                          // One stack of settings pages in a native sheet over the screen that opened it.
                          // Android keeps pushed pages: it has no nested stack inside a sheet.
                          presentation: Platform.OS === "ios" ? "modal" : "card",
                          contentStyle: { backgroundColor: native.groupedPage },
                        }}
                      />
                      <Stack.Screen
                        name="server"
                        options={{
                          title: t`Server`,
                          // Android formSheet hides the header Save action.
                          presentation: Platform.OS === "ios" ? "formSheet" : "card",
                          sheetAllowedDetents: [0.6, 1],
                          sheetGrabberVisible: true,
                        }}
                      />
                      <Stack.Screen
                        name="pair"
                        options={{
                          title: t`Pair with computer`,
                          presentation: Platform.OS === "ios" ? "formSheet" : "card",
                          sheetAllowedDetents: [0.6, 1],
                          sheetGrabberVisible: true,
                        }}
                      />
                      <Stack.Screen
                        name="invite"
                        options={{
                          headerShown: false,
                          presentation: "formSheet",
                          sheetAllowedDetents: "fitToContents",
                          sheetGrabberVisible: true,
                        }}
                      />
                      <Stack.Screen
                        name="new-bot"
                        options={{
                          title: t`New bot`,
                          presentation: "modal",
                          gestureEnabled: true,
                          headerBackVisible: false,
                        }}
                      />
                      <Stack.Screen
                        name="new-group"
                        options={{
                          title: t`New group chat`,
                          presentation: "modal",
                          gestureEnabled: true,
                        }}
                      />
                      <Stack.Screen
                        name="new-section"
                        options={{
                          title: t`New section`,
                          presentation: "modal",
                          gestureEnabled: true,
                          headerBackVisible: false,
                        }}
                      />
                      <Stack.Screen
                        name="new-space"
                        options={{
                          title: t`New private space`,
                          presentation: "modal",
                          gestureEnabled: true,
                          headerBackVisible: false,
                        }}
                      />
                      <Stack.Screen
                        name="space-members"
                        options={{
                          title: t`Members`,
                          presentation: "modal",
                          gestureEnabled: true,
                          headerBackVisible: false,
                        }}
                      />
                      <Stack.Screen
                        name="new-organization"
                        options={{
                          headerShown: false,
                          presentation: "formSheet",
                          sheetAllowedDetents: "fitToContents",
                          sheetGrabberVisible: true,
                          contentStyle: { backgroundColor: native.groupedPage },
                        }}
                      />
                      <Stack.Screen name="artifacts" options={glassHeaderOptions(t`Artifacts`)} />
                      <Stack.Screen name="artifact" options={{ title: t`Artifact` }} />
                      <Stack.Screen name="pages" options={glassHeaderOptions(t`Pages`)} />
                      <Stack.Screen name="shared-pages" />
                      <Stack.Screen name="page-review" options={glassHeaderOptions(t`Page`)} />
                      <Stack.Screen
                        name="page"
                        options={{
                          headerShown: Platform.OS === "ios",
                          title: "",
                          // An iPad shows a page as a sheet over the chat; a phone shows it whole.
                          presentation:
                            Platform.OS === "ios" && Platform.isPad
                              ? "pageSheet"
                              : "fullScreenModal",
                        }}
                      />
                      <Stack.Screen
                        name="page-share"
                        options={{
                          title: t`Share`,
                          presentation: "formSheet",
                          sheetAllowedDetents: [0.6, 1],
                          sheetGrabberVisible: true,
                          contentStyle: { backgroundColor: native.groupedPage },
                        }}
                      />
                      <Stack.Screen
                        name="group-thread"
                        options={({ route }) => ({
                          title: t`Group`,
                          animation: chatAnimation,
                          ...chatRouteHeader(
                            route,
                            { split, inboxHidden, foldActive },
                            router,
                            canInvite,
                          ),
                        })}
                      />
                      <Stack.Screen
                        name="group-settings"
                        options={glassHeaderOptions(t`Group settings`)}
                      />
                      <Stack.Screen name="bot-profile" options={glassHeaderOptions(t`Profile`)} />
                      <Stack.Screen name="meetings" options={glassHeaderOptions(t`Meetings`)} />
                      <Stack.Screen
                        name="meeting-calendar"
                        options={glassHeaderOptions(t`Auto-join`)}
                      />
                      <Stack.Screen
                        name="meeting-transcript"
                        options={glassHeaderOptions(t`Transcript`)}
                      />
                      <Stack.Screen
                        name="bot-settings"
                        options={glassHeaderOptions(t`Chat settings`)}
                      />
                      <Stack.Screen name="bot-model" options={glassHeaderOptions(t`Model`)} />
                      <Stack.Screen
                        name="chat-model"
                        options={{
                          ...glassHeaderOptions(t`Model`),
                          presentation: Platform.OS === "ios" ? "formSheet" : "card",
                          sheetAllowedDetents: [0.6, 1],
                          sheetGrabberVisible: true,
                        }}
                      />
                      <Stack.Screen
                        name="thread"
                        options={({ route }) => ({
                          title: t`Thread`,
                          animation: chatAnimation,
                          ...chatRouteHeader(
                            route,
                            { split, inboxHidden, foldActive },
                            router,
                            canInvite,
                          ),
                        })}
                      />
                      <Stack.Screen name="routines" options={glassHeaderOptions(t`Routines`)} />
                      <Stack.Screen name="routine" options={glassHeaderOptions(t`Routine`)} />
                      <Stack.Screen
                        name="routine-runs"
                        options={glassHeaderOptions(t`Run history`)}
                      />
                      <Stack.Screen
                        name="dashboard/index"
                        options={glassHeaderOptions(t`Dashboard`)}
                      />
                      <Stack.Screen name="mail/index" options={glassHeaderOptions(t`Mail`)} />
                      <Stack.Screen
                        name="calendar/index"
                        options={glassHeaderOptions(t`Calendar`)}
                      />
                      <Stack.Screen name="board" options={glassHeaderOptions(t`Tasks`)} />
                      <Stack.Screen
                        name="collections/index"
                        options={glassHeaderOptions(t`Lists`)}
                      />
                      <Stack.Screen name="computer" options={{ title: t`Computer` }} />
                      <Stack.Screen
                        name="image"
                        options={{
                          headerShown: false,
                          presentation: "transparentModal",
                          contentStyle: { backgroundColor: "transparent" },
                          animation: "fade",
                        }}
                      />
                    </Stack>
                    <BottomMediaTray
                      bottomControlsHeight={bottomControlsHeight}
                      backgroundColor={navigationTheme.colors.background}
                    />
                  </CallKeyboardFrame>
                </CallKeyboardContext.Provider>
              </SplitFrame>
              <ScreenAnalyticsObserver ready={ready} />
              <BotDeletionProgress bottomControlsHeight={bottomControlsHeight} />
              <ComputerUpdateProgress />
              <MessageMenuHost />
              <MessageActionSheetHost />
              <IncomingCall />
            </ThemeProvider>
          </ChatContentProviders>
        ) : (
          <View style={{ flex: 1, backgroundColor: String(native.page) }} />
        )}
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

export default function Layout() {
  return (
    <I18nProvider i18n={i18n}>
      <AppErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <LayoutContent />
        </QueryClientProvider>
      </AppErrorBoundary>
    </I18nProvider>
  );
}
