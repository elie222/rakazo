import type { ReactElement, ReactNode } from "react";
import type { AvatarViewport } from "../../lib/bots/avatar-life";
import type { InboxSignal } from "../../lib/inbox/offscreen-unreads";

export type NativeInboxListProps<Item> = {
  data: readonly Item[];
  keyExtractor: (item: Item) => string;
  renderItem: (info: { item: Item }) => ReactElement | null;
  /** Rows that make their own native row (chat rows with swipe actions, headings with a menu). */
  isNativeRow: (item: Item) => boolean;
  header?: ReactNode;
  /** Change when the header's height changes so RNHostView remeasures it. */
  headerKey?: string;
  /** Shown in place of the rows while there are none. */
  empty?: ReactNode;
  footer?: ReactNode;
  /** Horizontal safe-area insets for the pane the list fills. */
  sideInsets: { left: number; right: number };
  /** The width of the screen or pane the list fills; rows follow it when it changes. */
  width: number;
  avatarViewport: AvatarViewport;
  onRefresh: () => Promise<void>;
  /** Unread and attention counts by row, for the pills that jump to rows out of view. */
  signals: readonly InboxSignal[];
  showJumpPills: boolean;
  /** Height of a floating custom header over the list, when there is no native navigation bar. */
  topBar?: number;
  /** Room for a bottom toolbar or footer over the list, so the last rows scroll clear of it. */
  bottomBar?: number;
};

/** iOS only: other platforms keep the FlatList inbox. */
export function NativeInboxList<Item>(_props: NativeInboxListProps<Item>): ReactElement | null {
  return null;
}
