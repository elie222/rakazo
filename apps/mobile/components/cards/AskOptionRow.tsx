import { fontWeight, mobileRadius, typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import type { PressableProps } from "react-native";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { native, useMobileTokens } from "../../lib/native/native";

const styles = StyleSheet.create({
  row: {
    alignItems: "center",
    borderRadius: mobileRadius.input,
    flexDirection: "row",
    gap: 10,
    minHeight: 46,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  badge: {
    alignItems: "center",
    borderRadius: 7,
    height: 24,
    justifyContent: "center",
    width: 24,
  },
  badgeText: {
    ...typeScale.footnote,
    fontWeight: fontWeight.medium,
  },
  label: {
    ...typeScale.body,
    flex: 1,
  },
});

type AskOptionRowProps = {
  letter: string;
  label?: string;
  selected?: boolean;
  muted?: boolean;
  dimmed?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityState?: PressableProps["accessibilityState"];
  accessibilityActions?: PressableProps["accessibilityActions"];
  onAccessibilityAction?: PressableProps["onAccessibilityAction"];
  onPress?: () => void;
  trailing?: ReactNode;
  children?: ReactNode;
};

/** Consistent letter-badge option row shared by ChoiceCard and AskActions. */
export function AskOptionRow({
  letter,
  label,
  selected = false,
  muted = false,
  dimmed = false,
  disabled = false,
  accessibilityLabel,
  accessibilityState,
  accessibilityActions,
  onAccessibilityAction,
  onPress,
  trailing,
  children,
}: AskOptionRowProps) {
  const tokens = useMobileTokens();
  const content = (
    <>
      <View
        style={[
          styles.badge,
          selected
            ? { backgroundColor: tokens.foreground }
            : { borderWidth: 1, borderColor: tokens.border },
        ]}
      >
        <Text
          style={[
            styles.badgeText,
            { color: selected ? tokens.background : tokens.mutedForeground },
          ]}
        >
          {letter}
        </Text>
      </View>
      {children ?? (
        <Text style={[styles.label, { color: muted ? tokens.mutedForeground : tokens.foreground }]}>
          {label}
        </Text>
      )}
      {trailing}
    </>
  );

  if (!onPress) {
    return (
      <View
        accessibilityRole={children ? undefined : "text"}
        style={[styles.row, { backgroundColor: native.page }]}
      >
        {content}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={accessibilityState}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: pressed ? native.fillPressed : native.page,
          opacity: dimmed ? 0.6 : 1,
        },
      ]}
    >
      {content}
    </Pressable>
  );
}
