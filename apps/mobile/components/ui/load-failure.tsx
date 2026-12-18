import { useLingui } from "@lingui/react/macro";
import type { StyleProp, ViewStyle } from "react-native";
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
}: {
  message: string;
  onRetry: () => void;
  actionLabel?: string;
  centered?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  return (
    <View style={[{ gap: 8 }, centered && { alignItems: "center" }, style]}>
      <Text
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
