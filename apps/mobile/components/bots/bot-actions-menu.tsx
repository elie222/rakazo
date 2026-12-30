import { MenuView } from "@expo/ui/community/menu";
import type { SFSymbol } from "expo-symbols";
import { Platform, View } from "react-native";
import { useResolvedAppearance } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";

export type BotProfileAction = {
  id: string;
  text: string;
  /** SF Symbol shown beside the action on iOS. */
  icon: SFSymbol;
  destructive?: boolean;
  onPress: () => void;
};

/** A "…" menu as a native iOS 26 bar item. */
export function botActionsMenuItem(actions: readonly BotProfileAction[], label: string) {
  return {
    type: "menu" as const,
    label,
    accessibilityLabel: label,
    icon: { type: "sfSymbol" as const, name: "ellipsis" as const },
    menu: {
      items: actions.map((action) => ({
        type: "action" as const,
        label: action.text,
        icon: { type: "sfSymbol" as const, name: action.icon },
        destructive: action.destructive,
        onPress: action.onPress,
      })),
    },
  };
}

export function BotProfileMenu({
  actions,
  label,
  color,
}: {
  actions: readonly BotProfileAction[];
  label: string;
  color: string;
}) {
  const colorScheme = useResolvedAppearance();
  return (
    <MenuView
      actions={actions.map((action) => ({
        id: action.id,
        title: action.text,
        ...(Platform.OS === "ios" ? { image: action.icon } : {}),
        ...(action.destructive ? { attributes: { destructive: true } } : {}),
      }))}
      colorScheme={colorScheme}
      onPressAction={({ nativeEvent }) =>
        actions.find((action) => action.id === nativeEvent.event)?.onPress()
      }
    >
      {/* A sized trigger: an unsized one can collapse to zero width on some Android builds. */}
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <NativeSymbol ios="ellipsis" android="ellipsis-horizontal" size={21} color={color} />
      </View>
    </MenuView>
  );
}
