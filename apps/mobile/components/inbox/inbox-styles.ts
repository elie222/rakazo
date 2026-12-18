import { typeScale } from "@rakazo/ui-tokens";
import { StyleSheet } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import { native } from "../../lib/native/native";

export const PINNED_TILE_COLUMNS = 3;
export const PINNED_TILES_PADDING = { horizontal: 8, vertical: 12 };

export function pinnedTileWidth(rowWidth: number) {
  return Math.floor((rowWidth - 2 * PINNED_TILES_PADDING.horizontal) / PINNED_TILE_COLUMNS);
}

export const INBOX_ROW = { padding: 16, gap: 12, avatarSize: 62 };
export const COMPACT_INBOX_ROW = { padding: 12, gap: 10 };
// Drops the Android create menu below the header pill; the trigger's negative margin keeps the layout.
export const CREATE_MENU_GAP = 6;

const INBOX_LIST_PADDING_BOTTOM = 32;
const STATUS_BAR_HEIGHT = 24;
const HEADER_BUTTON_SIZE = 44;
const HEADER_PADDING_BOTTOM = 10;
// Beside a chat on iOS, native navigation bar controls centre in the 48pt bar below the status
// bar, so 44pt glass buttons sit 2pt below it (matching the chat title capsule and bar buttons).
export const IOS_NAV_BAR_BUTTON_OFFSET = 2;

export function inboxHeaderPaddingTop(insetsTop: number, embedded: boolean, isIos: boolean) {
  // The window's expanded status area can extend over the chat without occupying the
  // sidebar, so beside a chat the inset counts no more than the status bar's height.
  return embedded && isIos
    ? Math.min(insetsTop, STATUS_BAR_HEIGHT) + IOS_NAV_BAR_BUTTON_OFFSET
    : Math.max(insetsTop, 20) + 8;
}

/** Total height of the floating inbox header from the top edge of the screen. */
export function inboxHeaderTotalHeight(insetsTop: number, embedded: boolean, isIos: boolean) {
  return (
    inboxHeaderPaddingTop(insetsTop, embedded, isIos) + HEADER_BUTTON_SIZE + HEADER_PADDING_BOTTOM
  );
}

export function inboxListPadding(
  columnInsets: { left: number; right: number },
  topBar: number,
  bottomBar: number,
) {
  return {
    paddingLeft: columnInsets.left,
    paddingRight: columnInsets.right,
    paddingTop: topBar,
    paddingBottom: INBOX_LIST_PADDING_BOTTOM + bottomBar,
  };
}

export function createInboxStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: native.page,
    },
    centered: {
      alignItems: "center",
      justifyContent: "center",
    },
    emptyPane: {
      color: native.secondaryLabel,
      ...typeScale.secondary,
      textAlign: "center",
    },
    header: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 16,
      paddingTop: 8,
      paddingBottom: 10,
    },
    headerActions: {
      flexShrink: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    headerGroup: {
      flexDirection: "row",
      alignItems: "center",
      padding: 2,
    },
    headerCircle: {
      width: 44,
      height: 44,
      alignItems: "center",
      justifyContent: "center",
    },
    // Where Liquid Glass is unavailable.
    headerFill: {
      borderRadius: 22,
      backgroundColor: native.fillPressed,
    },
    headerButton: {
      width: 40,
      height: 40,
      borderRadius: 20,
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
    },
    createMenuAnchor: {
      height: 40 + CREATE_MENU_GAP,
      paddingBottom: CREATE_MENU_GAP,
    },
    headerButtonActive: {
      backgroundColor: native.fill,
    },
    headerButtonAccent: {
      backgroundColor: tokens.primary,
    },
    headerDonePill: {
      height: HEADER_BUTTON_SIZE,
      borderRadius: HEADER_BUTTON_SIZE / 2,
      justifyContent: "center",
    },
    headerDoneButton: {
      height: HEADER_BUTTON_SIZE,
      paddingHorizontal: 18,
      borderRadius: HEADER_BUTTON_SIZE / 2,
      alignItems: "center",
      justifyContent: "center",
    },
    headerDoneLabel: {
      color: native.label,
      ...typeScale.body,
      fontWeight: "600",
    },
    profileInitials: {
      color: native.label,
      fontSize: 15,
      fontWeight: "600",
    },
    error: {
      color: native.secondaryLabel,
      paddingHorizontal: 20,
      paddingBottom: 8,
    },
    listArea: {
      flex: 1,
    },
    list: {
      flexGrow: 1,
      paddingBottom: INBOX_LIST_PADDING_BOTTOM,
    },
    empty: {
      color: native.secondaryLabel,
      fontSize: 16,
      paddingHorizontal: 20,
      paddingTop: 28,
    },
    newBot: {
      paddingHorizontal: 20,
      paddingTop: 28,
    },
    newBotButton: {
      minHeight: 48,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: INBOX_ROW.padding,
      paddingVertical: 10,
      gap: INBOX_ROW.gap,
    },
    rowSelected: {
      marginHorizontal: 12,
      paddingHorizontal: 4,
      borderRadius: 12,
      backgroundColor: native.fillPressed,
    },
    pinnedTiles: {
      flexDirection: "row",
      flexWrap: "wrap",
      // A short last row sits centred under the full one.
      justifyContent: "center",
      paddingHorizontal: PINNED_TILES_PADDING.horizontal,
      paddingVertical: PINNED_TILES_PADDING.vertical,
    },
    pinnedTile: {
      alignItems: "center",
      paddingVertical: 3,
      paddingHorizontal: 4,
      borderRadius: 16,
      gap: 4,
    },
    pinnedNameRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      maxWidth: "100%",
    },
    pinnedName: {
      flexShrink: 1,
      color: native.label,
      fontSize: 13,
      fontWeight: "500",
      textAlign: "center",
      writingDirection: "auto",
    },
    pinnedUnread: {
      color: native.label,
      fontWeight: "700",
    },
    compactRow: {
      paddingHorizontal: COMPACT_INBOX_ROW.padding,
      gap: COMPACT_INBOX_ROW.gap,
    },
    rowPressed: {
      opacity: 0.55,
    },
    rowBody: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    rowTop: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 8,
    },
    titleRow: {
      flex: 1,
      minWidth: 0,
      overflow: "hidden",
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    rowMeta: {
      flexDirection: "row",
      alignItems: "center",
      gap: 7,
    },
    name: {
      flexShrink: 0,
      maxWidth: "100%",
      color: native.label,
      fontSize: 16,
      lineHeight: 21,
      writingDirection: "auto",
    },
    origin: { flexShrink: 1 },
    time: {
      color: native.tertiaryLabel,
      ...typeScale.caption,
    },
    preview: {
      color: native.secondaryLabel,
      ...typeScale.secondary,
      writingDirection: "auto",
    },
    unreadPreview: {
      color: native.label,
      fontWeight: "600",
    },
    unreadDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: tokens.unread,
    },
    spaceHeading: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 16,
    },
    // Headings keep a 44pt target, with the spare height above the title so it sits close to
    // the chats it heads.
    spaceSelect: {
      flex: 1,
      minHeight: 44,
      paddingTop: 16,
      justifyContent: "center",
    },
    spaceTitleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
    spaceTitle: {
      // A long name truncates to one line.
      flexShrink: 1,
      color: native.secondaryLabel,
      ...typeScale.secondary,
      writingDirection: "auto",
    },
    // The fold chevron sits at the row's end, apart from the name that selects the Space.
    spaceFold: {
      minWidth: 44,
      minHeight: 44,
      paddingTop: 16,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: 6,
    },
    spaceActions: {
      width: 44,
      height: 44,
      alignItems: "center",
      justifyContent: "center",
    },
    recoveryAction: {
      minHeight: 44,
      paddingHorizontal: 20,
      justifyContent: "center",
    },
    sectionHeadingRow: { flexDirection: "row", alignItems: "center", paddingRight: 16 },
    sectionToggle: {
      flex: 1,
      alignSelf: "stretch",
      minHeight: 44,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 16,
      paddingTop: 18,
    },
    archivedRow: { flex: 0, width: "100%" },
    sectionTitle: {
      flexShrink: 1,
      color: native.secondaryLabel,
      ...typeScale.secondary,
    },
    sectionCount: {
      color: native.tertiaryLabel,
      ...typeScale.caption,
      fontVariant: ["tabular-nums"],
    },
    sectionHeading: {
      color: native.secondaryLabel,
      ...typeScale.secondary,
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 4,
    },
    activitySection: {
      marginBottom: 4,
      paddingBottom: 4,
    },
    activityGap: {
      paddingTop: 16,
    },
    groupAvatar: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: native.fill,
      alignItems: "center",
      justifyContent: "center",
    },
    groupAvatarLabel: {
      color: native.secondaryLabel,
      fontSize: 16,
      fontWeight: "600",
    },
  });
}
