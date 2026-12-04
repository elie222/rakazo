import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ProviderSaveView } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { Modal, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useThemedStyles } from "../../lib/native/native";
import { queryClient, targetRpcQuery } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { NativeActionButton } from "../native/native-action-button";
import { saveSiteLine } from "./provider-save-target";

/** A save after it was sent: waiting for approval on the provider's machine, then how it ended. */
export default function ProviderSaveSheet({
  target,
  initial,
  label,
  onClose,
}: {
  target: SettingsTarget;
  initial: ProviderSaveView;
  label: string;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  // Its owner approves it on the provider's machine, which sends Rakazo no signal, so it is asked
  // again while someone watches it wait (the provider at most every 10 seconds).
  const status = useQuery(
    {
      ...targetRpcQuery(target, "credentialProviders/saveStatus", {
        requestId: initial.requestId,
      }),
      initialData: initial,
      refetchInterval: (query) => (query.state.data?.state === "pending" ? 5_000 : false),
    },
    queryClient,
  );
  const save = status.data ?? initial;
  const site = saveSiteLine(save);
  const until = save.expiresAt
    ? new Date(save.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : null;
  const code = save.code;
  const message =
    save.state === "pending"
      ? t`Waiting for approval in ${ph({ label })}`
      : save.state === "saved"
        ? t`Saved to ${ph({ label })}.`
        : save.state === "rejected"
          ? t`Not saved. It was rejected.`
          : t`Not saved. It wasn't approved in time.`;
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View
        accessibilityViewIsModal
        style={[
          styles.sheet,
          {
            paddingTop: Platform.OS === "ios" ? 12 : insets.top + 12,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <View style={styles.header}>
          <View />
          <NativeActionButton
            label={save.state === "pending" ? t`Close` : t`Done`}
            onPress={onClose}
            prominence="plain"
          />
        </View>
        <ScrollView contentContainerStyle={styles.content}>
          <View>
            <Text accessibilityRole="header" style={styles.title} numberOfLines={2}>
              {save.title}
            </Text>
            {site ? <Text style={styles.subtitle}>{site}</Text> : null}
          </View>
          <Text accessibilityLiveRegion="polite" style={styles.body}>
            {message}
          </Text>
          {save.state === "pending" && code ? (
            <Text style={styles.subtitle}>{t`Request ${ph({ code })}`}</Text>
          ) : null}
          {save.state === "pending" && until ? (
            <Text style={styles.subtitle}>{t`Expires at ${ph({ until })}.`}</Text>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    sheet: { flex: 1, backgroundColor: tokens.background },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: 16,
      paddingBottom: 8,
    },
    content: { paddingHorizontal: 20, paddingBottom: 40, gap: 16 },
    title: { color: tokens.foreground, fontSize: 20, fontWeight: "600" },
    subtitle: { color: tokens.mutedForeground, fontSize: 13, marginTop: 2 },
    body: { color: tokens.foreground, fontSize: 17 },
  });
}
