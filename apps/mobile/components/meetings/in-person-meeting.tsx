import { useLingui } from "@lingui/react/macro";
import type { MeetingBot, MeetingMessage } from "@rakazo/chat-ui/in-person-meeting";
import { useInPersonMeeting } from "@rakazo/chat-ui/in-person-meeting";

import { meetingTime, recordingStatus } from "@rakazo/i18n/meeting";
import { useIsFocused, usePreventRemove, useRouter } from "expo-router";
import { useEffect, useMemo } from "react";
import { Alert, Text } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useCallActive } from "../../lib/calls/call-session";
import { mobileMeetingDevice } from "../../lib/meetings/recording-device";
import { useMobileTokens } from "../../lib/native/native";
import { useAppForeground } from "../../lib/platform/app-foreground";
import { useSave } from "../../lib/query/query";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";

export function InPersonMeeting({ bot, onClose }: { bot?: MeetingBot; onClose: () => void }) {
  const { t } = useLingui();
  const router = useRouter();
  const tokens = useMobileTokens();
  const focused = useIsFocused();
  const call = useCallActive();
  const spaceId = bot?.spaceId;
  const name = bot?.name;
  const device = useMemo(() => mobileMeetingDevice(spaceId), [spaceId]);
  const send = useSave({
    save: (message: MeetingMessage, request) => request("threads/send", message),
    onSaved: () => router.back(),
    closesScreen: true,
  });
  const foreground = useAppForeground();
  const m = useInPersonMeeting(bot, device, send.run, foreground);
  usePreventRemove(m.active, () => {
    if (m.phase === "recording")
      Alert.alert(t`Stop recording?`, undefined, [
        { text: t`Keep recording`, style: "cancel" },
        { text: t`Stop and save`, onPress: () => m.stop() },
      ]);
  });
  useEffect(() => {
    if (!focused || call) m.interrupt();
  }, [focused, call]);
  const busy = send.pending || m.exporting;
  const status = recordingStatus(m);
  return (
    <>
      {m.phase === "ready" ? (
        <>
          {bot ? (
            <>
              <Text style={{ color: tokens.mutedForeground }}>
                {bot.conversationMode === "private"
                  ? t`Get permission to record, transcribe and send to your private chat with ${name}. A copy of the audio is saved on this device.`
                  : t`Get permission to record, transcribe and send to the shared chat with ${name}. A copy of the audio is saved on this device.`}
              </Text>
              <NativeActionButton
                label={t`Start recording`}
                disabled={call}
                onPress={() => void m.open()}
              />
              <NativeActionButton
                prominence="secondary"
                label={t`Back to meetings`}
                onPress={onClose}
              />
            </>
          ) : null}
          {m.records.length ? (
            <SettingsGroup label={t`Saved on this device`}>
              {m.records.map((r) => (
                <SettingsRow
                  key={r.id}
                  title={meetingTime(r.started)}
                  detail={bot ? undefined : r.botName}
                  chevron="right"
                  onPress={() => void m.open(r)}
                />
              ))}
            </SettingsGroup>
          ) : !bot ? (
            <Text
              style={{ color: tokens.mutedForeground }}
            >{t`No recordings on this device.`}</Text>
          ) : null}
        </>
      ) : null}
      {status ? (
        <Text
          style={{ color: m.problem || m.storageFailed ? tokens.destructive : tokens.foreground }}
        >
          {status}
        </Text>
      ) : null}
      {m.needsRetry ? (
        <>
          <Text style={{ color: tokens.mutedForeground }}>{t`Transcription paused`}</Text>
          <NativeActionButton
            prominence="secondary"
            label={t`Retry transcription`}
            onPress={() => void m.retry()}
          />
        </>
      ) : m.transcribing ? (
        <Text style={{ color: tokens.mutedForeground }}>{t`Transcribing…`}</Text>
      ) : null}
      {send.error ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
          {errorText(send.error, t`Could not send transcript`)}
        </Text>
      ) : null}
      {m.phase === "recording" || m.phase === "starting" ? (
        <>
          {!m.paused ? (
            <NativeActionButton
              label={t`Stop and send`}
              disabled={!m.savedMs}
              onPress={() => m.stop(true)}
            />
          ) : null}
          <NativeActionButton
            prominence="secondary"
            label={t`Stop and save`}
            onPress={() => m.stop()}
          />
        </>
      ) : null}
      {m.phase === "stopped" ? (
        <>
          {bot && m.complete && m.text && !m.tooLong ? (
            <NativeActionButton
              label={t`Send transcript`}
              busy={send.pending}
              disabled={m.exporting}
              onPress={m.submit}
            />
          ) : null}
          <SettingsGroup>
            {m.savedMs ? (
              <SettingsRow
                title={t`Export audio`}
                disabled={busy}
                onPress={() => void m.download()}
              />
            ) : null}
            <SettingsRow
              title={t`Recordings`}
              disabled={busy}
              onPress={() => {
                send.reset();
                void m.back();
              }}
            />
            <SettingsRow
              title={t`Delete recording`}
              disabled={busy}
              onPress={() =>
                Alert.alert(t`Delete this recording and transcript from this device?`, undefined, [
                  { text: t`Cancel`, style: "cancel" },
                  {
                    text: t`Delete`,
                    style: "destructive",
                    onPress: () => {
                      send.reset();
                      void m.back(true);
                    },
                  },
                ])
              }
            />
          </SettingsGroup>
        </>
      ) : null}
      {m.text ? (
        <Text selectable style={{ color: tokens.foreground }}>
          {m.active ? m.text.slice(-500) : m.text}
        </Text>
      ) : null}
    </>
  );
}
