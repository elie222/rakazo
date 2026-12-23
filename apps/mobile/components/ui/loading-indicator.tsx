import { useLingui } from "@lingui/react/macro";
import type { ActivityIndicatorProps } from "react-native";
import { ActivityIndicator } from "react-native";
import { useMobileTokens } from "../../lib/native/native";

type LoadingIndicatorProps = Omit<ActivityIndicatorProps, "color"> & {
  color?: string;
};

/** Consistent loading spinner with a default accessible label and reactive token color. */
export function LoadingIndicator({ accessibilityLabel, color, ...props }: LoadingIndicatorProps) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  return (
    <ActivityIndicator
      accessibilityLabel={accessibilityLabel ?? t`Loading`}
      color={color ?? tokens.mutedForeground}
      {...props}
    />
  );
}
