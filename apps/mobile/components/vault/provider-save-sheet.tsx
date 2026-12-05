import { useLingui } from "@lingui/react/macro";
import type { ProviderSaveView } from "@rakazo/contracts";
import { providerSaveSiteLine } from "@rakazo/core";
import { providerSaveText } from "@rakazo/i18n/vault";
import { useQuery } from "@tanstack/react-query";
import { Modal, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useThemedStyles } from "../../lib/native/native";
import { queryClient, targetRpcQuery } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { NativeActionButton } from "../native/native-action-button";

/** A save after it was sent: waiting for approval on the provider's machine, then how it ended. */
export default function ProviderSaveSheet({
  target,
  initial,
  label,
  onClose,
  onOpenLogin,
}: {
  target: SettingsTarget;
  initial: ProviderSaveView;
  label: string;
  onClose: () => void;
  /** Opens the vault login a saved login became. */
  onOpenLogin: (name: string) => void;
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
  const site = providerSaveSiteLine(save);
  const text = providerSaveText(save, label);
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
            {text.status}
          </Text>
          {text.request ? <Text style={styles.subtitle}>{text.request}</Text> : null}
          {text.expires ? <Text style={styles.subtitle}>{text.expires}</Text> : null}
          {save.state === "saved" && save.login ? (
            <NativeActionButton
              label={t`Open login`}
              onPress={() => onOpenLogin(save.login ?? "")}
            />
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
