import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ComputerBrowser, SpaceSetting } from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { computerBrowserPicker } from "@rakazo/i18n/computer-usage";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { Alert, StyleSheet, Text } from "react-native";
import { ComputerSizeRow, computerSizeRead } from "../../components/computers/computer-size-row";
import { NativeSwitch } from "../../components/native/native-switch";
import {
  ApprovalModeRow,
  ApprovalRulesRow,
} from "../../components/settings/approval-settings-rows";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import {
  MeetingActionsGroup,
  SpacePolicyGroup,
} from "../../components/settings/space-policy-group";
import { LoadFailure } from "../../components/ui/load-failure";
import { MenuPicker } from "../../components/ui/menu-picker";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { announceToScreenReader } from "../../lib/native/announce";
import { useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { settingsTarget } from "../../lib/query/settings-target";
import { useApprovalSettings } from "../../lib/settings/approval-settings";

/**
 * A Space follows the account's models, voice, approvals and vault until one is customized for it.
 * Customizing opens the same screen the account uses, editing the Space's own copy; customized
 * approvals show the same rows as the account's, right here.
 */
export default function SpaceSettings() {
  const { spaceId } = useLocalSearchParams<{ spaceId?: string }>();
  const target = useMemo(() => settingsTarget(spaceId), [spaceId]);
  const router = useRouter();
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const isSpace = target.scope === "space";
  const space = isSpace ? target.spaceId : undefined;
  const overridesRead = rpcQuery("spaceSettings/overrides", undefined, space);
  const overridesQuery = useQuery({ ...overridesRead, enabled: isSpace }, queryClient);
  const overrides = overridesQuery.data ?? null;
  const computerSizeQuery = useQuery(
    { ...computerSizeRead(target), enabled: isSpace },
    queryClient,
  );
  const computerSize = computerSizeQuery.data;
  const browserRead = rpcQuery("spaceSettings/browser", undefined, space);
  const {
    data: browser,
    error: browserError,
    refetch: refetchBrowser,
  } = useQuery({ ...browserRead, enabled: isSpace }, queryClient);
  const changeBrowser = useSave({
    target,
    stale: [browserRead.queryKey],
    save: (browser: ComputerBrowser | null, send) => send("spaceSettings/setBrowser", { browser }),
    onFailed: () => Alert.alert(t`Could not change browser`),
  });
  const picker = browser && computerBrowserPicker(browser, changeBrowser);
  const loadError = overridesQuery.error
    ? errorText(overridesQuery.error, t`Something went wrong. Try again.`)
    : null;
  const setOverrides = (next: SpaceSetting[]) =>
    queryClient.setQueryData(overridesRead.queryKey, next);
  const open = (setting: SpaceSetting) =>
    router.push({ pathname: SETTING_SCREENS[setting], params: { spaceId: space } });
  const saveFailure = (failure: Error) => errorText(failure, t`Could not save that preference`);
  const change = useSave({
    target,
    // The answer is the Space's new list, kept even when nobody is left to see it.
    save: async (input: { setting: SpaceSetting; enabled: boolean }, send) => {
      const saved = await send("spaceSettings/setOverride", input);
      await writeSaved(queryClient, overridesRead.queryKey, () => saved);
    },
    onSaved: (_saved, { setting, enabled }) => {
      if (enabled && setting !== "confirmations") open(setting);
    },
    // Each failed save is read out, so a repeat of the same failure is heard again.
    onFailed: (failure) => announceToScreenReader(saveFailure(failure)),
  });
  const pending = change.pending;
  const error = change.error ? saveFailure(change.error) : null;
  // A native switch shows the flip it reported, so keeping a setting on remounts its switch.
  const [kept, setKept] = useState(0);
  const approvals = useApprovalSettings(target, overrides?.includes("confirmations") ?? false);

  const { refetch } = overridesQuery;
  const { refetch: refetchComputerSize } = computerSizeQuery;
  useFocusEffect(
    useCallback(() => {
      if (!isSpace) return;
      void refetch();
      void refetchComputerSize();
      void refetchBrowser();
    }, [isSpace, refetch, refetchComputerSize, refetchBrowser]),
  );

  if (!isSpace) return null;

  function customize(setting: SpaceSetting, enabled: boolean) {
    // Keeping the overrides shown clears a failed refresh's error while this saves.
    if (overrides) setOverrides(overrides);
    change.run({ setting, enabled });
  }

  const row = (setting: SpaceSetting, title: string) => {
    const customized = overrides?.includes(setting) ?? false;
    // Customized approvals are edited in the rows below rather than on a screen of their own.
    const opens = customized && setting !== "confirmations" ? setting : null;
    return (
      <SettingsRow
        key={setting}
        accessibilityRole={opens ? "button" : undefined}
        title={title}
        detail={overrides && !customized ? t`Same as your account` : undefined}
        chevron={opens ? "right" : undefined}
        onPress={opens ? () => open(opens) : undefined}
        trailing={
          <NativeSwitch
            key={kept}
            accessibilityLabel={t`Customize ${ph({ setting: title })}`}
            value={customized}
            // A Space's mode save holds its Approvals switch, so it can't land after a reset.
            disabled={!overrides || pending || (setting === "confirmations" && approvals.pending)}
            onValueChange={(next) => {
              // A Space's own vault is deleted with its override, so turning it off asks first.
              if (setting !== "credentials" || next) return void customize(setting, next);
              Alert.alert(t`Delete this Space's credentials?`, undefined, [
                {
                  text: t`Cancel`,
                  style: "cancel",
                  onPress: () => setKept((count) => count + 1),
                },
                {
                  text: t`Delete`,
                  style: "destructive",
                  onPress: () => void customize(setting, false),
                },
              ]);
            }}
          />
        }
      />
    );
  };

  const failure = error ?? loadError;
  const shownError = error ?? (overrides ? loadError : null);

  return (
    <SettingsScreen contentContainerStyle={styles.content}>
      {failure && !overrides ? (
        <LoadFailure
          message={failure}
          onRetry={() => {
            if (change.error) change.reset();
            void queryClient.resetQueries({ queryKey: overridesRead.queryKey });
          }}
        />
      ) : shownError ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {shownError}
        </Text>
      ) : null}
      <SettingsGroup
        accessibilityLabel={t`Settings for this Space`}
        label={t`Settings for this Space`}
      >
        {row("models", t`Models`)}
        {row("voice", t`Voice`)}
        {row("confirmations", t`Approvals`)}
        {row("credentials", t`Vault`)}
        {computerSize ? (
          <ComputerSizeRow target={target} setting={computerSize} />
        ) : computerSizeQuery.error ? (
          <SettingsRow
            accessibilityRole="button"
            title={t`Computer size`}
            value={t`Retry`}
            detail={errorText(computerSizeQuery.error, t`Could not load`)}
            onPress={() => void refetchComputerSize()}
          />
        ) : null}
      </SettingsGroup>
      {picker ? (
        <SettingsGroup footer={picker.detail}>
          <MenuPicker
            label={picker.label}
            choices={picker.choices}
            value={picker.current}
            disabled={changeBrowser.pending}
            onChange={picker.onChange}
          />
        </SettingsGroup>
      ) : browser === undefined && browserError ? (
        <SettingsGroup>
          <SettingsRow
            accessibilityRole="button"
            title={t`Computer browser`}
            value={t`Retry`}
            detail={errorText(browserError, t`Could not load`)}
            onPress={() => void refetchBrowser()}
          />
        </SettingsGroup>
      ) : null}
      {overrides?.includes("confirmations") ? (
        <SettingsGroup>
          <ApprovalModeRow key="approvals" approvals={approvals} disabled={pending} />
          {approvals.ruleCount ? (
            <ApprovalRulesRow
              key="approval-rules"
              count={approvals.ruleCount}
              disabled={pending}
              onPress={() => open("confirmations")}
            />
          ) : null}
        </SettingsGroup>
      ) : null}
      {space ? <SpacePolicyGroup spaceId={space} target={target} /> : null}
      {space ? <MeetingActionsGroup spaceId={space} target={target} /> : null}
    </SettingsScreen>
  );
}

// Each setting opens the screen the account uses for it; approvals open their rules list.
const SETTING_SCREENS = {
  models: "/models",
  voice: "/voice",
  confirmations: "/approvals",
  credentials: "/vault",
} as const satisfies Record<SpaceSetting, string>;

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    content: { width: "100%", padding: 20, gap: 24, paddingBottom: 40 },
    error: { color: tokens.destructive, fontSize: 14 },
  });
}
