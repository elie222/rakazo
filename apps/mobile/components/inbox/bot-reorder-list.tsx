import { useLingui } from "@lingui/react/macro";
import { typeScale } from "@rakazo/ui-tokens";
import { useCallback, useEffect, useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import type { SharedValue } from "react-native-reanimated";
import Animated, {
  Easing,
  ReduceMotion,
  scrollTo,
  useAnimatedRef,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import type { ReorderEntry } from "../../lib/inbox/bot-reorder";
import { buildReorderEntries, reorderBoundsForIndex } from "../../lib/inbox/bot-reorder";
import type { InboxSpace } from "../../lib/inbox/inbox-spaces";
import { hapticImpact, hapticSelection } from "../../lib/native/haptics";
import { native, useThemedStyles } from "../../lib/native/native";
import { BotAvatar } from "../bots/bot-avatar";
import { NativeSymbol } from "../native/native-symbol";
import { FALLBACK_COLOR } from "./inbox-rows";
import { inboxListPadding } from "./inbox-styles";

const SPACE_HEADING_HEIGHT = 40;
const GROUP_HEADING_HEIGHT = 34;
const BOT_ROW_HEIGHT = 60;
const AUTO_SCROLL_EDGE = 72;
const AUTO_SCROLL_MAX_PX_PER_FRAME = 10;
const SHIFT_TIMING = {
  duration: 160,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

function entryHeight(entry: ReorderEntry): number {
  if (entry.kind === "space-heading") return SPACE_HEADING_HEIGHT;
  if (entry.kind === "group-heading") return GROUP_HEADING_HEIGHT;
  return BOT_ROW_HEIGHT;
}

/**
 * Edit-mode list for reordering bots and moving them between sections without conflicting with
 * normal scrolling, swipe actions, or the long-press context menu.
 */
export function BotReorderList({
  spaces,
  now,
  columnInsets,
  topBar,
  bottomBar,
  onReorder,
}: {
  spaces: readonly InboxSpace[];
  now: number;
  columnInsets: { left: number; right: number };
  topBar: number;
  bottomBar: number;
  onReorder: (entries: readonly ReorderEntry[], fromIndex: number, toIndex: number) => void;
}) {
  const styles = useThemedStyles(createReorderStyles);
  const appearance = resolveMobileAppearance();
  const entries = useMemo(() => buildReorderEntries(spaces, now), [spaces, now]);
  const [dragging, setDragging] = useState(false);

  const offsets = useMemo(() => {
    const tops: number[] = [];
    let y = 0;
    for (const entry of entries) {
      tops.push(y);
      y += entryHeight(entry);
    }
    return tops;
  }, [entries]);

  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const scrollOffsetY = useSharedValue(0);
  const dragStartScrollY = useSharedValue(0);
  const viewportHeight = useSharedValue(0);
  const contentHeight = useSharedValue(0);

  const activeIndex = useSharedValue(-1);
  const hoverIndex = useSharedValue(-1);
  const dragY = useSharedValue(0);
  const rawTranslationY = useSharedValue(0);
  const activeMinIndex = useSharedValue(0);
  const activeMaxIndex = useSharedValue(0);
  const offsetsShared = useSharedValue<number[]>(offsets);
  const heightsShared = useSharedValue<number[]>(entries.map(entryHeight));

  useEffect(() => {
    offsetsShared.value = offsets;
    heightsShared.value = entries.map(entryHeight);
  }, [entries, heightsShared, offsets, offsetsShared]);

  // Auto-scroll when the dragged row nears the top or bottom edge of the viewport so touch drags
  // can reach off-screen sections in tall spaces.
  useFrameCallback(() => {
    const active = activeIndex.value;
    if (active < 0) return;
    const vh = viewportHeight.value;
    const ch = contentHeight.value;
    if (vh <= 0 || ch <= vh) return;

    const tops = offsetsShared.value;
    const itemHeights = heightsShared.value;
    const originTop = tops[active] ?? 0;
    const visualCenterY =
      topBar + originTop + BOT_ROW_HEIGHT / 2 + dragY.value - scrollOffsetY.value;

    let delta = 0;
    if (visualCenterY < AUTO_SCROLL_EDGE && scrollOffsetY.value > 0) {
      const ratio = Math.min(1, (AUTO_SCROLL_EDGE - visualCenterY) / AUTO_SCROLL_EDGE);
      delta = -Math.max(2, ratio * AUTO_SCROLL_MAX_PX_PER_FRAME);
    } else if (visualCenterY > vh - AUTO_SCROLL_EDGE && scrollOffsetY.value < ch - vh) {
      const ratio = Math.min(1, (visualCenterY - (vh - AUTO_SCROLL_EDGE)) / AUTO_SCROLL_EDGE);
      delta = Math.max(2, ratio * AUTO_SCROLL_MAX_PX_PER_FRAME);
    }
    if (delta === 0) return;

    const maxScroll = Math.max(0, ch - vh);
    const nextScroll = Math.max(0, Math.min(maxScroll, scrollOffsetY.value + delta));
    if (nextScroll === scrollOffsetY.value) return;

    scrollOffsetY.value = nextScroll;
    scrollTo(scrollRef, 0, nextScroll, false);

    const minIdx = activeMinIndex.value;
    const maxIdx = activeMaxIndex.value;
    const minTop = tops[minIdx] ?? originTop;
    const maxTop = tops[maxIdx] ?? originTop;
    const totalY = rawTranslationY.value + (nextScroll - dragStartScrollY.value);
    const clampedY = Math.max(minTop - originTop, Math.min(maxTop - originTop, totalY));
    dragY.value = clampedY;

    const centerY = originTop + BOT_ROW_HEIGHT / 2 + clampedY;
    let target = minIdx;
    for (let i = minIdx; i <= maxIdx; i++) {
      const top = tops[i] ?? 0;
      const height = itemHeights[i] ?? BOT_ROW_HEIGHT;
      if (centerY >= top + height / 2) {
        target = i;
      }
    }
    if (target !== hoverIndex.value) {
      hoverIndex.value = target;
      scheduleOnRN(hapticSelection);
    }
  });

  const handleDrop = useCallback(
    (fromIndex: number, toIndex: number) => {
      setDragging(false);
      onReorder(entries, fromIndex, toIndex);
    },
    [entries, onReorder],
  );

  const startDrag = useCallback(() => {
    setDragging(true);
    hapticImpact();
  }, []);

  const cancelDrag = useCallback(() => {
    setDragging(false);
  }, []);

  return (
    <Animated.ScrollView
      ref={scrollRef}
      style={styles.list}
      scrollEnabled={!dragging}
      scrollEventThrottle={16}
      onScroll={(event) => {
        scrollOffsetY.value = event.nativeEvent.contentOffset.y;
      }}
      onLayout={(event) => {
        viewportHeight.value = event.nativeEvent.layout.height;
      }}
      onContentSizeChange={(_, height) => {
        contentHeight.value = height;
      }}
      contentInsetAdjustmentBehavior="automatic"
      indicatorStyle={appearance === "dark" ? "white" : "black"}
      contentContainerStyle={inboxListPadding(columnInsets, topBar, bottomBar)}
    >
      {entries.map((entry, index) => (
        <ReorderRow
          key={entry.key}
          entry={entry}
          index={index}
          entries={entries}
          activeIndex={activeIndex}
          hoverIndex={hoverIndex}
          dragY={dragY}
          rawTranslationY={rawTranslationY}
          activeMinIndex={activeMinIndex}
          activeMaxIndex={activeMaxIndex}
          scrollOffsetY={scrollOffsetY}
          dragStartScrollY={dragStartScrollY}
          offsets={offsetsShared}
          heights={heightsShared}
          onStartDrag={startDrag}
          onDrop={handleDrop}
          onCancelDrag={cancelDrag}
        />
      ))}
    </Animated.ScrollView>
  );
}

function ReorderRow({
  entry,
  index,
  entries,
  activeIndex,
  hoverIndex,
  dragY,
  rawTranslationY,
  activeMinIndex,
  activeMaxIndex,
  scrollOffsetY,
  dragStartScrollY,
  offsets,
  heights,
  onStartDrag,
  onDrop,
  onCancelDrag,
}: {
  entry: ReorderEntry;
  index: number;
  entries: readonly ReorderEntry[];
  activeIndex: SharedValue<number>;
  hoverIndex: SharedValue<number>;
  dragY: SharedValue<number>;
  rawTranslationY: SharedValue<number>;
  activeMinIndex: SharedValue<number>;
  activeMaxIndex: SharedValue<number>;
  scrollOffsetY: SharedValue<number>;
  dragStartScrollY: SharedValue<number>;
  offsets: SharedValue<number[]>;
  heights: SharedValue<number[]>;
  onStartDrag: () => void;
  onDrop: (fromIndex: number, toIndex: number) => void;
  onCancelDrag: () => void;
}) {
  const styles = useThemedStyles(createReorderStyles);
  const { t } = useLingui();
  const bounds = useMemo(
    () => (entry.kind === "bot" ? reorderBoundsForIndex(entries, index) : null),
    [entries, entry.kind, index],
  );
  const canDrag = bounds !== null && bounds.minIndex < bounds.maxIndex;
  const minIndex = bounds?.minIndex ?? index;
  const maxIndex = bounds?.maxIndex ?? index;

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(canDrag)
        .activeOffsetY([-4, 4])
        .onStart(() => {
          activeIndex.value = index;
          hoverIndex.value = index;
          activeMinIndex.value = minIndex;
          activeMaxIndex.value = maxIndex;
          dragStartScrollY.value = scrollOffsetY.value;
          rawTranslationY.value = 0;
          dragY.value = 0;
          scheduleOnRN(onStartDrag);
        })
        .onUpdate((event) => {
          rawTranslationY.value = event.translationY;
          const tops = offsets.value;
          const itemHeights = heights.value;
          const originTop = tops[index] ?? 0;
          const minTop = tops[minIndex] ?? originTop;
          const maxTop = tops[maxIndex] ?? originTop;
          const totalY = event.translationY + (scrollOffsetY.value - dragStartScrollY.value);
          const clampedY = Math.max(minTop - originTop, Math.min(maxTop - originTop, totalY));
          dragY.value = clampedY;

          const centerY = originTop + BOT_ROW_HEIGHT / 2 + clampedY;
          let target = minIndex;
          for (let i = minIndex; i <= maxIndex; i++) {
            const top = tops[i] ?? 0;
            const height = itemHeights[i] ?? BOT_ROW_HEIGHT;
            if (centerY >= top + height / 2) {
              target = i;
            }
          }
          if (target !== hoverIndex.value) {
            hoverIndex.value = target;
            scheduleOnRN(hapticSelection);
          }
        })
        .onEnd((_, success) => {
          const from = activeIndex.value;
          const to = hoverIndex.value;
          activeIndex.value = -1;
          hoverIndex.value = -1;
          rawTranslationY.value = 0;
          dragY.value = 0;
          if (success && from >= 0 && to >= 0 && from !== to) {
            scheduleOnRN(onDrop, from, to);
          } else {
            scheduleOnRN(onCancelDrag);
          }
        })
        .onFinalize((_, success) => {
          if (!success && activeIndex.value === index) {
            activeIndex.value = -1;
            hoverIndex.value = -1;
            rawTranslationY.value = 0;
            dragY.value = 0;
            scheduleOnRN(onCancelDrag);
          }
        }),
    [
      activeIndex,
      activeMaxIndex,
      activeMinIndex,
      canDrag,
      dragStartScrollY,
      dragY,
      heights,
      hoverIndex,
      index,
      maxIndex,
      minIndex,
      offsets,
      onCancelDrag,
      onDrop,
      onStartDrag,
      rawTranslationY,
      scrollOffsetY,
    ],
  );

  const animatedStyle = useAnimatedStyle(() => {
    const active = activeIndex.value;
    const hover = hoverIndex.value;
    if (active === index) {
      return {
        transform: [{ translateY: dragY.value }, { scale: withTiming(1.02, SHIFT_TIMING) }],
        zIndex: 100,
        opacity: 0.96,
      };
    }
    let shift = 0;
    if (active >= 0 && hover >= 0) {
      if (active < hover && index > active && index <= hover) {
        shift = -BOT_ROW_HEIGHT;
      } else if (active > hover && index >= hover && index < active) {
        shift = BOT_ROW_HEIGHT;
      }
    }
    return {
      transform: [{ translateY: withTiming(shift, SHIFT_TIMING) }, { scale: 1 }],
      zIndex: 0,
      opacity: 1,
    };
  }, [index]);

  if (entry.kind === "space-heading") {
    return (
      <Animated.View style={[styles.spaceHeading, animatedStyle]}>
        <Text style={styles.spaceHeadingText} numberOfLines={1}>
          {entry.title}
        </Text>
      </Animated.View>
    );
  }

  if (entry.kind === "group-heading") {
    return (
      <Animated.View style={[styles.groupHeading, animatedStyle]}>
        <Text style={styles.groupHeadingText} numberOfLines={1}>
          {entry.title}
        </Text>
      </Animated.View>
    );
  }

  const accessibilityActions: { name: string; label: string }[] = [];
  if (canDrag && index > minIndex) {
    accessibilityActions.push({ name: "moveUp", label: t`Move up` });
  }
  if (canDrag && index < maxIndex) {
    accessibilityActions.push({ name: "moveDown", label: t`Move down` });
  }

  return (
    <Animated.View
      testID={`reorder-bot-${entry.bot.id}`}
      accessible
      accessibilityLabel={entry.bot.name}
      accessibilityActions={accessibilityActions.length > 0 ? accessibilityActions : undefined}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "moveUp" && index > minIndex) {
          onDrop(index, index - 1);
        } else if (event.nativeEvent.actionName === "moveDown" && index < maxIndex) {
          onDrop(index, index + 1);
        }
      }}
      style={[styles.botRow, animatedStyle]}
    >
      <BotAvatar
        color={entry.bot.color || FALLBACK_COLOR}
        avatarSet={entry.bot.avatarSet}
        identity={entry.bot.id}
        size={40}
      />
      <Text style={styles.botName} numberOfLines={1} ellipsizeMode="tail">
        {entry.bot.name}
      </Text>
      {canDrag ? (
        <GestureDetector gesture={pan}>
          <View
            testID={`reorder-handle-${entry.bot.id}`}
            accessibilityElementsHidden
            style={styles.handle}
          >
            <NativeSymbol
              ios="line.3.horizontal"
              android="reorder-three-outline"
              size={20}
              color={native.tertiaryLabel}
            />
          </View>
        </GestureDetector>
      ) : null}
    </Animated.View>
  );
}

function createReorderStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    list: {
      flex: 1,
    },
    spaceHeading: {
      height: SPACE_HEADING_HEIGHT,
      justifyContent: "flex-end",
      paddingHorizontal: 16,
      paddingBottom: 6,
    },
    spaceHeadingText: {
      color: native.label,
      ...typeScale.body,
      fontWeight: "600",
    },
    groupHeading: {
      height: GROUP_HEADING_HEIGHT,
      justifyContent: "flex-end",
      paddingHorizontal: 16,
      paddingBottom: 4,
    },
    groupHeadingText: {
      color: native.secondaryLabel,
      ...typeScale.caption,
      fontWeight: "600",
    },
    botRow: {
      height: BOT_ROW_HEIGHT,
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingLeft: 16,
      paddingRight: 4,
      backgroundColor: native.page,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: tokens.border,
    },
    botName: {
      flex: 1,
      color: native.label,
      ...typeScale.body,
      fontWeight: "500",
    },
    handle: {
      width: 48,
      height: BOT_ROW_HEIGHT,
      alignItems: "center",
      justifyContent: "center",
    },
  });
}
