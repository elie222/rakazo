import { MenuView } from "@expo/ui/community/menu";
import { t } from "@lingui/core/macro";
import { View } from "react-native";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { HEADER_CONTROL_SIZE } from "../../lib/native/native-controls";
import { NativeSymbol } from "../native/native-symbol";

export type PagePinMenuProps = {
  options: { id: string; title: string; checked: boolean; onPress: () => void }[];
  pending: boolean;
};

export function PagePinMenu({ options, pending }: PagePinMenuProps) {
  const tokens = useMobileTokens();
  return (
    <MenuView
      title={t`Pin page`}
      colorScheme={useResolvedAppearance()}
      actions={options.map(({ id, title, checked }) => ({
        id,
        title,
        state: checked ? "on" : "off",
        attributes: { disabled: pending },
      }))}
      onPressAction={({ nativeEvent }) =>
        options.find((option) => option.id === nativeEvent.event)?.onPress()
      }
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={t`Pin page`}
        style={{
          width: HEADER_CONTROL_SIZE,
          height: HEADER_CONTROL_SIZE,
          borderRadius: HEADER_CONTROL_SIZE / 2,
          backgroundColor: tokens.card,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <NativeSymbol
          ios="pin"
          android={options.some((option) => option.checked) ? "pin" : "pin-outline"}
          size={20}
          color={tokens.foreground}
        />
      </View>
    </MenuView>
  );
}
