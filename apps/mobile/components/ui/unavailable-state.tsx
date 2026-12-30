import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import { StyleSheet, Text, View } from "react-native";
import type { LoadFailureKind } from "../../lib/api/user-error";
import { native, useResolvedAppearance, useThemedStyles } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";

const SYMBOLS = {
  offline: { ios: "wifi.slash", android: "cloud-offline-outline" },
  session: { ios: "person.crop.circle.badge.exclamationmark", android: "person-circle-outline" },
  server: { ios: "exclamationmark.icloud", android: "cloud-outline" },
  other: { ios: "exclamationmark.circle", android: "alert-circle-outline" },
} as const;

/** Centered, like the system's content-unavailable view: what went wrong, then what to do. */
export function UnavailableState({
  kind,
  title,
  detail,
  style,
  children,
}: {
  kind: LoadFailureKind;
  title: string;
  detail?: string | null;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}) {
  const styles = useThemedStyles(createStyles);
  // Secondary gray reads faint on the dark page; lift the icon a step there.
  const iconColor = useResolvedAppearance() === "dark" ? native.label : native.secondaryLabel;
  return (
    <View accessibilityRole="alert" style={[styles.container, style]}>
      <View style={styles.icon}>
        <NativeSymbol {...SYMBOLS[kind]} size={40} color={iconColor} />
      </View>
      <Text style={styles.title}>{title}</Text>
      {detail ? <Text style={styles.detail}>{detail}</Text> : null}
      {children}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    container: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      gap: 8,
    },
    title: {
      marginTop: 4,
      color: native.label,
      fontSize: 17,
      fontWeight: "600",
      textAlign: "center",
    },
    detail: {
      color: native.secondaryLabel,
      fontSize: 15,
      lineHeight: 20,
      textAlign: "center",
    },
    icon: { opacity: 0.75 },
  });
}
