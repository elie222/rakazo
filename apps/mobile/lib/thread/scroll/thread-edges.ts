import { Platform } from "react-native";
import { sideStatusColumn } from "../../layout/adaptive-layout";
import { THREAD_COLUMN_GUTTER } from "../../messages/message-presentation";

// Inversion can spread a side edge's tint across the entire message list.
export const threadScrollEdgeEffects = {
  top: "hidden",
  bottom: "hidden",
  left: "hidden",
  right: "hidden",
} as const;

export type ThreadColumnPadding = { paddingStart: number; paddingEnd: number };

/**
 * Column padding for messages and the composer. Insets are physical (a cutout's side);
 * start and end are logical, so in RTL the start edge takes the right inset.
 */
export function threadColumnPadding(
  columnInsets: { left: number; right: number },
  rtl: boolean,
): ThreadColumnPadding {
  return {
    paddingStart: THREAD_COLUMN_GUTTER + (rtl ? columnInsets.right : columnInsets.left),
    paddingEnd: THREAD_COLUMN_GUTTER + (rtl ? columnInsets.left : columnInsets.right),
  };
}

/**
 * Rail-side padding for the centered chat title pill when iOS places a vertical status/navigation
 * rail along one edge (such as the iPhone Duo outer display). Content and composer add
 * `THREAD_COLUMN_GUTTER` inside the safe area on both sides, while UINavigationBar applies its
 * leading margin only on the bezel side and stops at the rail edge on the other, shifting
 * `titleView` toward the rail by half a gutter. Padding the rail side by `THREAD_COLUMN_GUTTER`
 * re-centers the pill on the chat column without clipping or losing hit-test area.
 */
export function threadHeaderSidePadding(
  insets: { top: number; left: number; right: number },
  {
    platform = Platform.OS,
    besideInbox = false,
    rtl = false,
  }: { platform?: string; besideInbox?: boolean; rtl?: boolean } = {},
): { paddingStart?: number; paddingEnd?: number } {
  if (platform !== "ios") return {};
  const left = besideInbox && !rtl ? 0 : insets.left;
  const right = besideInbox && rtl ? 0 : insets.right;
  if (!sideStatusColumn({ top: insets.top, left, right })) return {};
  const railOnStart = rtl ? right > 0 : left > 0;
  return railOnStart
    ? { paddingStart: THREAD_COLUMN_GUTTER }
    : { paddingEnd: THREAD_COLUMN_GUTTER };
}

// The pill bottoms sit 10pt above the native header bottom; content rests 14pt below them.
export const THREAD_HEADER_PILL_BOTTOM_INSET = 10;
const THREAD_HEADER_CONTENT_GAP = 14;

export function threadHeaderClearance(headerHeight: number) {
  if (headerHeight <= 0) return { padding: 8, anchor: 24, minHeight: 0 };
  const padding = headerHeight - THREAD_HEADER_PILL_BOTTOM_INSET + THREAD_HEADER_CONTENT_GAP;
  return { padding, anchor: padding + 20, minHeight: padding };
}

export function threadHeaderFloats() {
  return Platform.OS === "ios";
}

export function threadEdgeOptions() {
  const floatingHeader = threadHeaderFloats();
  return {
    headerTransparent: floatingHeader,
    ...(floatingHeader
      ? { headerStyle: { backgroundColor: "transparent" }, headerShadowVisible: false }
      : {}),
    scrollEdgeEffects: threadScrollEdgeEffects,
  };
}
