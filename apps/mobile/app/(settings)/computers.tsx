import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { UserDeviceSummary } from "@rakazo/contracts";
import { USER_DEVICE_NAME_MAX_LENGTH } from "@rakazo/contracts";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTextEditDialog } from "../../components/bots/profile-edit-dialog";
import { ComputerSizeRow, computerSizeRead } from "../../components/computers/computer-size-row";
import { NativeActionButton } from "../../components/native/native-action-button";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import {
  listUserDevices,
  removeUserDevice,
  renameUserDevice,
} from "../../lib/account/user-devices";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { accountQuery, queryClient, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";

export default function ComputersSettings() {
  const sideInsets = useSideInsets();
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
  const rename = useTextEditDialog(t`Rename`, USER_DEVICE_NAME_MAX_LENGTH);
  const renaming = useSave({
    target: ACCOUNT_SETTINGS,
    stale: [devicesRead.queryKey],
    save: ({ device, name }: { device: UserDeviceSummary; name: string }) =>
      renameUserDevice(device.deviceId, name),
  });
  const busy = removal.pending || renaming.pending;
  // A removal in flight already reads as gone.
  const devices = devicesQuery.data?.filter(
    (device) => !(removal.pending && removal.input?.deviceId === device.deviceId),
  );
  const loadFailure = devicesQuery.error ?? cloudQuery.error;
  const loadError = loadFailure ? errorText(loadFailure, t`Could not load`) : null;
  const error = removal.error
    ? errorText(removal.error, t`Could not remove`)
    : renaming.error
      ? errorText(renaming.error, t`Could not rename`)
      : loadError;

  async function refresh() {
    setRefreshing(true);
    removal.reset();
    renaming.reset();
    await Promise.all([devicesQuery.refetch(), cloudQuery.refetch()]);
    setRefreshing(false);
  }

  function act(device: UserDeviceSummary, action: string) {
    if (busy) return;
    if (action === "remove") confirmRemove(device);
    else if (action === "rename")
      rename.ask(device.name, (name) => {
        if (!name || name === device.name) return;
        removal.reset();
        renaming.run({ device, name });
      });
  }

  function confirmRemove(device: UserDeviceSummary) {
    if (busy) return;
    Alert.alert(
      t`Remove ${device.name}?`,
      t`This computer will stop running bots for your account`,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Remove`,
          style: "destructive",
          onPress: () => {
            renaming.reset();
            removal.run(device);
          },
        },
      ],
    );
  }

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
      >
        {!devices && !error ? (
          <ActivityIndicator color={native.secondaryLabel} accessibilityLabel={t`Loading…`} />
        ) : null}
        {cloud ? (
          <SettingsGroup>
            <ComputerSizeRow target={ACCOUNT_SETTINGS} setting={cloud} />
          </SettingsGroup>
        ) : null}
        {devices?.length === 0 && cloud === null ? (
          <Text style={styles.secondary}>{t`No paired computers`}</Text>
        ) : null}
        {devices?.length ? (
          <SettingsGroup label={cloud ? t`Your devices` : undefined}>
            {devices.map((device) => {
              const status = device.connected ? t`Connected` : t`Offline`;
              return (
                <MenuView
                  key={device.deviceId}
                  title={device.name}
                  colorScheme={resolveMobileAppearance()}
                  actions={[
                    { id: "rename", title: t`Rename`, image: "pencil" },
                    {
                      id: "remove",
                      title: t`Remove`,
                      image: "trash",
                      attributes: { destructive: true },
                    },
                  ]}
                  onPressAction={({ nativeEvent }) => act(device, nativeEvent.event)}
                >
                  {/* The menu opens on tap; screen readers reach the same choices as actions. */}
                  <SettingsRow
                    accessible
                    accessibilityLabel={`${device.name}, ${status}`}
                    accessibilityState={{ disabled: busy }}
                    accessibilityActions={[
                      { name: "rename", label: t`Rename` },
                      { name: "remove", label: t`Remove` },
                    ]}
                    onAccessibilityAction={({ nativeEvent }) => act(device, nativeEvent.actionName)}
                    dimmed={busy}
                    title={device.name}
                    value={status}
                  />
                </MenuView>
              );
            })}
          </SettingsGroup>
        ) : null}
        {rename.dialog}
        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
        {loadError ? (
          <NativeActionButton
            fill={false}
            label={t`Retry`}
            onPress={() => void Promise.all([devicesQuery.refetch(), cloudQuery.refetch()])}
            prominence="secondary"
          />
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32, gap: 16 },
    secondary: { color: native.secondaryLabel, fontSize: 15 },
    error: { color: tokens.destructive, fontSize: 15 },
  });
}
