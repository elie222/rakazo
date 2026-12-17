import { useLingui } from "@lingui/react/macro";
import type { MeetingBot, MeetingMessage } from "@rakazo/chat-ui/in-person-meeting";
import { sendMeetingTranscript, useInPersonMeeting } from "@rakazo/chat-ui/in-person-meeting";

import {
  meetingTime,
  recordingConsent,
  recordingStatus,
  transcriptionPaused,
} from "@rakazo/i18n/meeting";
import { useIsFocused, usePreventRemove, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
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
  const device = useMemo(() => mobileMeetingDevice(spaceId), [spaceId]);
  const send = useSave({
    save: (message: MeetingMessage, request) =>
      sendMeetingTranscript(message, (part) => request("threads/send", part)),
    onSaved: () => router.back(),
    closesScreen: true,
  });
  const foreground = useAppForeground();
  const m = useInPersonMeeting(bot, device, send.run, foreground);
  const [signIn, setSignIn] = useState<() => void>();
  const allowRemoval = usePreventRemove((m.active || m.fileBusy) && !signIn, ({ data, repeat }) => {
    const payload = data.action.payload;
    if (payload && "name" in payload && payload.name === "sign-in") {
      m.interrupt();
      setSignIn(() => repeat);
      allowRemoval();
      return;
    }
    if (m.phase === "recording")
      Alert.alert(t`Stop recording?`, undefined, [
        { text: t`Keep recording`, style: "cancel" },
        { text: t`Stop and save`, onPress: () => m.stop() },
      ]);
  });
  useEffect(() => {
    signIn?.();
  }, [signIn]);
  useEffect(() => {
    if (!focused || call) m.interrupt();
  }, [focused, call]);
  const busy = send.pending || m.fileBusy;
  const status = recordingStatus(m);
  return (
    <>
      {m.phase === "ready" ? (
        <>
          {bot ? (
            <>
              <Text style={{ color: tokens.mutedForeground }}>{recordingConsent(bot)}</Text>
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
          <Text style={{ color: tokens.mutedForeground }}>{transcriptionPaused(m)}</Text>
          <NativeActionButton
            prominence="secondary"
            label={t`Retry transcription`}
            onPress={() => void m.retry()}
          />
        </>
      ) : m.transcribing && !m.waitingToSend ? (
        <Text style={{ color: tokens.mutedForeground }}>{t`Transcribing…`}</Text>
      ) : null}
      {send.error ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
          {errorText(send.error, t`Could not send transcript`)}
        </Text>
      ) : null}
      {m.text ? (
        <Text selectable style={{ color: tokens.foreground }}>
          {m.active ? m.text.slice(-500) : m.text}
        </Text>
      ) : null}
      {m.capturing ? (
        <>
          {m.canStopAndSend ? (
            <NativeActionButton label={t`Stop and send`} onPress={m.stopAndSend} />
          ) : null}
          <NativeActionButton
            prominence="secondary"
            label={t`Stop and save`}
            onPress={() => m.stop()}
          />
        </>
      ) : null}
      {m.waitingToSend ? (
        <>
          <Text
            style={{ color: tokens.mutedForeground }}
          >{t`Sending when transcription finishes…`}</Text>
          <NativeActionButton
            prominence="secondary"
            label={t`Cancel send`}
            onPress={m.cancelSend}
          />
        </>
      ) : m.phase === "stopped" ? (
        <>
          {m.canSend ? (
            <NativeActionButton
              label={t`Send transcript`}
              busy={send.pending}
              disabled={m.fileBusy}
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
    </>
  );
}
