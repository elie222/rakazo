import { mobileRadius } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useContext } from "react";
import type { StyleProp, ViewProps, ViewStyle } from "react-native";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { threadCardWidth } from "../../lib/messages/message-presentation";
import { native, useMobileTokens } from "../../lib/native/native";
import { ThreadColumnLayoutContext } from "../../lib/thread/scroll/thread-column";

type ThreadCardSizing = "thread" | "constrained" | "fill";
type ThreadCardSurface = "fill" | "card";

type ThreadCardProps = ViewProps & {
  /** `"thread"` uses `threadCardWidth(columnWidth)`, `"constrained"` caps at 576pt, `"fill"` stretches to container width. */
  sizing?: ThreadCardSizing;
  /** `"fill"` uses `native.fill`; `"card"` uses `tokens.card`. */
  surface?: ThreadCardSurface;
  /** Standard card padding (16 horizontal, 14 vertical). Set false for full-bleed sections like OutgoingDraftCard. */
  padded?: boolean;
  /** Adds a hairline border and clips overflowing children. */
  bordered?: boolean;
  gap?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
};

const styles = StyleSheet.create({
  card: {
    borderRadius: mobileRadius.card,
  },
  padded: {
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  constrained: {
    maxWidth: 576,
  },
  fill: {
    width: "100%",
  },
  bordered: {
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
});

/** Canonical horizontal action row inside a `ThreadCard`. */
export function ThreadCardActions({
  style,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return <View style={[styles.actions, style]}>{children}</View>;
}

function ThreadSizedCard({
  children,
  style,
  ...props
}: ViewProps & { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { width: windowWidth } = useWindowDimensions();
  const column = useContext(ThreadColumnLayoutContext);
  return (
    <View
      {...props}
      style={[style, { width: threadCardWidth(column?.columnWidth ?? windowWidth) }]}
    >
      {children}
    </View>
  );
}

/** Shared container for interactive and informational cards rendered inside a thread. */
export function ThreadCard({
  sizing = "constrained",
  surface = "fill",
  padded = true,
  bordered = false,
  gap,
  style,
  children,
  ...props
}: ThreadCardProps) {
  const tokens = useMobileTokens();
  const baseStyle: StyleProp<ViewStyle> = [
    styles.card,
    padded && styles.padded,
    sizing === "constrained" && styles.constrained,
    sizing === "fill" && styles.fill,
    bordered && [styles.bordered, { borderColor: tokens.border }],
    { backgroundColor: surface === "card" ? tokens.card : native.fill },
    gap !== undefined && { gap },
    style,
  ];
  if (sizing === "thread") {
    return (
      <ThreadSizedCard {...props} style={baseStyle}>
        {children}
      </ThreadSizedCard>
    );
  }
  return (
    <View {...props} style={baseStyle}>
      {children}
    </View>
  );
}
