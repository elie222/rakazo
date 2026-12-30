import { HStack, Menu, RNHostView, VStack } from "@expo/ui/swift-ui";
import {
  buttonStyle,
  contentShape,
  frame,
  menuIndicator,
  menuStyle,
  padding,
  shapes,
} from "@expo/ui/swift-ui/modifiers";
import { useContext } from "react";
import { View } from "react-native";
import { NativeListRowContext } from "../native/native-list-row";
import { ChatMenuItems } from "./chat-menu-items.ios";
import type { ChatTileMenuProps, PinnedTileLayoutProps } from "./chat-tile-menu";
import { PINNED_TILE_COLUMNS, PINNED_TILES_PADDING, pinnedTileWidth } from "./inbox-styles";

/** Keep the menu triggers in the list's SwiftUI host so the list can present them. */
export function PinnedTileLayout({ renderTiles }: PinnedTileLayoutProps) {
  const row = useContext(NativeListRowContext);
  if (!row?.width) return null;
  const tiles = renderTiles(pinnedTileWidth(row.width));
  const rows = [];
  for (let start = 0; start < tiles.length; start += PINNED_TILE_COLUMNS) {
    rows.push(
      <HStack key={tiles[start]?.key} spacing={0}>
        {tiles.slice(start, start + PINNED_TILE_COLUMNS)}
      </HStack>,
    );
  }
  return (
    <VStack
      spacing={0}
      modifiers={[
        ...row.modifiers,
        padding({ vertical: PINNED_TILES_PADDING.vertical }),
        frame({ width: row.width }),
      ]}
    >
      {rows}
    </VStack>
  );
}

/**
 * A pinned tile with the system menu its chat's inbox row has.
 *
 * Uses SwiftUI `Menu` with a primary action instead of `ContextMenu`: SwiftUI `List` hoists
 * `.contextMenu` to the row cell, so multiple `ContextMenu` tiles in one list row all open the
 * first tile's menu. Each `Menu` binds its own tap and long-press actions independently.
 */
export function ChatTileMenu({ onPress, children, ...menu }: ChatTileMenuProps) {
  return (
    <Menu
      label={
        <RNHostView matchContents>
          <View pointerEvents="none">{children}</View>
        </RNHostView>
      }
      onPrimaryAction={onPress}
      modifiers={[
        menuStyle("button"),
        buttonStyle("plain"),
        menuIndicator("hidden"),
        contentShape(shapes.roundedRectangle({ cornerRadius: 16 })),
      ]}
    >
      <ChatMenuItems {...menu} />
    </Menu>
  );
}
