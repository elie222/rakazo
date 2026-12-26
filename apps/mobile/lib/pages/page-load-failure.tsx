import { useLingui } from "@lingui/react/macro";
import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { NativeActionButton } from "../../components/native/native-action-button";
import { emptyStateActionLayout } from "../layout/empty-state-layout";
import { useMobileTokens } from "../native/native";
import { pageLoadProblem } from "./pages";

/**
 * A page or list that could not be read, said in the user's language with Try again; a page that
 * is gone (when `gone` names it) says so instead, as trying again cannot bring it back.
 */
export function PageLoadFailure({
  error,
  fallback,
  gone,
  onRetry,
  retrying,
}: {
  error: unknown;
  fallback: string;
  gone?: string;
  onRetry: () => void;
  retrying?: boolean;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const { fontScale } = useWindowDimensions();
  const actionLayout = emptyStateActionLayout(fontScale);
  const problem = pageLoadProblem(error);
  const message =
    problem === "gone" && gone
      ? gone
      : problem === "offline"
        ? t`Could not reach the server`
        : fallback;
  return (
    <View style={styles.failure}>
      <Text accessibilityRole="alert" style={[styles.message, { color: tokens.mutedForeground }]}>
        {message}
      </Text>
      {message === gone ? null : (
        <NativeActionButton
          label={t`Try again`}
          prominence="secondary"
          fill={actionLayout.fill}
          style={actionLayout.style}
          busy={retrying}
          onPress={onRetry}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  failure: { alignItems: "center", gap: 12 },
  message: { fontSize: 15, textAlign: "center" },
});
