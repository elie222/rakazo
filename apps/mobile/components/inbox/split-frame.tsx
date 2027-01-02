import { useGlobalSearchParams, usePathname, useRouter, useSegments } from "expo-router";
import type { ComponentType, ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { I18nManager, Platform, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { selectedSpaceId } from "../../lib/api/api";
import { AppAccess, useAppAccess } from "../../lib/billing/access-gate";
import { InboxBesideContext } from "../../lib/layout/side-insets";
import {
  chooseInboxWidth,
  closesSplitPane,
  inboxPaneWidthDuringDrag,
  useSplitView,
} from "../../lib/layout/split-view";
import { useMobileTokens } from "../../lib/native/native";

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

type InboxPaneComponent = ComponentType<{
  visible: boolean;
  onSelectSpace: (spaceId: string) => void;
}>;

/** On a wide window the chat list stays on the left and the stack shows the open chat beside it. */
export function SplitFrame({
  inboxPane,
  children,
}: {
  inboxPane: InboxPaneComponent;
  children: ReactNode;
}) {
  const splitView = useSplitView();
  const tokens = useMobileTokens();
  const access = useAppAccess();
  // Only a wide window reads the route, so the side inbox reports whether it is showing.
  const [inboxShowing, setInboxShowing] = useState(false);
  const showsInbox = splitView.split && inboxShowing;
  // One tree for every width, so folding, rotating or resizing does not remount the screens.
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: tokens.background }}>
      {splitView.split ? (
        <SideInbox
          inboxPane={inboxPane}
          splitView={splitView}
          allowed={access.state === "allowed"}
          onShowingChange={setInboxShowing}
        />
      ) : null}
      <View style={{ flex: 1, marginLeft: showsInbox ? splitView.foldGap : 0 }}>
        <AppAccess.Provider value={access}>
          <InboxBesideContext.Provider value={showsInbox}>{children}</InboxBesideContext.Provider>
        </AppAccess.Provider>
      </View>
    </View>
  );
}

function SideInbox({
  inboxPane: InboxPane,
  splitView,
  allowed,
  onShowingChange,
}: {
  inboxPane: InboxPaneComponent;
  splitView: ReturnType<typeof useSplitView>;
  allowed: boolean;
  onShowingChange: (showing: boolean) => void;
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
  const { inboxShown, inboxWidth, foldActive, windowWidth, edgeInset } = splitView;
  const tokens = useMobileTokens();
  // iOS presents settings as a sheet over the window; Android pushes them as a page, which
  // takes the whole window rather than sitting beside the chat list.
  const settingsPage = Platform.OS !== "ios" && segments[0] === "(settings)";
  const canShowInbox = allowed && !FULL_WINDOW_ROUTES.has(pathname) && !settingsPage;
  const showsInbox = canShowInbox && inboxShown;
  // Before paint, so no frame draws the screens with the wrong insets.
  useLayoutEffect(() => onShowingChange(showsInbox), [showsInbox, onShowingChange]);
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
    <>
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
      {canShowInbox && !foldActive ? (
        <GestureDetector gesture={resize}>
          {/* The divider line resizes the list: drawn over both panes, with a grab area wider
              than the line, so it is easy to grab without a handle on show. */}
          <Animated.View
            accessible={false}
            collapsable={false}
            pointerEvents={showsInbox ? "auto" : "none"}
            style={[
              {
                position: "absolute",
                zIndex: 1,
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
    </>
  );
}
