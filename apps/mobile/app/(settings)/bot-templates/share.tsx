import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { BotTemplateSharing } from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { StyleSheet, Text, TextInput } from "react-native";
import { BotTemplateAdds } from "../../../components/bots/bot-template-adds";
import { NativeActionButton } from "../../../components/native/native-action-button";
import { SettingsGroup } from "../../../components/settings/settings-group";
import { SettingsScreen } from "../../../components/settings/settings-screen";
import { LoadFailure } from "../../../components/ui/load-failure";
import { LoadingIndicator } from "../../../components/ui/loading-indicator";
import { useSpaceChanges } from "../../../lib/api/roster-signals";
import { errorText } from "../../../lib/api/user-error";
import { mobileTokens } from "../../../lib/appearance/appearance";
import { native, useThemedStyles } from "../../../lib/native/native";
import { formRead, refreshRpcQueries, rpcQuery, useSave } from "../../../lib/query/query";
import { useScreenQuery } from "../../../lib/query/screen-query";

/**
 * Asks this server's admins to list a bot in Bot templates. Only its configuration is shared,
 * and the owner sees all of it before sending.
 */
export default function ShareBotTemplateScreen() {
  const { botId } = useLocalSearchParams<{ botId: string }>();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const sharing = useScreenQuery(formRead(rpcQuery("bots/templateSharing", { botId })));
  useSpaceChanges("botTemplates", () => refreshRpcQueries("bots/templateSharing"), Boolean(botId));
  // Someone else's bot, or one deleted since, stays refused however often it is read again.
  const refused = ["FORBIDDEN", "NOT_FOUND"].includes(String(errorCode(sharing.error)));
  const failure = errorText(sharing.error, t`Could not load this bot`);

  return (
    <SettingsScreen contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.secondary}>
        {t`Chats, memory, files and connections stay private. An admin reviews it first.`}
      </Text>
      {sharing.data ? (
        <ShareForm botId={botId} sharing={sharing.data} />
      ) : sharing.error ? (
        refused ? (
          <Text style={styles.error}>{failure}</Text>
        ) : (
          <LoadFailure message={failure} onRetry={() => void sharing.refetch()} />
        )
      ) : (
        <LoadingIndicator accessibilityLabel={t`Loading…`} />
      )}
    </SettingsScreen>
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
        : listed
          ? t`Listed in Bot templates.`
          : null;

  return (
    <>
      {status ? <Text style={styles.secondary}>{status}</Text> : null}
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
    content: { padding: 16, gap: 14 },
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
