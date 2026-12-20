import { useLingui } from "@lingui/react/macro";
import type { UserDeviceSummary } from "@rakazo/contracts";
import { useState } from "react";
import { Alert, RefreshControl, StyleSheet, Text } from "react-native";
import { ComputerSizeRow, computerSizeRead } from "../../components/computers/computer-size-row";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { listUserDevices, removeUserDevice } from "../../lib/account/user-devices";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { native, useThemedStyles } from "../../lib/native/native";
import { accountQuery, queryClient, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";

export default function ComputersSettings() {
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const devicesRead = accountQuery("userDevices", listUserDevices);
  const devicesQuery = useScreenQuery(devicesRead);
  const cloudQuery = useScreenQuery(computerSizeRead(ACCOUNT_SETTINGS));
  const cloud = cloudQuery.data;
  const [refreshing, setRefreshing] = useState(false);

  // Paired devices are not an rpc, so this save writes through their own route.
  const removal = useSave({
    target: ACCOUNT_SETTINGS,
    stale: [devicesRead.queryKey],
    save: async (device: UserDeviceSummary) => {
      await removeUserDevice(device.deviceId);
      // Gone even if the read that follows fails.
      queryClient.setQueryData(devicesRead.queryKey, (listed) =>
        listed?.filter((kept) => kept.deviceId !== device.deviceId),
      );
    },
  });
  // A removal in flight already reads as gone.
  const devices = devicesQuery.data?.filter(
    (device) => !(removal.pending && removal.input?.deviceId === device.deviceId),
  );
  const loadFailure = devicesQuery.error ?? cloudQuery.error;
  const loadError = loadFailure ? errorText(loadFailure, t`Could not load`) : null;
  const error = removal.error ? errorText(removal.error, t`Could not remove`) : loadError;

  async function refresh() {
    setRefreshing(true);
    removal.reset();
    await Promise.all([devicesQuery.refetch(), cloudQuery.refetch()]);
    setRefreshing(false);
  }

  function confirmRemove(device: UserDeviceSummary) {
    if (removal.pending) return;
    Alert.alert(
      t`Remove ${device.name}?`,
      t`This computer will stop running bots for your account`,
      [
        { text: t`Cancel`, style: "cancel" },
        { text: t`Remove`, style: "destructive", onPress: () => removal.run(device) },
      ],
    );
  }

  return (
    <SettingsScreen
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
    >
      {!devices && !error ? <LoadingIndicator accessibilityLabel={t`Loading…`} /> : null}
      {cloud ? (
        <SettingsGroup>
          <ComputerSizeRow target={ACCOUNT_SETTINGS} setting={cloud} />
        </SettingsGroup>
      ) : null}
      {devices?.length === 0 && cloud === null ? (
        <Text style={[styles.secondary, { textAlign: "center", paddingVertical: 32 }]}>
          {t`No paired computers`}
        </Text>
      ) : null}
      {devices?.length ? (
        <SettingsGroup label={cloud ? t`Your devices` : undefined}>
          {devices.map((device) => {
            const status = device.connected ? t`Connected` : t`Offline`;
            return (
              <SettingsRow
                key={device.deviceId}
                accessibilityRole="button"
                accessibilityLabel={t`Remove ${device.name}, ${status}`}
                disabled={removal.pending}
                onPress={() => confirmRemove(device)}
                title={device.name}
                value={status}
              />
            );
          })}
        </SettingsGroup>
      ) : null}
      {removal.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : loadError ? (
        <LoadFailure
          message={loadError}
          onRetry={() => void Promise.all([devicesQuery.refetch(), cloudQuery.refetch()])}
        />
      ) : null}
    </SettingsScreen>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    content: { gap: 16 },
    secondary: { color: native.secondaryLabel, fontSize: 15 },
    error: { color: tokens.destructive, fontSize: 15 },
  });
}
