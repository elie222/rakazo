import { useLingui } from "@lingui/react/macro";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import type { LoadFailureKind } from "../../lib/api/user-error";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import { UnavailableState } from "../ui/unavailable-state";

export function InboxErrorState({
  kind,
  message,
  loading,
  onRetry,
  onSignIn,
}: {
  kind: LoadFailureKind;
  /** Shown under the title only when the cause is unknown. */
  message: string;
  /** A retry is in flight: the failure stays, with a spinner in place of the action. */
  loading: boolean;
  onRetry: () => void;
  onSignIn: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const title =
    kind === "offline"
      ? t`Could not reach the server`
      : kind === "session"
        ? t`Your session expired`
        : kind === "server"
          ? t`The server had a problem`
          : t`Could not load chats`;
  const detail = kind === "other" && message !== title ? message : null;
  return (
    <UnavailableState kind={kind} title={title} detail={detail} style={styles.container}>
      {loading ? (
        <View style={styles.action}>
          <ActivityIndicator color={native.secondaryLabel} />
        </View>
      ) : kind === "session" ? (
        <View style={styles.action}>
          <NativeActionButton label={t`Sign in`} fill={false} onPress={onSignIn} />
        </View>
      ) : kind !== "server" ? (
        // A server fault is not fixed by retrying right away; pull to refresh still reloads.
        <View style={styles.action}>
          <NativeActionButton
            label={t`Try again`}
            prominence="secondary"
            size="compact"
            onPress={onRetry}
          />
        </View>
      ) : null}
    </UnavailableState>
  );
}

function createStyles() {
  return StyleSheet.create({
    // Sit above the middle, where the eye expects the center.
    container: { paddingBottom: 210 },
    // Fixed height so swapping the button for the spinner does not move the text.
    action: { marginTop: 8, minHeight: 34, justifyContent: "center" },
  });
}
