import { useLingui } from "@lingui/react/macro";
import type { StyleProp, TextProps, ViewStyle } from "react-native";
import { Text, View } from "react-native";
import { useMobileTokens } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";

/** A failed load with the way to try it again. */
export function LoadFailure({
  message,
  onRetry,
  actionLabel,
  centered = false,
  style,
  messageProps,
}: {
  message: string;
  onRetry: () => void;
  actionLabel?: string;
  centered?: boolean;
  style?: StyleProp<ViewStyle>;
  /** Where a screen reader finds the actions of the row around this one. */
  messageProps?: Pick<TextProps, "accessibilityActions" | "onAccessibilityAction">;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  return (
    <View style={[{ gap: 8 }, centered && { alignItems: "center" }, style]}>
      <Text
        {...messageProps}
        accessibilityRole="alert"
        style={[{ color: tokens.destructive, fontSize: 14 }, centered && { textAlign: "center" }]}
      >
        {message}
      </Text>
      <NativeActionButton
        label={actionLabel ?? t`Retry`}
        fill={false}
        prominence="secondary"
        style={centered ? { alignSelf: "center" } : undefined}
        onPress={onRetry}
      />
    </View>
  );
}
