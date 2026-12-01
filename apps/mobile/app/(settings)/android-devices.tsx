import { useLingui } from "@lingui/react/macro";
import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Alert, AppState, Platform, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { currentApiBase, subscribeApiBase } from "../../lib/api/api";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  subscribeSessionGeneration,
} from "../../lib/api/session";
import type { AndroidSettings } from "../../lib/devices/android-device-settings";
import {
  allowThisAndroidUsage,
  listAndroidDevices,
  pairThisAndroid,
  readAndroidGrant,
  readAndroidSettings,
  readThisAndroid,
  revokeAndroidGrant,
  setThisAndroidConsent,
} from "../../lib/devices/android-device-settings";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useThemedStyles } from "../../lib/native/native";
import { accountQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { createSettingsPageStyles } from "../../lib/settings/settings-page-styles";

function grantQuery(scope: AndroidSettings, id: string) {
  return accountQuery(`androidUsageGrant:${id}`, () => readAndroidGrant(scope, id));
}

function readySession() {
  const generation = currentSessionGeneration();
  return generation === currentReadySessionGeneration() ? generation : null;
}

export default function AndroidDevices() {
  const { t } = useLingui();
  const server = useSyncExternalStore(subscribeApiBase, currentApiBase, currentApiBase);
  const session = useSyncExternalStore(subscribeSessionGeneration, readySession, readySession);
  const available = useScreenQuery(accountQuery("androidSettings", readAndroidSettings), {
    enabled: session !== null,
  });
  const styles = useThemedStyles(createSettingsPageStyles);
  const insets = useSideInsets();
  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={insets}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
      >
        {session === null || available.isPending ? (
          <ActivityIndicator accessibilityLabel={t`Loading…`} />
        ) : available.isError ? (
          <SettingsRow
            title={t`Could not load`}
            value={t`Retry`}
            onPress={() => void available.refetch()}
          />
        ) : available.data === null ? (
          <Text style={styles.error}>{t`Android device settings are unavailable`}</Text>
        ) : (
          <DeviceList key={JSON.stringify([server, session])} scope={available.data} />
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function useCaptureVisit(scope: AndroidSettings) {
  const focused = useRef<symbol | null>(null);
  useFocusEffect(
    useCallback(() => {
      focused.current = Symbol();
      return () => {
        focused.current = null;
      };
    }, []),
  );
  return () => {
    const visit = focused.current;
    return () =>
      visit !== null &&
      focused.current === visit &&
      scope.apiBase === currentApiBase() &&
      scope.sessionGeneration === currentSessionGeneration() &&
      AppState.currentState === "active";
  };
}

function DeviceList({ scope }: { scope: AndroidSettings }) {
  const { t } = useLingui();
  const [selected, select] = useState<string | null>(null);
  const read = accountQuery("pairedAndroidDevices", () => listAndroidDevices(scope));
  const query = useScreenQuery(read);
  const device = query.data?.find((entry) => entry.id === selected);
  return (
    <>
      {Platform.OS === "android" ? <ThisPhone scope={scope} listKey={read.queryKey} /> : null}
      {query.isError ? (
        <SettingsRow
          title={t`Could not load devices`}
          value={t`Retry`}
          onPress={() => void query.refetch()}
        />
      ) : query.data === undefined ? (
        <ActivityIndicator accessibilityLabel={t`Loading…`} />
      ) : query.data.length > 0 ? (
        <SettingsGroup label={t`Paired devices`}>
          {query.data.map((entry) => (
            <SettingsRow
              key={entry.id}
              title={entry.name}
              chevron="right"
              accessibilityState={{ selected: entry.id === selected }}
              onPress={() => select(entry.id === selected ? null : entry.id)}
            />
          ))}
        </SettingsGroup>
      ) : (
        <SettingsRow title={t`No paired Android devices`} />
      )}
      {!query.isError && device ? <GrantRow key={device.id} scope={scope} device={device} /> : null}
    </>
  );
}

function ThisPhone({ scope, listKey }: { scope: AndroidSettings; listKey: readonly unknown[] }) {
  const { t } = useLingui();
  const captureVisit = useCaptureVisit(scope);
  const read = accountQuery("thisAndroidDevice", () => readThisAndroid(scope));
  const query = useScreenQuery(read);
  const device = query.data;
  const action = useSave({
    target: ACCOUNT_SETTINGS,
    stale: [
      read.queryKey,
      listKey,
      ...(device?.paired ? [grantQuery(scope, device.id).queryKey] : []),
    ],
    save: async () => {
      const current = captureVisit();
      if (!current() || !device) return;
      if (!device.paired) {
        const name = Platform.OS === "android" ? Platform.constants.Model.trim().slice(0, 80) : "";
        await pairThisAndroid(scope, name || t`Android phone`, device.retiredId, current);
      } else {
        await setThisAndroidConsent(scope, device.id, !device.enabled, current);
      }
    },
  });
  if (query.isError)
    return (
      <SettingsRow
        title={t`Could not load this phone`}
        value={t`Retry`}
        onPress={() => void query.refetch()}
      />
    );
  if (!device) return null;
  return (
    <SettingsGroup label={t`This phone`}>
      <SettingsRow
        title={
          !device.paired
            ? t`Pair this phone`
            : device.enabled
              ? t`Disable device access`
              : t`Enable device access`
        }
        detail={action.error ? t`Could not update this phone` : undefined}
        disabled={action.pending || query.isFetching}
        accessibilityState={{ busy: action.pending }}
        onPress={() => action.run()}
      />
    </SettingsGroup>
  );
}

function GrantRow({
  scope,
  device,
}: {
  scope: AndroidSettings;
  device: { id: string; name: string };
}) {
  const { t } = useLingui();
  const captureVisit = useCaptureVisit(scope);
  const read = grantQuery(scope, device.id);
  const query = useScreenQuery(read);
  const revoke = useSave({
    target: ACCOUNT_SETTINGS,
    stale: [read.queryKey],
    save: () => revokeAndroidGrant(scope, device.id),
  });
  const phone = useScreenQuery(
    accountQuery("thisAndroidDevice", () => readThisAndroid(scope)),
    { enabled: Platform.OS === "android", onFocus: false, onForeground: false },
  );
  const mayAllow =
    Platform.OS === "android" &&
    !phone.isError &&
    phone.data?.paired &&
    phone.data.id === device.id &&
    phone.data.enabled;
  const allow = useSave({
    target: ACCOUNT_SETTINGS,
    stale: [read.queryKey],
    save: () => allowThisAndroidUsage(scope, device.id, captureVisit()),
  });
  if (query.isError)
    return (
      <SettingsRow
        title={t`Could not load app usage access`}
        value={t`Retry`}
        onPress={() => void query.refetch()}
      />
    );
  if (!query.data) return null;
  const confirmed = query.data === "confirmed";
  return (
    <SettingsGroup label={device.name}>
      <SettingsRow
        title={t`App usage access`}
        value={confirmed ? t`Confirmed` : t`Not confirmed`}
      />
      {confirmed ? (
        <SettingsRow
          title={t`Revoke app usage access`}
          destructive
          disabled={revoke.pending || query.isFetching}
          accessibilityState={{ busy: revoke.pending }}
          detail={revoke.error ? t`Could not revoke access` : undefined}
          onPress={() => {
            const current = captureVisit();
            Alert.alert(t`Revoke app usage access?`, device.name, [
              { text: t`Cancel`, style: "cancel" },
              { text: t`Revoke`, style: "destructive", onPress: () => current() && revoke.run() },
            ]);
          }}
        />
      ) : mayAllow ? (
        <SettingsRow
          title={t`Allow app usage access`}
          disabled={allow.pending || query.isFetching}
          accessibilityState={{ busy: allow.pending }}
          detail={allow.error ? t`Could not allow access` : undefined}
          onPress={() => allow.run()}
        />
      ) : null}
    </SettingsGroup>
  );
}
