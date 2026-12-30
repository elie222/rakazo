export type ChatEdgeSwipeAction = "none" | "open_bot_list" | "open_bot_settings";

export interface ChatEdgeSwipeInput {
  startX: number;
  dx: number;
  dy: number;
  screenWidth: number;
  insideHorizontalScroll?: boolean;
  isRtl?: boolean;
  /** Inset reserved for OS system edge-back gestures (px). */
  systemEdgeInsetPx?: number;
  /** Outer width of the app edge-swipe capture band measured from screen edge (px). */
  edgeZoneWidthPx?: number;
  /** Minimum horizontal travel required to trigger navigation (px). */
  minDistancePx?: number;
  /** Minimum |dx| / |dy| ratio so vertical scrolls do not trigger edge navigation. */
  horizontalDominanceRatio?: number;
}

export const DEFAULT_SYSTEM_EDGE_INSET_PX = 20;
export const DEFAULT_EDGE_ZONE_WIDTH_PX = 44;
export const DEFAULT_MIN_SWIPE_DISTANCE_PX = 56;
export const DEFAULT_HORIZONTAL_DOMINANCE_RATIO = 1.5;

/**
 * Classify a horizontal swipe in a mobile bot chat without colliding with OS
 * edge-back gestures or horizontally scrollable blocks (code blocks, tables).
 */
export function resolveChatEdgeSwipe(input: ChatEdgeSwipeInput): ChatEdgeSwipeAction {
  if (input.insideHorizontalScroll) return "none";
  if (input.screenWidth <= 0) return "none";

  const systemInset = input.systemEdgeInsetPx ?? DEFAULT_SYSTEM_EDGE_INSET_PX;
  const edgeWidth = input.edgeZoneWidthPx ?? DEFAULT_EDGE_ZONE_WIDTH_PX;
  const minDistance = input.minDistancePx ?? DEFAULT_MIN_SWIPE_DISTANCE_PX;
  const dominanceRatio = input.horizontalDominanceRatio ?? DEFAULT_HORIZONTAL_DOMINANCE_RATIO;

  const absDx = Math.abs(input.dx);
  const absDy = Math.abs(input.dy);
  if (absDx < minDistance) return "none";
  if (absDy > 0 && absDx < absDy * dominanceRatio) return "none";

  const fromLeftEdge = input.startX >= systemInset && input.startX <= edgeWidth;
  const fromRightEdge =
    input.startX <= input.screenWidth - systemInset &&
    input.startX >= input.screenWidth - edgeWidth;

  if (!fromLeftEdge && !fromRightEdge) return "none";

  const isStartEdge = input.isRtl ? fromRightEdge : fromLeftEdge;
  const isEndEdge = input.isRtl ? fromLeftEdge : fromRightEdge;
  const movingTowardEnd = input.isRtl ? input.dx < 0 : input.dx > 0;
  const movingTowardStart = input.isRtl ? input.dx > 0 : input.dx < 0;

  if (isStartEdge && movingTowardEnd) return "open_bot_list";
  if (isEndEdge && movingTowardStart) return "open_bot_settings";
  return "none";
}
