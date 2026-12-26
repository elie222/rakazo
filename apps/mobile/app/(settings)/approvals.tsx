import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { ActionApprovalRule } from "@rakazo/contracts";
import {
  APPROVAL_RULE_EFFECTS,
  approvalRuleApplies,
  approvalRuleEffectChoices,
  approvalRulePath,
  withSavedApprovalRule,
} from "@rakazo/core";
import { approvalRuleTitle } from "@rakazo/i18n/approval-settings";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo } from "react";
import { StyleSheet, Text } from "react-native";
import {
  SettingsFooter,
  SettingsGroup,
  SettingsRow,
} from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { EmptyState } from "../../components/ui/empty-state";
import { LoadFailure } from "../../components/ui/load-failure";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useResolvedAppearance, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { queryClient, targetRpcQuery, useSave } from "../../lib/query/query";
import { settingsTarget } from "../../lib/query/settings-target";

type RuleAction = ActionApprovalRule["effect"] | "remove";

/**
 * The apps, tools and sites allowed, asked about or blocked, grouped by which. Rules come from
 * approval cards or are picked from a list; the approval mode itself is a row in settings. Opened
 * with a Space, it edits that Space's override instead of the account's; with a bot too, only the
 * member's own rules for that bot.
 */
export default function ApprovalRules() {
  const { spaceId, botId, name } = useLocalSearchParams<{
    spaceId?: string;
    botId?: string;
    name?: string;
  }>();
  const target = useMemo(() => settingsTarget(spaceId), [spaceId]);
  const scope = botId ? { botId } : target.scope;
  const { t } = useLingui();
  const router = useRouter();
  const colorScheme = useResolvedAppearance();
  const styles = useThemedStyles(createStyles);
  const rulesRead = targetRpcQuery(target, "approvalRules/list", { scope });
  const rulesQuery = useQuery(rulesRead, queryClient);
  const modeQuery = useQuery(
    targetRpcQuery(target, "autoReview/get", botId ? {} : { scope: target.scope }),
    queryClient,
  );
  // Null until the first load lands.
  const rules = rulesQuery.data ?? null;
  // The approval mode, which decides which rules apply. Dims only once a fresh read confirms it,
  // so a failed one never leaves stale dimming.
  const mode = modeQuery.isFetching || modeQuery.isError ? null : (modeQuery.data?.mode ?? null);
  const awayMode =
    modeQuery.isFetching || modeQuery.isError ? null : (modeQuery.data?.awayMode ?? null);
  const loadError = rulesQuery.error
    ? errorText(rulesQuery.error, t`Something went wrong. Try again.`)
    : null;
  const { refetch: refetchRules } = rulesQuery;
  const { refetch: refetchMode } = modeQuery;

  useFocusEffect(
    useCallback(() => {
      void refetchRules();
      void refetchMode();
    }, [refetchRules, refetchMode]),
  );

  const setRules = (update: (current: ActionApprovalRule[]) => ActionApprovalRule[]) =>
    queryClient.setQueryData(rulesRead.queryKey, (current) => current && update(current));

  const change = useSave({
    target,
    save: async ({ rule, action }: { rule: ActionApprovalRule; action: RuleAction }, send) => {
      // A read that started before a save never shows what it replaced.
      await queryClient.cancelQueries({ queryKey: rulesRead.queryKey });
      // Keeping the rules shown also clears a failed refresh's error.
      setRules((current) => current);
      if (action === "remove") {
        await send("approvalRules/remove", { scope, id: rule.id });
        setRules((current) => current.filter((entry) => entry.id !== rule.id));
        return;
      }
      if (
        action === rule.effect ||
        rule.matchKind === "category" ||
        !approvalRuleEffectChoices(rule).includes(action)
      )
        return;
      const saved = await send("approvalRules/set", {
        scope,
        effect: action,
        matchKind: rule.matchKind,
        matchValue: rule.matchValue,
      });
      setRules((current) => withSavedApprovalRule(current, saved));
    },
  });
  const pending = change.pending;
  const error = change.error ? errorText(change.error, t`Could not save that preference`) : null;

  const canAdd = rules !== null && !loadError;
  useScreenHeader({
    title: name && t`Rules for ${name}`,
    action: canAdd
      ? {
          label: t`Add rule`,
          prominence: "secondary",
          onPress: () =>
            router.push({
              pathname: "/approval-rule-add",
              params: { ...(spaceId && { spaceId }), ...(botId && { botId }) },
            }),
        }
      : null,
  });

  const groupTitles: Record<ActionApprovalRule["effect"], string> = {
    always_allow: t`Always allow`,
    require_approval: t`Always ask`,
    deny: t`Blocked`,
  };
  const groups = APPROVAL_RULE_EFFECTS.map((effect) => ({ effect, title: groupTitles[effect] }));

  const failure = error ?? loadError;
  const shownError = error ?? (rules ? loadError : null);

  return (
    <SettingsScreen contentContainerStyle={styles.content}>
      {failure && !rules ? (
        <LoadFailure
          message={failure}
          onRetry={() => {
            if (change.error) change.reset();
            void queryClient.resetQueries({ queryKey: rulesRead.queryKey });
            void refetchMode();
          }}
        />
      ) : shownError ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {shownError}
        </Text>
      ) : null}
      {botId && !approvalRuleApplies(mode, "require_approval", awayMode) ? (
        <SettingsFooter>{t`Only Block rules apply in Never ask.`}</SettingsFooter>
      ) : null}
      {rules?.length === 0 ? <EmptyState message={t`No rules yet`} /> : null}
      {groups.map(({ effect, title: groupTitle }) => (
        <SettingsGroup key={effect} label={groupTitle}>
          {rules
            ?.filter((rule) => rule.effect === effect)
            .map((rule) => {
              const title = approvalRuleTitle(rule);
              const effects = approvalRuleEffectChoices(rule);
              return (
                <MenuView
                  key={rule.id}
                  actions={[
                    ...groups
                      .filter((group) => effects.includes(group.effect))
                      .map((group) => ({
                        id: group.effect,
                        title: group.title,
                        state: rule.effect === group.effect ? ("on" as const) : ("off" as const),
                      })),
                    {
                      id: "remove",
                      title: t`Remove`,
                      image: "trash",
                      attributes: { destructive: true },
                    },
                  ]}
                  colorScheme={colorScheme}
                  onPressAction={(event) => {
                    const action = event.nativeEvent.event;
                    if (isRuleAction(action)) change.run({ rule, action });
                  }}
                  title={title}
                >
                  <SettingsRow
                    accessible
                    accessibilityRole="button"
                    dimmed={pending || !approvalRuleApplies(mode, effect, awayMode)}
                    title={title}
                    detail={approvalRulePath(rule)}
                  />
                </MenuView>
              );
            })}
        </SettingsGroup>
      ))}
    </SettingsScreen>
  );
}

function isRuleAction(action: string): action is RuleAction {
  return (
    action === "always_allow" ||
    action === "require_approval" ||
    action === "deny" ||
    action === "remove"
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    content: { width: "100%", padding: 20, gap: 24, paddingBottom: 40 },
    error: { color: tokens.destructive, fontSize: 14 },
  });
}
