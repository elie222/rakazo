import { useLingui } from "@lingui/react/macro";
import { useSkillImport } from "@rakazo/chat-ui/skill-import";
import type { SkillPreview } from "@rakazo/contracts";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { native, useThemedStyles } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeActionButton } from "../native/native-action-button";
import { LoadFailure } from "../ui/load-failure";

const previewOptions = { timeoutMs: 30_000 };

export function SkillImport() {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const state = useSkillImport();
  const storesRead = rpcQuery("agentSkills/stores");
  const stores = useScreenQuery(storesRead);
  const preview = useSave({
    save: async (zip: boolean, send) => {
      if (!zip) return send("agentSkills/preview", state.source(), previewOptions);
      const picker = await import("expo-document-picker");
      const { File } = await import("expo-file-system");
      const result = await picker.getDocumentAsync({
        type: ["application/zip", "application/x-zip-compressed", "application/octet-stream"],
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets[0]) return null;
      const file = new File(result.assets[0].uri);
      try {
        return await send(
          "agentSkills/preview",
          await state.archive(file.size, () => file.base64(), t`Choose a ZIP up to 8 MB.`),
          previewOptions,
        );
      } finally {
        if (file.exists) file.delete();
      }
    },
    onSaved: (result) => {
      if (result) state.show(result);
    },
  });
  const bookmark = useSave({
    save: (saved: boolean, send) => send("agentSkills/setStore", { url: state.url, saved }),
    stale: [storesRead.queryKey],
    onSaved: state.didBookmark,
  });
  const add = useSave({
    save: (skill: SkillPreview, send) => send("agentSkills/create", { content: skill.content }),
    stale: [rpcQuery("agentSkills/list").queryKey],
    onSaved: (_, skill) => state.markAdded(skill.name),
  });
  const { busy, failure, saved, change } = state.controls(stores.data, preview, bookmark, add);
  return (
    <View style={styles.card}>
      {state.skills.length ? (
        <>
          <NativeActionButton
            label={t`Change source`}
            disabled={busy}
            prominence="secondary"
            onPress={() => {
              add.reset();
              state.show([]);
            }}
          />
          {state.skills.length > 1
            ? state.skills.map((skill) => (
                <NativeActionButton
                  key={skill.name}
                  label={state.added.includes(skill.name) ? t`${skill.name} (added)` : skill.name}
                  prominence="secondary"
                  disabled={busy || state.added.includes(skill.name)}
                  onPress={() => {
                    add.reset();
                    state.select(skill);
                  }}
                />
              ))
            : null}
          {state.selected ? (
            <>
              <Text
                style={styles.secondary}
              >{t`Only add instructions you trust. They can guide how agents use your tools and data.`}</Text>
              <Text selectable style={styles.text}>
                {state.selected.content}
              </Text>
              <NativeActionButton
                label={t`Add skill`}
                disabled={busy}
                onPress={() => {
                  if (state.selected) add.run(state.selected);
                }}
              />
            </>
          ) : state.added.length === state.skills.length ? (
            <Text style={styles.text}>{t`Skills added`}</Text>
          ) : null}
        </>
      ) : (
        <>
          {stores.error ? (
            <LoadFailure
              message={t`Could not load stores.`}
              onRetry={() => void stores.refetch()}
            />
          ) : null}
          {stores.data?.length ? <Text style={styles.text}>{t`Saved stores`}</Text> : null}
          {stores.data?.map((url) => (
            <NativeActionButton
              key={url}
              label={url}
              prominence="secondary"
              disabled={busy}
              onPress={() => change(url)}
            />
          ))}
          <Text style={styles.text}>{t`GitHub, GitLab or store URL`}</Text>
          <TextInput
            accessibilityLabel={t`GitHub, GitLab or store URL`}
            style={styles.input}
            placeholder="https://gitlab.com/group/skills"
            placeholderTextColor={native.tertiaryLabel}
            value={state.url}
            onChangeText={change}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            keyboardType="url"
            maxLength={2048}
          />
          {state.url.trim() ? (
            <>
              <TextInput
                style={styles.input}
                accessibilityLabel={t`Access token (optional)`}
                placeholder={t`Access token (optional)`}
                placeholderTextColor={native.tertiaryLabel}
                value={state.token}
                onChangeText={state.setToken}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy}
                maxLength={4096}
              />
              <Text
                style={styles.secondary}
              >{t`Sent once to the source. Only the URL is saved when you save a store.`}</Text>
              <NativeActionButton
                label={t`Preview`}
                disabled={busy}
                onPress={() => preview.run(false)}
              />
              <NativeActionButton
                label={saved ? t`Forget store` : t`Save store`}
                disabled={busy || !stores.data}
                prominence="secondary"
                onPress={() => bookmark.run(!saved)}
              />
            </>
          ) : null}
          <NativeActionButton
            label={t`Upload ZIP`}
            disabled={busy}
            prominence="secondary"
            onPress={() => preview.run(true)}
          />
        </>
      )}
      {preview.pending ? <Text style={styles.secondary}>{t`Reading skills…`}</Text> : null}
      {failure ? (
        <Text accessibilityRole="alert" style={styles.text}>
          {errorText(failure, t`Could not import skills.`)}
        </Text>
      ) : null}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    card: { gap: 10 },
    input: {
      minHeight: 48,
      borderRadius: 12,
      backgroundColor: native.fillPressed,
      color: native.label,
      paddingHorizontal: 14,
      fontSize: 15,
    },
    text: { color: native.label, fontSize: 15 },
    secondary: { color: native.secondaryLabel, fontSize: 13 },
  });
}
