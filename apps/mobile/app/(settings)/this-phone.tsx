import { useLingui } from "@lingui/react/macro";
import { APP_USAGE_TODAY, phoneAliasSchema } from "@rakazo/contracts";
import { refreshQueriesAfterSignal } from "@rakazo/core";
import type { QueryKey } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { Alert, ScrollView } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitch,
  useStackedSettings,
} from "../../components/settings/settings-group";
import { TextFieldDialog } from "../../components/ui/name-dialog";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import {
  appUsageSupported,
  hasUsageAccess,
  openUsageAccessSettings,
} from "../../lib/devices/app-usage";
import {
  loadPhoneCredential,
  phoneCredentialId,
  readThisPhone,
  setAppUsageGrant,
  subscribePhoneCredential,
} from "../../lib/devices/paired-phone";
import type { PhoneAliasTarget } from "../../lib/devices/this-phone-alias";
import { phoneAliasChange, phoneAliasTarget } from "../../lib/devices/this-phone-alias";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useThemedStyles } from "../../lib/native/native";
import { accountQuery, queryClient, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { createSettingsPageStyles } from "../../lib/settings/settings-page-styles";

export default function ThisPhone() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const styles = useThemedStyles(createSettingsPageStyles);
  const stacked = useStackedSettings();
  // Read again on return from Android's settings, where Usage access is turned on.
  const phoneRead = accountQuery("thisPhone", readThisPhone);
  const state = useScreenQuery(phoneRead);
  const phone = state.data;
  const localId = useSyncExternalStore(subscribePhoneCredential, phoneCredentialId);
  const target =
    appUsageSupported && state.isSuccess ? phoneAliasTarget(state.data, localId) : null;
  useSpaceChanges(
    "preferences",
    () => refreshQueriesAfterSignal(queryClient, { queryKey: phoneRead.queryKey }),
    Boolean(localId),
    { onForeground: false },
  );
  // Pairing is not an rpc, so this save also writes through the pairing route.
  const change = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (granted: boolean, send) => {
      const saved = await setAppUsageGrant(granted, send);
      queryClient.setQueryData(phoneRead.queryKey, { ...saved, usageAccess: hasUsageAccess() });
      return saved;
    },
    stale: [phoneRead.queryKey],
    onSaved: (_saved, granted) => {
      if (granted && !hasUsageAccess()) openUsageAccessSettings();
    },
    onFailed: (cause) => Alert.alert(t`This phone`, errorText(cause, t`Could not save`)),
  });
  const granted = change.pending
    ? change.input === true
    : Boolean(phone?.grants.includes(APP_USAGE_TODAY));

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={[styles.content, stacked && styles.compactContent]}
        contentInsetAdjustmentBehavior="automatic"
      >
        {phone ? (
          <SettingsGroup>
            <SettingsSwitch
              label={t`Let bots read app usage`}
              value={granted}
              disabled={change.pending}
              onChange={(next) => change.run(next)}
            />
            {granted && !phone.usageAccess && !change.pending ? (
              <SettingsRow
                title={t`Allow usage access`}
                chevron="right"
                onPress={() => openUsageAccessSettings()}
              />
            ) : null}
            {target ? (
              <PhoneAliasRow
                key={JSON.stringify([phoneRead.queryKey, target])}
                phoneKey={phoneRead.queryKey}
                target={target}
                name={phone.name ?? t`This phone`}
              />
            ) : null}
          </SettingsGroup>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function PhoneAliasRow({
  phoneKey,
  target,
  name,
}: {
  phoneKey: QueryKey;
  target: PhoneAliasTarget;
  name: string;
}) {
  const { t } = useLingui();
  const alias = target.expectedAlias;
  const [draft, setDraft] = useState<string | null>(null);
  const save = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (value: string | null, send) =>
      send("devices/setPhoneAlias", phoneAliasChange(target, await loadPhoneCredential(), value)),
    stale: [phoneKey],
    onSaved: () => setDraft(null),
    onFailed: (cause) => {
      Alert.alert(t`Phone alias`, errorText(cause, t`Could not save`));
      void queryClient.invalidateQueries({ queryKey: phoneKey });
    },
  });
  return (
    <>
      <SettingsRow
        title={t`Phone alias`}
        value={alias ?? undefined}
        chevron="right"
        disabled={save.pending}
        onPress={() => setDraft(alias ?? "")}
      />
      {draft !== null ? (
        <TextFieldDialog
          title={name}
          label={t`Phone alias`}
          value={draft}
          input={{ maxLength: phoneAliasSchema.maxLength ?? undefined, selectTextOnFocus: true }}
          saving={save.pending}
          error={null}
          onChange={setDraft}
          onClose={() => {
            if (!save.pending) setDraft(null);
          }}
          onSubmit={(value) => {
            if (value.trim() === alias) setDraft(null);
            else save.run(value);
          }}
          submitLabel={t`Save`}
          extraAction={alias ? { label: t`Clear alias`, onPress: () => save.run(null) } : undefined}
        />
      ) : null}
    </>
  );
}
