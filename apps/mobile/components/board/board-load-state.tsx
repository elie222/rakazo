import { useLingui } from "@lingui/react/macro";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { LoadFailure } from "../ui/load-failure";

/** What a board screen shows until the board is read: a spinner, the failure with a retry, or a message. */
export function BoardLoadState({
  error,
  onRetry,
  message,
}: {
  error: Error | null;
  onRetry: () => void;
  message?: string;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  return (
    <View style={[styles.centered, sideInsets]}>
      {error ? (
        <LoadFailure message={errorText(error, t`Try again.`)} onRetry={onRetry} />
      ) : message ? (
        <Text style={styles.message}>{message}</Text>
      ) : (
        <ActivityIndicator color={native.secondaryLabel} />
      )}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      backgroundColor: native.groupedPage,
    },
    message: { color: native.secondaryLabel, fontSize: 17, textAlign: "center" },
  });
}
