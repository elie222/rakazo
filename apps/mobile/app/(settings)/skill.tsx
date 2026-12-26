import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { canShareWithOrganization } from "@rakazo/core";
import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Platform, StyleSheet, Text, TextInput } from "react-native";
import { NativeActionButton } from "../../components/native/native-action-button";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { announceToScreenReader } from "../../lib/native/announce";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { formRead, queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { activeOrganization, useOrganizations } from "../../lib/spaces/organizations";

const NEW_SKILL_TEMPLATE = `---
name: my-skill
description: What this skill does and when the agent should use it.
---

Steps the agent should follow.
`;

/** One skill's SKILL.md: your own skills are edited here, built-in and plugin skills only read. */
export default function SkillScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  // A different skill in the same screen starts from its own content, never the previous one's.
  return <SkillEditor key={id ?? ""} id={id} />;
}

function SkillEditor({ id }: { id?: string }) {
  const organization = activeOrganization(useOrganizations().data);
  const canShare = canShareWithOrganization(organization);
  const [forOrganization, setForOrganization] = useState(false);

  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const skillRead = formRead(rpcQuery("agentSkills/get", { skillId: id ?? "" }));
  const skillQuery = useQuery({ ...skillRead, enabled: Boolean(id) }, queryClient);
  const skill = skillQuery.data ?? null;
  const loading = skillQuery.isFetching && !skill;
  const [edited, setDraft] = useState<string | null>(null);
  const draft = edited ?? skill?.content ?? (id ? "" : NEW_SKILL_TEMPLATE);
  const saveFailure = (failure: Error) => errorText(failure, t`Could not save skill`);
  const deleteFailure = (failure: Error) => errorText(failure, t`Could not delete skill`);

  const save = useSave({
    save: async (content: string, send) => {
      if (skill) return send("agentSkills/update", { skillId: skill.id, content });
      await send("agentSkills/create", {
        content,
        ...(forOrganization ? { organization: true } : {}),
      });
      return null;
    },
    write: (saved, _content, set) => {
      if (saved) return set(skillRead.queryKey, () => saved);
    },
    onSaved: (saved) => {
      if (saved) setDraft(null);
      else router.back();
    },
    onFailed: (failure) => announceToScreenReader(saveFailure(failure)),
  });
  const remove = useSave({
    save: (skillId: string, send) => send("agentSkills/remove", { skillId }),
    onSaved: () => router.back(),
    onFailed: (failure) => announceToScreenReader(deleteFailure(failure)),
    closesScreen: true,
  });
  const busy = save.pending || remove.pending;
  const error = save.error
    ? saveFailure(save.error)
    : remove.error
      ? deleteFailure(remove.error)
      : skillQuery.error
        ? errorText(skillQuery.error, t`Could not load skill`)
        : null;

  // An existing skill that failed to load must not be saved as a new one.
  const unloaded = Boolean(id) && !skill;
  const readOnly = Boolean(skill?.readOnly);
  const canSave = !unloaded && Boolean(draft.trim()) && draft !== (skill?.content ?? "");

  const canDelete = Boolean(skill && (!readOnly || skill.source === "builtin"));

  function confirmDelete() {
    if (!skill) return;
    Alert.alert(
      skill.source === "builtin"
        ? t`Remove ${ph({ name: skill.name })}?`
        : t`Delete ${ph({ name: skill.name })}?`,
      undefined,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: skill.source === "builtin" ? t`Remove` : t`Delete`,
          style: "destructive",
          onPress: () => {
            save.reset();
            remove.run(skill.id);
          },
        },
      ],
    );
  }

  useScreenHeader({
    title: skill?.name ?? (id ? "" : t`New skill`),
    action: readOnly
      ? null
      : {
          label: t`Save`,
          disabled: !canSave,
          busy,
          onPress: () => {
            remove.reset();
            save.run(draft);
          },
        },
  });

  return (
    <SettingsScreen contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {!id && (canShare || forOrganization) ? (
        <SettingsGroup>
          <SettingsSwitch
            label={t`Share with organization`}
            value={forOrganization}
            onChange={setForOrganization}
            disabled={busy}
          />
        </SettingsGroup>
      ) : null}
      {skill?.organization ? <Text>{t`Organization`}</Text> : null}
      {loading ? (
        <LoadingIndicator accessibilityLabel={t`Loading…`} />
      ) : unloaded ? null : (
        <TextInput
          value={draft}
          onChangeText={(text) => setDraft(text === skill?.content ? null : text)}
          accessibilityLabel="SKILL.md"
          editable={!readOnly && !busy}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          textAlignVertical="top"
          style={styles.editor}
        />
      )}
      {skill && !readOnly && !skill.organization ? (
        <SettingsGroup>
          <SettingsRow
            title={t`See edit history`}
            chevron="right"
            disabled={busy || edited !== null}
            onPress={() => router.push({ pathname: "/skill/changes", params: { id: skill.id } })}
          />
        </SettingsGroup>
      ) : null}
      {unloaded && !loading && error ? (
        <LoadFailure message={error} onRetry={() => void skillQuery.refetch()} />
      ) : error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {canDelete ? (
        <NativeActionButton
          disabled={busy}
          fill={false}
          label={skill?.source === "builtin" ? t`Remove` : t`Delete`}
          onPress={confirmDelete}
          prominence="destructive"
        />
      ) : null}
    </SettingsScreen>
  );
}

function createStyles() {
  return StyleSheet.create({
    content: { padding: 16, gap: 14 },
    editor: {
      minHeight: 320,
      borderRadius: 12,
      backgroundColor: native.fill,
      color: native.label,
      padding: 14,
      fontSize: 14,
      lineHeight: 20,
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    },
    error: { color: mobileTokens().destructive, fontSize: 13 },
  });
}
