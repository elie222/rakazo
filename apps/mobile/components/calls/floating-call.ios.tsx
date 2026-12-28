import { Button, Host, Image } from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  buttonBorderShape,
  buttonStyle,
  controlSize,
  frame,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import { useLingui } from "@lingui/react/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import { resolvePersonaColorDef } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { useKeepAwake } from "expo-keep-awake";
import { useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import type { ComponentProps, ComponentRef } from "react";
import { useEffect, useMemo, useRef } from "react";
import {
  Animated,
  Keyboard,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { CallEndedNotice } from "../../lib/calls/call-session";
import {
  hangUp,
  toggleMute,
  toggleTranscript,
  useCallEndedNotice,
  useCallSession,
} from "../../lib/calls/call-session";
import type { CallState } from "../../lib/calls/call-state";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { iosAtLeast } from "../../lib/native/native-controls";
import { threadHeaderClearance } from "../../lib/thread/scroll/thread-edges";
import { BotAvatar } from "../bots/bot-avatar";
import { GlassSurface } from "../native/glass-surface";
import { ThreadEdgeFade } from "../thread/thread-edge-fade";
import { SpeechRateButton } from "../voice/speech-rate-button";

export function FloatingCall() {
  const call = useCallSession();
  const ended = useCallEndedNotice();
  if (call) return <CallView key={call.botId} call={call} />;
  return ended ? <EndedCallView ended={ended} /> : null;
}

function EndedCallView({ ended }: { ended: CallEndedNotice }) {
  const top = threadHeaderClearance(useHeaderHeight()).padding;
  const { t } = useLingui();
  const colors = useMobileTokens();
  const insets = useSafeAreaInsets();
  return (
    <View
      pointerEvents="none"
      style={[
        styles.position,
        {
          top,
          left: insets.left + 16,
          right: insets.right + 16,
        },
      ]}
    >
      <GlassSurface
        style={styles.bar}
        fallbackStyle={{ borderRadius: 40, backgroundColor: colors.glassFill }}
      >
        <View style={styles.identity}>
          <BotAvatar
            color={ended.botColor}
            avatarSet={ended.botAvatarSet}
            identity={ended.botId}
            size={36}
          />
          <Text
            accessibilityLiveRegion="polite"
            adjustsFontSizeToFit
            numberOfLines={1}
            style={[styles.status, { color: colors.foreground }]}
          >
            {t`Call ended`}
          </Text>
        </View>
      </GlassSurface>
    </View>
  );
}

function Control({
  label,
  icon,
  onPress,
  red = false,
  selected = false,
}: {
  label: string;
  icon: ComponentProps<typeof Image>["systemName"];
  onPress: () => void;
  red?: boolean;
  selected?: boolean;
}) {
  const scheme = useResolvedAppearance();
  const colors = useMobileTokens();
  const filled = red || selected;
  const glass = iosAtLeast(26);
  return (
    <Host colorScheme={scheme} ignoreSafeArea="container" style={styles.control}>
      <Button
        onPress={onPress}
        modifiers={[
          buttonStyle(
            glass
              ? filled
                ? "glassProminent"
                : "glass"
              : filled
                ? "borderedProminent"
                : "bordered",
          ),
          buttonBorderShape("circle"),
          controlSize("large"),

          tint(red ? colors.destructiveFill : colors.foreground),
          accessibilityLabel(label),
        ]}
      >
        <Image systemName={icon} size={19} modifiers={[frame({ width: 16, height: 16 })]} />
      </Button>
    </Host>
  );
}

function Signal({ call }: { call: CallState }) {
  const reduced = useReducedMotion();
  const bars = useRef(
    [9, 17, 25, 14, 21, 12, 7].map((height) => ({ height, scale: new Animated.Value(1) })),
  ).current;
  const active = !reduced && !call.muted && call.phase !== "thinking";
  useEffect(() => {
    if (!active) {
      for (const bar of bars) bar.scale.setValue(0.45);
      return;
    }
    const duration = call.phase === "speaking" ? 280 : 550;
    const loops = bars.map(({ scale }, i) =>
      Animated.loop(
        Animated.sequence([
          Animated.timing(scale, {
            toValue: 0.28,
            duration: duration + i * 29,
            useNativeDriver: true,
          }),
          Animated.timing(scale, {
            toValue: 1,
            duration: duration + i * 29,
            useNativeDriver: true,
          }),
        ]),
      ),
    );
    for (const loop of loops) loop.start();
    return () => {
      for (const loop of loops) loop.stop();
    };
  }, [active, call.phase, bars]);
  const color = resolvePersonaColorDef(call.botId, call.botColor).hex;
  return (
    <View style={styles.signal} accessibilityElementsHidden>
      {bars.map(({ height, scale }) => (
        <Animated.View
          key={height}
          style={{
            width: 4,
            borderRadius: 2,
            height,
            backgroundColor: color,
            transform: [{ scaleY: scale }],
          }}
        />
      ))}
    </View>
  );
}

function Duration({ start }: { start: number }) {
  const colors = useMobileTokens();
  const now = useNow(1000);
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return (
    <Text style={[styles.timer, { color: colors.mutedForeground }]}>
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </Text>
  );
}

function Transcript({ call }: { call: CallState }) {
  const colors = useMobileTokens();
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const follow = useRef(true);
  const pending =
    call.heard && call.heard !== call.exchanges.findLast((x) => x.role === "user")?.text
      ? call.heard
      : "";
  const caption =
    call.caption && call.caption !== call.exchanges.findLast((x) => x.role === "bot")?.text
      ? call.caption
      : "";
  return (
    <View style={styles.reading}>
      <ScrollView
        ref={list}
        contentContainerStyle={styles.lines}
        showsVerticalScrollIndicator={false}
        onScrollBeginDrag={() => {
          follow.current = false;
        }}
        onScrollEndDrag={({ nativeEvent: e }) => {
          follow.current =
            e.contentSize.height - e.contentOffset.y - e.layoutMeasurement.height < 40;
        }}
        onMomentumScrollEnd={({ nativeEvent: e }) => {
          follow.current =
            e.contentSize.height - e.contentOffset.y - e.layoutMeasurement.height < 40;
        }}
        onContentSizeChange={() => {
          if (follow.current) list.current?.scrollToEnd({ animated: false });
        }}
      >
        {call.exchanges.map(({ role, text }, index) => (
          <Text
            selectable
            key={`${role}-${index + 1}`}
            style={[
              styles.line,
              role === "user"
                ? { alignSelf: "flex-end", textAlign: "right", color: colors.mutedForeground }
                : { alignSelf: "flex-start", color: colors.foreground },
            ]}
          >
            {text}
          </Text>
        ))}
        {pending ? (
          <Text
            style={[
              styles.line,
              { alignSelf: "flex-end", textAlign: "right", color: colors.mutedForeground },
            ]}
          >
            {pending}
          </Text>
        ) : null}
        {caption ? (
          <Text style={[styles.line, { color: colors.foreground }]}>{caption}</Text>
        ) : null}
      </ScrollView>
      <ThreadEdgeFade edge="top" style={{ height: 46 }} />
    </View>
  );
}

function expand() {
  Keyboard.dismiss();
  toggleTranscript();
}

function CallView({ call }: { call: CallState }) {
  const top = threadHeaderClearance(useHeaderHeight()).padding;
  useKeepAwake("rakazo-call");
  const { t } = useLingui();
  const colors = useMobileTokens();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const reduced = useReducedMotion();

  const drag = useRef(new Animated.Value(0)).current;
  const pan = useMemo(() => {
    const reset = () =>
      Animated.spring(drag, { toValue: 0, useNativeDriver: true, overshootClamping: true }).start();
    return PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => g.dy > 5 && g.dy > Math.abs(g.dx),
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => drag.stopAnimation(),
      onPanResponderMove: (_, g) => {
        if (!reduced) drag.setValue(Math.max(0, Math.min(88, g.dy)));
      },
      onPanResponderRelease: (_, g) => {
        reset();
        if (g.dy > 16 || (g.dy > 5 && g.vy > 0.45) || (Math.abs(g.dy) < 5 && Math.abs(g.dx) < 5))
          expand();
      },
      onPanResponderTerminate: reset,
    });
  }, [drag, reduced]);
  const settings = (
    <Control
      label={t`Settings`}
      icon="gearshape"
      onPress={() => {
        if (call.transcriptOpen) toggleTranscript();
        router.push("/voice");
      }}
    />
  );
  const mic = (
    <Control
      label={call.muted ? t`Unmute` : t`Mute`}
      icon={call.muted ? "mic.slash.fill" : "mic"}
      selected={call.muted}
      onPress={toggleMute}
    />
  );
  const end = <Control label={t`Hang up`} icon="phone.down.fill" red onPress={hangUp} />;
  const status = call.reconnecting
    ? t`Reconnecting…`
    : call.muted
      ? t`Muted`
      : call.phase === "thinking"
        ? t`Thinking…`
        : "";
  const notice =
    call.phase === "listening" &&
    call.caption &&
    call.caption !== call.exchanges.findLast((x) => x.role === "bot")?.text
      ? call.caption
      : "";
  return (
    <>
      <Animated.View
        pointerEvents="box-none"
        {...pan.panHandlers}
        style={[
          styles.position,
          {
            top,
            left: insets.left + 16,
            right: insets.right + 16,
            transform: [{ translateY: drag }],
          },
        ]}
      >
        <GlassSurface
          style={styles.bar}
          fallbackStyle={{ borderRadius: 40, backgroundColor: colors.glassFill }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t`Transcript`}
            onPress={expand}
            style={styles.identity}
          >
            <BotAvatar
              color={call.botColor}
              avatarSet={call.botAvatarSet}
              identity={call.botId}
              size={36}
              motion="live"
            />
            {status ? (
              <Text
                adjustsFontSizeToFit
                numberOfLines={1}
                style={[styles.status, { color: colors.foreground }]}
              >
                {status}
              </Text>
            ) : (
              <Signal call={call} />
            )}
          </Pressable>
          {settings}
          {mic}
          {end}
        </GlassSurface>
        <View style={styles.grip} {...pan.panHandlers} onStartShouldSetResponder={() => true}>
          <View
            pointerEvents="none"
            style={[styles.handle, { backgroundColor: colors.mutedForeground }]}
          />
        </View>
        {notice ? (
          <Pressable
            onPress={expand}
            style={[styles.notice, { backgroundColor: colors.background }]}
          >
            <Text numberOfLines={2} style={{ color: colors.foreground }}>
              {notice}
            </Text>
          </Pressable>
        ) : null}
      </Animated.View>
      {call.transcriptOpen ? (
        <Modal
          visible
          presentationStyle="fullScreen"
          animationType={reduced ? "none" : "fade"}
          onRequestClose={toggleTranscript}
        >
          <View
            style={[
              styles.full,
              {
                backgroundColor: colors.background,
                paddingTop: insets.top + 8,
                paddingLeft: insets.left + 16,
                paddingRight: insets.right + 16,
                paddingBottom: insets.bottom + 14,
              },
            ]}
          >
            <View style={styles.header}>
              <Control label={t`Hide transcript`} icon="chevron.up" onPress={toggleTranscript} />
              <Signal call={call} />
              <SpeechRateButton color={colors.foreground} borderColor={colors.border} />
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                toggleTranscript();
                router.push({
                  pathname: "/thread",
                  params: { botId: call.botId, name: call.botName },
                });
              }}
            >
              <Text numberOfLines={1} style={[styles.title, { color: colors.foreground }]}>
                {call.botName}
              </Text>
            </Pressable>
            {status ? (
              <Text style={[styles.timer, { color: colors.mutedForeground }]}>{status}</Text>
            ) : (
              <Duration start={call.startedAt} />
            )}
            <Transcript call={call} />
            <View style={styles.footer}>
              {mic}
              {settings}
              <View style={{ flex: 1 }} />
              {end}
            </View>
          </View>
        </Modal>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  position: { position: "absolute", alignItems: "center" },
  bar: {
    width: "100%",
    maxWidth: 394,
    height: 76,
    paddingHorizontal: 15,
    paddingBottom: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  control: { width: 46, height: 46 },
  identity: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    height: "100%",
    paddingLeft: 3,
  },
  signal: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    flexShrink: 1,
    flexGrow: 1,
  },
  status: { ...typeScale.caption, flex: 1, textAlign: "center" },
  grip: {
    position: "absolute",
    top: 58,
    width: 126,
    height: 32,
    alignItems: "center",
    paddingTop: 8,
  },
  handle: {
    width: 46,
    height: 4,
    borderRadius: 2,
    opacity: 0.55,
  },
  notice: { marginTop: 6, padding: 10, borderRadius: 16 },
  full: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  title: { ...typeScale.title, textAlign: "center", marginTop: 18 },
  timer: { ...typeScale.body, fontVariant: ["tabular-nums"], textAlign: "center", marginTop: 6 },
  reading: { flex: 1, marginTop: 12, width: "100%", maxWidth: 640, alignSelf: "center" },
  lines: {
    paddingTop: 42,
    paddingHorizontal: 12,
    paddingBottom: 22,
    gap: 22,
    flexGrow: 1,
    justifyContent: "flex-end",
  },
  line: { ...typeScale.body, lineHeight: 25, maxWidth: "90%", writingDirection: "auto" },
  footer: { flexDirection: "row", gap: 12, alignItems: "center", paddingTop: 12 },
});
