import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { MODEL_CONNECT_TIMEOUT_MS } from "../../lib/models/model-connection-request";
import { native, useThemedStyles } from "../../lib/native/native";
import { accountRpcQuery, queryClient } from "../../lib/query/query";
import { NativeActionButton } from "../native/native-action-button";
import { MenuPicker } from "../ui/menu-picker";
import { createModelsStyles } from "./model-connection-styles";

export function CliConnectionSection({
  provider,
  signInCommand,
  modelId,
  hasCredential,
  busy,
  saving,
  onModelsLoaded,
  onSelectModel,
  onConnect,
}: {
  provider: string;
  signInCommand?: string;
  modelId: string;
  hasCredential: boolean;
  busy: boolean;
  saving: boolean;
  onModelsLoaded: (models: string[], defaultModelId?: string) => void;
  onSelectModel: (id: string) => void;
  onConnect: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createModelsStyles);
  const probe = useQuery(
    {
      ...accountRpcQuery("models/probeCli", { provider }, { timeoutMs: MODEL_CONNECT_TIMEOUT_MS }),
      enabled: Boolean(provider),
      staleTime: 0,
      gcTime: 0,
    },
    queryClient,
  );

  const lastAppliedProbeRef = useRef<typeof probe.data>(undefined);
  useEffect(() => {
    if (!probe.data) return;
    const ids = probe.data.models.map((entry) => entry.id);
    if (lastAppliedProbeRef.current !== probe.data || !modelId || !ids.includes(modelId)) {
      lastAppliedProbeRef.current = probe.data;
      onModelsLoaded(ids, probe.data.defaultModelId);
    }
  }, [probe.data, modelId, onModelsLoaded]);

  const models = probe.isError ? [] : (probe.data?.models ?? []);
  const probing = probe.isFetching;
  const probeError = probe.isError ? errorText(probe.error, t`Could not verify local CLI`) : null;

  return (
    <View style={styles.keySection}>
      {probeError ? <Text style={styles.error}>{probeError}</Text> : null}
      {probeError && signInCommand ? (
        <>
          <Text style={styles.secondary}>
            {t`Self-hosting setup: install the CLI on the computer running Rakazo, run this command to sign in, then select Verify.`}
          </Text>
          <Text selectable style={styles.secondary}>
            {signInCommand}
          </Text>
        </>
      ) : null}
      {probing && models.length === 0 ? <ActivityIndicator color={native.secondaryLabel} /> : null}
      {models.length > 0 ? (
        <>
          {!hasCredential ? (
            <MenuPicker
              label={t`Model`}
              choices={models.map((entry) => ({ key: entry.id, label: entry.label }))}
              value={modelId}
              onChange={onSelectModel}
              disabled={busy || probing}
              plain
            />
          ) : null}
          <NativeActionButton
            disabled={busy || probing || !modelId}
            label={saving ? t`Saving…` : hasCredential ? t`Save` : t`Connect`}
            onPress={onConnect}
            prominence={hasCredential ? "secondary" : "primary"}
            style={{ marginTop: 12 }}
          />
          <NativeActionButton
            disabled={busy || probing}
            label={probing ? t`Checking…` : t`Refresh models`}
            onPress={() => void probe.refetch()}
            prominence="secondary"
            style={{ marginTop: 8 }}
          />
        </>
      ) : !probing ? (
        <NativeActionButton
          disabled={busy}
          label={t`Verify`}
          onPress={() => void probe.refetch()}
          prominence="secondary"
          style={{ marginTop: 12 }}
        />
      ) : null}
    </View>
  );
}
