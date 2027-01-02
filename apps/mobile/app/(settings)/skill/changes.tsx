import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { AgentSkillEdit } from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { skillEditorName } from "@rakazo/i18n/skill-editor";
import { useQuery } from "@tanstack/react-query";
import { Redirect, useLocalSearchParams } from "expo-router";
import { Alert, Platform, StyleSheet, Text, View } from "react-native";
import { NativeActionButton } from "../../../components/native/native-action-button";
import { SettingsGroup } from "../../../components/settings/settings-group";
import { SettingsScreen } from "../../../components/settings/settings-screen";
import { LoadFailure } from "../../../components/ui/load-failure";
import { LoadingIndicator } from "../../../components/ui/loading-indicator";
import { errorText } from "../../../lib/api/user-error";
import { mobileTokens } from "../../../lib/appearance/appearance";
import { withAlpha } from "../../../lib/appearance/ripple";
import { formatActivityRelativeTime } from "../../../lib/inbox/activity";
import { native, useThemedStyles } from "../../../lib/native/native";
import { formRead, queryClient, rpcQuery, useSave } from "../../../lib/query/query";

export default function SkillChangesRoute() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  return id ? <SkillChanges key={id} id={id} /> : <Redirect href="/skills" />;
}

/** Each edit to a skill, with roll back or redo on the bot's latest one. */
function SkillChanges({ id }: { id: string }) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const read = formRead(rpcQuery("agentSkills/history", { skillId: id }));
  const history = useQuery(read, queryClient);
  const skillRead = formRead(rpcQuery("agentSkills/get", { skillId: id }));
  const skill = useQuery(skillRead, queryClient);
  const name = skill.data?.name;
  const toggle = useSave({
    save: (edit: AgentSkillEdit, send) =>
      send("agentSkills/setEditUndone", { skillId: id, editId: edit.id, undone: !edit.undone }),
    // The skill's screen is still open underneath.
    write: (skill, _edit, set) => set(skillRead.queryKey, () => skill),
    stale: [read.queryKey, formRead(rpcQuery("agentSkills/lastEdit", { skillId: id })).queryKey],
    onFailed: (error) => {
      Alert.alert(errorText(error, t`Could not change this skill`));
      void history.refetch();
      void skill.refetch();
    },
  });

  if (errorCode(skill.error) === "NOT_FOUND")
    return (
      <SettingsScreen contentContainerStyle={styles.content}>
        <Text style={styles.empty}>{t`This skill no longer exists`}</Text>
      </SettingsScreen>
    );
  if (!history.data)
    return (
      <SettingsScreen contentContainerStyle={styles.content}>
        {history.error ? (
          <LoadFailure
            message={errorText(history.error, t`Could not load changes`)}
            onRetry={() => void history.refetch()}
          />
        ) : (
          <LoadingIndicator accessibilityLabel={t`Loading…`} />
        )}
      </SettingsScreen>
    );

  return (
    <SettingsScreen contentContainerStyle={styles.content}>
      {name ? <Text style={styles.name}>{name}</Text> : null}
      {history.data.length === 0 ? <Text style={styles.empty}>{t`No changes yet`}</Text> : null}
      {history.data.map((edit) => (
        <SettingsGroup key={edit.id} label={skillEditorName(edit)}>
          <View style={styles.facts}>
            <Text style={styles.path}>{edit.path ?? "SKILL.md"}</Text>
            <Text style={styles.fact}>{formatActivityRelativeTime(edit.createdAt)}</Text>
            {edit.undone ? <Text style={styles.fact}>{t`Rolled back`}</Text> : null}
            {edit.hiddenChanges ? (
              <Text style={styles.fact}>
                {t`${plural(edit.hiddenChanges, { one: "# changed line not shown", other: "# changed lines not shown" })}`}
              </Text>
            ) : null}
          </View>
          {edit.canToggle ? (
            <View style={styles.action}>
              <NativeActionButton
                disabled={toggle.pending}
                label={edit.undone ? t`Redo` : t`Roll back`}
                onPress={() => toggle.run(edit)}
              />
            </View>
          ) : null}
          <View style={styles.lines}>
            {edit.lines.length === 0 ? (
              <Text style={[styles.line, styles.gap]}>{t`Empty file`}</Text>
            ) : null}
            {edit.lines.map((line, index) => (
              <Text
                key={index}
                style={[
                  styles.line,
                  line.kind === "added" && styles.added,
                  line.kind === "removed" && styles.removed,
                  line.kind === "gap" && styles.gap,
                ]}
              >
                {line.kind === "gap" ? "…" : `${MARKS[line.kind]} ${line.text}`}
              </Text>
            ))}
          </View>
        </SettingsGroup>
      ))}
    </SettingsScreen>
  );
}

const MARKS = { same: " ", added: "+", removed: "−" } as const;

function createStyles() {
  const colors = mobileTokens();
  const fontFamily = Platform.OS === "ios" ? "Menlo" : "monospace";
  return StyleSheet.create({
    content: { padding: 16, gap: 24 },
    facts: { flexDirection: "row", flexWrap: "wrap", columnGap: 10, padding: 12 },
    path: { color: native.label, fontFamily, fontSize: 13 },
    fact: { color: native.secondaryLabel, fontSize: 13 },
    lines: { paddingBottom: 12 },
    line: {
      color: native.label,
      fontFamily,
      fontSize: 13,
      lineHeight: 18,
      paddingHorizontal: 12,
    },
    added: { backgroundColor: withAlpha(colors.success, 0.15) },
    removed: { backgroundColor: withAlpha(colors.destructive, 0.15) },
    gap: { color: native.secondaryLabel, backgroundColor: native.fill },
    action: { padding: 12 },
    empty: { color: native.secondaryLabel, fontSize: 15, textAlign: "center" },
    name: { color: native.secondaryLabel, fontSize: 15 },
  });
}
