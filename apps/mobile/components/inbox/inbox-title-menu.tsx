import { typeScale } from "@autobots/ui-tokens";
import type { MenuAction } from "@expo/ui/community/menu";
import { MenuView } from "@expo/ui/community/menu";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";

export function InboxTitleMenu({
  title,
  actions,
  onAction,
  testID,
  label = title,
  hint,
  busy = false,
  unread = false,
}: {
  title: string;
  actions: MenuAction[];
  onAction: (action: string) => void;
  testID: string;
  label?: string;
  hint?: string;
  busy?: boolean;
  unread?: boolean;
}) {
  const styles = useThemedStyles(createStyles);
  return (
    <MenuView
      actions={actions}
      colorScheme={resolveMobileAppearance()}
      style={styles.anchor}
      onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={hint}
        accessibilityState={{ busy }}
        testID={testID}
        style={styles.title}
      >
        <Text numberOfLines={1} style={styles.name}>
          {title}
        </Text>
        {unread ? <View style={styles.unreadDot} /> : null}
        {busy ? (
          <ActivityIndicator size="small" />
        ) : (
          <NativeSymbol
            ios="chevron.down"
            android="chevron-down"
            size={12}
            weight="semibold"
            color={native.secondaryLabel}
          />
        )}
      </View>
    </MenuView>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    anchor: { flexShrink: 1, minWidth: 0, maxWidth: "100%" },
    title: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      maxWidth: 220,
      flexShrink: 1,
      minWidth: 0,
      minHeight: 44,
      paddingHorizontal: 8,
    },
    name: {
      color: native.label,
      ...typeScale.body,
      fontWeight: "600",
      flexShrink: 1,
    },
    unreadDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: tokens.unread },
  });
}
