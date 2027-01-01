import { useLingui } from "@lingui/react/macro";
import type { StyleProp, ViewStyle } from "react-native";
import { View } from "react-native";
import { NativeActionButton } from "../native/native-action-button";
import { ErrorText } from "./error-text";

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
  return (
    <View style={[{ gap: 8 }, centered && { alignItems: "center" }, style]}>
      <ErrorText style={centered && { textAlign: "center" }}>{message}</ErrorText>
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
