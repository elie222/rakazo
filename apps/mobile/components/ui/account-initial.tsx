import { StyleSheet, Text, View } from "react-native";
import { translucentColor } from "../../lib/appearance/color";
import { useMobileTokens } from "../../lib/native/native";

/** A signed-in account's first letter in a small circle. */
export function AccountInitial({ initial }: { initial: string }) {
  const tokens = useMobileTokens();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.circle, { backgroundColor: translucentColor(tokens.foreground, 0.12) }]}
    >
      <Text style={[styles.text, { color: tokens.foreground }]}>{initial}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  circle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  text: { fontSize: 13, fontWeight: "600" },
});
