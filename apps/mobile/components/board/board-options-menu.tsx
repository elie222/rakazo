import { MenuView } from "@expo/ui/community/menu";
import { View } from "react-native";
import { useResolvedAppearance } from "../../lib/native/native";
import type { ScreenHeaderMenuProps } from "../../lib/navigation/screen-header";
import { NativeSymbol } from "../native/native-symbol";

/** The board's header menu where the system's own bar menu is unavailable. */
export function BoardOptionsMenu({ label, items, onSelect }: ScreenHeaderMenuProps) {
  const scheme = useResolvedAppearance();
  return (
    <MenuView
      colorScheme={scheme}
      title={label}
      actions={items.map((item) => ({
        id: item.id,
        title: item.label,
        ...(item.selected === undefined ? {} : { state: item.selected ? "on" : "off" }),
      }))}
      onPressAction={({ nativeEvent }) => onSelect(nativeEvent.event)}
    >
      {/* A plain view: on Android the menu opens from its own Pressable, which a
          nested Pressable would take the touch from. */}
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        style={{ padding: 12 }}
      >
        <NativeSymbol ios="line.3.horizontal.decrease" android="filter" size={20} />
      </View>
    </MenuView>
  );
}
