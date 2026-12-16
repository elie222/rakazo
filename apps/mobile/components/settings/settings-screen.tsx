import type { ReactNode } from "react";
import type { ScrollViewProps, StyleProp, ViewStyle } from "react-native";
import { ScrollView } from "react-native";
import type { Edge } from "react-native-safe-area-context";
import { SafeAreaView } from "react-native-safe-area-context";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useThemedStyles } from "../../lib/native/native";
import { createSettingsPageStyles } from "../../lib/settings/settings-page-styles";
import { useStackedSettings } from "./settings-group";

type SettingsScreenProps = {
  children: ReactNode;
  contentContainerStyle?: StyleProp<ViewStyle>;
  edges?: readonly Edge[];
  keyboardShouldPersistTaps?: ScrollViewProps["keyboardShouldPersistTaps"];
  keyboardDismissMode?: ScrollViewProps["keyboardDismissMode"];
  refreshControl?: ScrollViewProps["refreshControl"];
  footer?: ReactNode;
};

/** Shared grouped settings page frame with safe-area bottom/side insets and automatic scroll inset. */
export function SettingsScreen({
  children,
  contentContainerStyle,
  edges = ["bottom"],
  keyboardShouldPersistTaps,
  keyboardDismissMode,
  refreshControl,
  footer,
}: SettingsScreenProps) {
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createSettingsPageStyles);
  const stacked = useStackedSettings();
  return (
    <SafeAreaView edges={edges} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={[
          styles.content,
          stacked && styles.compactContent,
          contentContainerStyle,
        ]}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps={keyboardShouldPersistTaps}
        keyboardDismissMode={keyboardDismissMode}
        refreshControl={refreshControl}
      >
        {children}
      </ScrollView>
      {footer}
    </SafeAreaView>
  );
}
