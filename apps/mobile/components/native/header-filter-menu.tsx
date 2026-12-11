import { MenuView } from "@expo/ui/community/menu";
import { View } from "react-native";
import { useResolvedAppearance } from "../../lib/native/native";
import type {
  ScreenHeaderIconActionProps,
  ScreenHeaderMenuProps,
} from "../../lib/navigation/screen-header";
import { GlassIconButton } from "./glass-icon-button";
import { NativeSymbol } from "./native-symbol";

/** Header filter menu trigger for Android and pre-iOS 26 (iOS 26 uses native bar menu items). */
export function HeaderFilterMenuFallback({ label, items, onSelect }: ScreenHeaderMenuProps) {
  const appearance = useResolvedAppearance();
  return (
    <MenuView
      actions={items.map((item) => ({
        id: item.id,
        title: item.label,
        ...(item.selected !== undefined
          ? { state: item.selected ? ("on" as const) : ("off" as const) }
          : {}),
      }))}
      colorScheme={appearance}
      onPressAction={({ nativeEvent }) => onSelect(nativeEvent.event)}
      title={label}
    >
      <View
        accessibilityLabel={label}
        accessibilityRole="button"
        style={{ paddingHorizontal: 8, paddingVertical: 4 }}
      >
        <NativeSymbol ios="line.3.horizontal.decrease.circle" android="filter-outline" size={20} />
      </View>
    </MenuView>
  );
}

/** Header add button fallback for Android and pre-iOS 26. */
export function HeaderAddButtonFallback({ label, disabled, onPress }: ScreenHeaderIconActionProps) {
  return (
    <GlassIconButton
      accessibilityLabel={label}
      android="add"
      disabled={disabled}
      ios="plus"
      onPress={onPress}
    />
  );
}

/** Header overflow menu fallback for Android and pre-iOS 26. */
export function HeaderMoreMenuFallback({ label, items, onSelect }: ScreenHeaderMenuProps) {
  const appearance = useResolvedAppearance();
  return (
    <MenuView
      actions={items.map((item) => ({
        id: item.id,
        title: item.label,
        ...(item.selected !== undefined
          ? { state: item.selected ? ("on" as const) : ("off" as const) }
          : {}),
        ...(item.destructive ? { attributes: { destructive: true } } : {}),
      }))}
      colorScheme={appearance}
      onPressAction={({ nativeEvent }) => onSelect(nativeEvent.event)}
      title={label}
    >
      <View
        accessibilityLabel={label}
        accessibilityRole="button"
        style={{ paddingHorizontal: 8, paddingVertical: 4 }}
      >
        <NativeSymbol ios="ellipsis.circle" android="ellipsis-horizontal" size={20} />
      </View>
    </MenuView>
  );
}
