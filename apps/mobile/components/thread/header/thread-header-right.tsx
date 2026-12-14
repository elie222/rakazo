import { t } from "@lingui/core/macro";
import type { NativeStackNavigationOptions } from "expo-router";
import { Pressable, View } from "react-native";
import { iosAtLeast } from "../../../lib/native/native-controls";
import { NativeSymbol } from "../../native/native-symbol";
import { trailingHeaderOptions } from "../../native/sheet-header";

/** Chat actions keep their shape from the route's first frame through the live header. */
export function threadHeaderRight({
  inGroup,
  readOnly,
  color,
  onGroupSettings,
  onShowPins,
  restore,
}: {
  inGroup: boolean;
  readOnly: boolean;
  color: string;
  onGroupSettings: () => void;
  onShowPins?: () => void;
  restore?: { onPress: () => void; pending?: boolean };
}): NativeStackNavigationOptions {
  const onChatAction = readOnly || !inGroup ? undefined : onGroupSettings;
  const chatAction = onChatAction
    ? ({
        title: t`Group settings`,
        ios: "gearshape",
        android: "settings-outline",
        onPress: onChatAction,
      } as const)
    : null;
  const pinsAction = onShowPins
    ? ({
        title: t`Pinned messages`,
        ios: "pin",
        android: "pin-outline",
        onPress: onShowPins,
      } as const)
    : null;
  const actions = [chatAction, pinsAction].filter((action) => action !== null);
  const restoreOptions = restore
    ? trailingHeaderOptions(t`Restore`, restore.onPress, restore.pending)
    : undefined;
  if (!actions.length) {
    return restoreOptions ?? { headerRight: undefined, unstable_headerRightItems: undefined };
  }
  return {
    unstable_headerRightItems: iosAtLeast(26)
      ? () => [
          ...(restoreOptions?.unstable_headerRightItems?.() ?? []),
          ...actions.map(
            ({ title, ios, onPress }) =>
              ({
                type: "button",
                label: title,
                accessibilityLabel: title,
                icon: { type: "sfSymbol", name: ios },
                onPress,
              }) as const,
          ),
        ]
      : undefined,
    headerRight: () => (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
        {actions.toReversed().map(({ title, ios, android, onPress }) => (
          <Pressable
            key={ios}
            accessibilityRole="button"
            accessibilityLabel={title}
            hitSlop={8}
            onPress={onPress}
          >
            <NativeSymbol ios={ios} android={android} size={21} color={color} />
          </Pressable>
        ))}
        {restoreOptions?.headerRight?.()}
      </View>
    ),
  };
}
