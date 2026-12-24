import { useLingui } from "@lingui/react/macro";
import type { ApprovalRuleChoice } from "@rakazo/core";
import { listSearch, newApprovalRuleEffect } from "@rakazo/core";
import { approvalRulePickerChoices } from "@rakazo/i18n/approval-action";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useLayoutEffect, useMemo, useState } from "react";
import { StyleSheet, Text } from "react-native";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { EmptyState } from "../../components/ui/empty-state";
import { LoadFailure } from "../../components/ui/load-failure";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useThemedStyles } from "../../lib/native/native";
import { queryClient, targetRpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { settingsTarget } from "../../lib/query/settings-target";

/**
 * Picks the built-in tool a new rule names, searchable from the header, so nobody types a tool's
 * name. One bot's rules can also cover every site. The rules screen moves the rule it adds.
 */
export default function AddApprovalRule() {
  const { spaceId, botId } = useLocalSearchParams<{ spaceId?: string; botId?: string }>();
  const target = useMemo(() => settingsTarget(spaceId), [spaceId]);
  const scope = botId ? { botId } : target.scope;
  const { t } = useLingui();
  const router = useRouter();
  const navigation = useNavigation();
  const styles = useThemedStyles(createStyles);
  const rulesRead = targetRpcQuery(target, "approvalRules/list", { scope });
  // Shows the list the rules screen holds, and reads it again as the picker opens.
  const rulesQuery = useScreenQuery(rulesRead);
  const choices = useMemo(
    () => (rulesQuery.data ? approvalRulePickerChoices(rulesQuery.data, Boolean(botId)) : null),
    [rulesQuery.data, botId],
  );
  const [query, setQuery] = useState("");
  const add = useSave({
    target,
    save: (choice: ApprovalRuleChoice, send) =>
      send("approvalRules/set", {
        scope,
        effect: newApprovalRuleEffect(choice),
        matchKind: choice.matchKind,
        matchValue: choice.matchValue,
      }),
    // The picker leaves out tools that have a rule, so its list is read again with the save.
    stale: [rulesRead.queryKey],
    onSaved: () => {
      // Opened by a link as the first screen, there is nothing to go back to.
      if (router.canGoBack()) router.back();
      else
        router.replace({
          pathname: "/approvals",
          params: { ...(spaceId ? { spaceId } : {}), ...(botId ? { botId } : {}) },
        });
    },
    closesScreen: true,
  });
  const pending = add.pending;
  const loadError = rulesQuery.error
    ? errorText(rulesQuery.error, t`Something went wrong. Try again.`)
    : null;
  const error = add.error ? errorText(add.error, t`Could not save that preference`) : loadError;

  useLayoutEffect(() => {
    navigation.setOptions({
      headerSearchBarOptions: {
        placeholder: t`Search tools`,
        hideWhenScrolling: false,
        autoCapitalize: "none",
        onChangeText: (event: { nativeEvent: { text: string } }) =>
          setQuery(event.nativeEvent.text),
        onCancelButtonPress: () => setQuery(""),
        onClose: () => setQuery(""),
      },
    });
  }, [navigation, t]);

  const { visible } = listSearch(choices ?? [], query, {
    text: (choice) => [choice.label, choice.matchValue],
  });
  const row = (choice: ApprovalRuleChoice) => (
    <SettingsRow
      key={`${choice.matchKind}:${choice.matchValue}`}
      accessibilityRole="button"
      disabled={pending}
      onPress={() => add.run(choice)}
      title={choice.label}
    />
  );

  return (
    <SettingsScreen keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      {error && !choices ? (
        <LoadFailure
          message={error}
          onRetry={() => void queryClient.resetQueries({ queryKey: rulesRead.queryKey })}
        />
      ) : error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {choices && visible.length === 0 ? (
        <EmptyState message={t`No matches`} />
      ) : (
        <SettingsGroup>{visible.map(row)}</SettingsGroup>
      )}
    </SettingsScreen>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    content: { width: "100%", padding: 20, gap: 24, paddingBottom: 40 },
    error: { color: tokens.destructive, fontSize: 14 },
  });
}
