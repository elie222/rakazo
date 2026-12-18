import { t } from "@lingui/core/macro";
import { Pressable } from "react-native";
import { useMobileTokens } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";

export function ReplyDismissButton({ onPress }: { onPress: () => void }) {
  const tokens = useMobileTokens();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t`Cancel reply`}
      onPress={onPress}
      hitSlop={8}
    >
      <NativeSymbol
        ios="xmark.circle.fill"
        android="close-circle"
        size={20}
        color={tokens.mutedForeground}
      />
    </Pressable>
  );
}
