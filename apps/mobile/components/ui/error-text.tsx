import { typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import type { StyleProp, TextProps, TextStyle } from "react-native";
import { Text } from "react-native";
import { useMobileTokens } from "../../lib/native/native";

type ErrorTextProps = Omit<TextProps, "accessibilityRole"> & {
  children: ReactNode;
  style?: StyleProp<TextStyle>;
};

/** Inline alert copy styled with the mobile caption scale and destructive token. */
export function ErrorText({ style, children, ...props }: ErrorTextProps) {
  const tokens = useMobileTokens();
  return (
    <Text
      accessibilityRole="alert"
      style={[typeScale.caption, { color: tokens.destructive }, style]}
      {...props}
    >
      {children}
    </Text>
  );
}
