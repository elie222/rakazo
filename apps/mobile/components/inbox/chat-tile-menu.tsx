import type { ReactElement } from "react";
import { useState } from "react";
import { View } from "react-native";
import { useThemedStyles } from "../../lib/native/native";
import { createInboxStyles, pinnedTileWidth } from "./inbox-styles";
import type { InboxSwipeRowProps } from "./inbox-swipe-row";

export type ChatTileMenuProps = Omit<InboxSwipeRowProps, "rowKey" | "preview"> & {
  /** Opens the chat on tap; iOS binds it as the tile menu's primary action. */
  onPress: () => void;
  children: ReactElement;
};

/** A pinned tile's context menu is iOS behaviour; other platforms organize with a long press. */
export function ChatTileMenu({ children }: ChatTileMenuProps) {
  return children;
}

export type PinnedTileLayoutProps = {
  renderTiles: (tileWidth: number | undefined) => ReactElement[];
};

export function PinnedTileLayout({ renderTiles }: PinnedTileLayoutProps) {
  const styles = useThemedStyles(createInboxStyles);
  const [width, setWidth] = useState(0);
  return (
    <View style={styles.pinnedTiles} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      {renderTiles(width > 0 ? pinnedTileWidth(width) : undefined)}
    </View>
  );
}
