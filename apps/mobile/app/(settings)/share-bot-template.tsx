import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { BotTemplateSharing } from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { BotTemplateAdds } from "../../components/bots/bot-template-adds";
import { NativeActionButton } from "../../components/native/native-action-button";
import { SettingsGroup } from "../../components/settings/settings-group";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { formRead, refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

/**
 * Asks this server's admins to list a bot in Bot templates. Only its configuration is shared,
 * and the owner sees all of it before sending.
 */
export default function ShareBotTemplateScreen() {
  const { botId } = useLocalSearchParams<{ botId: string }>();
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const sharing = useScreenQuery(formRead(rpcQuery("bots/templateSharing", { botId })));
  // Someone else's bot, or one deleted since, stays refused however often it is read again.
  const refused = ["FORBIDDEN", "NOT_FOUND"].includes(String(errorCode(sharing.error)));
  // An admin's decision changes what this screen says about the request.
  useSpaceChanges("botTemplates", () => sharing.refetch(), useIsFocused());

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.secondary}>
          {t`Shares the instructions, scheduled routines and the skills they mention, never chats, memory, files or connections. An admin reviews it first.`}
        </Text>
        {sharing.data ? (
          <ShareForm key={sharing.data.latest?.id ?? "new"} botId={botId} sharing={sharing.data} />
        ) : sharing.error ? (
          <View style={styles.failure}>
            <Text style={styles.error}>{errorText(sharing.error, t`Could not load this bot`)}</Text>
            {refused ? null : (
              <NativeActionButton
                fill={false}
                label={t`Retry`}
                onPress={() => void sharing.refetch()}
                prominence="secondary"
              />
            )}
          </View>
        ) : (
          <ActivityIndicator color={native.secondaryLabel} accessibilityLabel={t`Loading…`} />
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function ShareForm({ botId, sharing }: { botId: string; sharing: BotTemplateSharing }) {
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const { draft, fingerprint, latest, listed } = sharing;
  const [summary, setSummary] = useState(latest?.template.summary ?? "");
  const [sample, setSample] = useState(latest?.template.sample ?? "");
  const [closing, setClosing] = useState(false);
  const stale = [rpcQuery("bots/templateSharing", { botId }).queryKey];
  const share = useSave({
    save: (listing: { summary: string; sample: string }, send) =>
      send("bots/shareTemplate", {
        botId,
        fingerprint,
        ...listing,
        apps: latest?.template.apps ?? [],
      }),
    stale,
    // The bot may have changed since it was shown; read what it shares now before sending again.
    onFailed: () => void refreshRpcQueries("bots/templateSharing"),
    onSaved: () => setClosing(true),
    closesScreen: true,
  });
  const stop = useSave({
    save: (id: string, send) => send("bots/unshareTemplate", { botId: id }),
    stale,
    onSaved: () => setClosing(true),
    closesScreen: true,
  });
  const busy = share.pending || stop.pending || closing;
  const error = share.error ?? stop.error;

  useEffect(() => {
    if (closing) router.back();
  }, [closing, router]);

  const status =
    latest?.status === "pending"
      ? t`Waiting for an admin to review it.`
      : latest?.status === "rejected"
        ? t`Not approved: ${ph({ reason: latest.reason ?? "" })}`
        : null;

  return (
    <>
      {status ? <Text style={styles.secondary}>{status}</Text> : null}
      {listed ? (
        <Text style={styles.secondary}>
          {t`Listed in Bot templates. Changes show once an admin approves them.`}
        </Text>
      ) : null}
      <SettingsGroup label={t`Summary`}>
        <TextInput
          value={summary}
          onChangeText={setSummary}
          accessibilityLabel={t`Summary`}
          placeholder={t`What this bot does, in one line`}
          placeholderTextColor={native.tertiaryLabel}
          maxLength={120}
          editable={!busy}
          style={styles.input}
        />
      </SettingsGroup>
      <SettingsGroup label={t`Example`}>
        <TextInput
          value={sample}
          onChangeText={setSample}
          accessibilityLabel={t`Example`}
          placeholder={t`A message this bot might send`}
          placeholderTextColor={native.tertiaryLabel}
          maxLength={2000}
          editable={!busy}
          multiline
          textAlignVertical="top"
          style={[styles.input, styles.sample]}
        />
      </SettingsGroup>
      <BotTemplateAdds name={draft.name} template={{ ...draft, apps: [] }} />
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {errorText(error, t`Could not share this bot`)}
        </Text>
      ) : null}
      <NativeActionButton
        label={t`Send for review`}
        busy={share.pending}
        disabled={busy || !summary.trim() || !sample.trim()}
        onPress={() => share.run({ summary, sample })}
      />
      {latest || listed ? (
        <NativeActionButton
          fill={false}
          label={t`Stop sharing`}
          disabled={busy}
          onPress={() => stop.run(botId)}
          prominence="destructive"
        />
      ) : null}
    </>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { padding: 16, gap: 14 },
    failure: { gap: 10 },
    input: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      color: native.label,
      fontSize: 16,
    },
    sample: { minHeight: 140 },
    secondary: { color: native.secondaryLabel, fontSize: 15 },
    error: { color: mobileTokens().destructive, fontSize: 13 },
  });
}
