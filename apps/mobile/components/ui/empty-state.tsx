import { typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { emptyStateActionLayout } from "../../lib/layout/empty-state-layout";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";

type EmptyStateAction = {
  label: string;
  onPress: () => void;
  prominence?: "primary" | "secondary";
  variant?: "text";
};

type EmptyStateProps = {
  media?: ReactNode;
  title?: string;
  message?: string;
  action?: EmptyStateAction;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
};

/** Centered empty state for lists and screens, with optional media, title, message, and action. */
export function EmptyState({ media, title, message, action, children, style }: EmptyStateProps) {
  const styles = useThemedStyles(createStyles);
  const { fontScale } = useWindowDimensions();
  const actionLayout = emptyStateActionLayout(fontScale, styles.action);
  return (
    <View
      style={[
        styles.container,
        actionLayout.paddingHorizontal !== 32 && {
          paddingHorizontal: actionLayout.paddingHorizontal,
        },
        style,
      ]}
    >
      {media ? <View style={styles.media}>{media}</View> : null}
      {title ? <Text style={styles.title}>{title}</Text> : null}
      {message ? <Text style={styles.message}>{message}</Text> : null}
      {action ? (
        <NativeActionButton
          label={action.label}
          prominence={action.prominence ?? "secondary"}
          variant={action.variant}
          fill={actionLayout.fill}
          style={actionLayout.style}
          onPress={action.onPress}
        />
      ) : null}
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
      paddingVertical: 48,
      gap: 10,
    },
    media: {
      marginBottom: 6,
    },
    title: {
      ...typeScale.cardTitle,
      color: native.label,
      textAlign: "center",
    },
    message: {
      ...typeScale.secondary,
      color: native.secondaryLabel,
      textAlign: "center",
    },
    action: {
      marginTop: 4,
    },
  });
}
