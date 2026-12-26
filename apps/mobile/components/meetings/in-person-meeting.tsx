import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { MeetingBot, MeetingMessage } from "@rakazo/chat-ui/in-person-meeting";
import { sendMeetingTranscript, useInPersonMeeting } from "@rakazo/chat-ui/in-person-meeting";
import { meetingTime, recordingStatus, transcriptionPaused } from "@rakazo/i18n/meeting";
import { mobileRadius, typeScale } from "@rakazo/ui-tokens";
import { useIsFocused, usePreventRemove, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useCallActive } from "../../lib/calls/call-session";
import { FORM_COLUMN_WIDTH } from "../../lib/layout/adaptive-layout";
import { useContentBottomInset } from "../../lib/layout/content-bottom-inset";
import { useTopBarInset } from "../../lib/layout/floating-header";
import { useSideInsets } from "../../lib/layout/side-insets";
import { mobileMeetingDevice } from "../../lib/meetings/recording-device";
import {
  emptyWaveform,
  formatRecordingClock,
  pushWaveformSample,
  recorderStageState,
} from "../../lib/meetings/waveform";
import { native, useMobileTokens, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { useAppForeground } from "../../lib/platform/app-foreground";
import { useSave } from "../../lib/query/query";
import { FormModalSheet } from "../native/form-modal-sheet";
import { NativeActionButton } from "../native/native-action-button";
import { SheetBarClose } from "../native/sheet-bar";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { LiveWaveform } from "./live-waveform";
import { RecordControl } from "./record-control";

export function InPersonMeeting({ bot }: { bot?: MeetingBot }) {
  const { t } = useLingui();
  const router = useRouter();
  const tokens = useMobileTokens();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const topBarInset = useTopBarInset();
  const contentBottomInset = useContentBottomInset();
  const focused = useIsFocused();
  const call = useCallActive();
  const foreground = useAppForeground();
  const spaceId = bot?.spaceId;

  const [levels, setLevels] = useState<number[]>(emptyWaveform);
  const [savedOpen, setSavedOpen] = useState(false);
  const onLevelRef = useRef<(level: number) => void>(undefined);
  onLevelRef.current = (level) => {
    setLevels((previous) => pushWaveformSample(previous, level));
  };

  const device = useMemo(
    () => mobileMeetingDevice(spaceId, (level) => onLevelRef.current?.(level)),
    [spaceId],
  );
  const send = useSave({
    save: (message: MeetingMessage, request) =>
      sendMeetingTranscript(message, (part) => request("threads/send", part)),
    onSaved: () => router.back(),
    closesScreen: true,
  });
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
    if (m.phase === "recording") {
      Alert.alert(t`Stop recording?`, undefined, [
        { text: t`Keep recording`, style: "cancel" },
        { text: t`Stop and save`, onPress: () => m.stop() },
      ]);
    }
  });

  useEffect(() => {
    signIn?.();
  }, [signIn]);

  useEffect(() => {
    if (!focused || call) m.interrupt();
  }, [focused, call]);

  useEffect(() => {
    if (m.phase === "ready" || m.phase === "starting") setLevels(emptyWaveform());
  }, [m.phase]);

  useEffect(() => {
    if (m.phase !== "ready" || !m.records.length) setSavedOpen(false);
  }, [m.phase, m.records.length]);

  const stage = recorderStageState({
    hasBot: Boolean(bot),
    phase: m.phase,
    recordCount: m.records.length,
  });

  useScreenHeader({
    title: bot ? t`In-person meeting` : t`Meeting recordings`,
    action: stage.showsSavedHeaderAction
      ? {
          label: t`Recordings`,
          prominence: "secondary",
          onPress: () => setSavedOpen(true),
        }
      : null,
  });

  const busy = send.pending || m.fileBusy;
  const status = recordingStatus(m);
  const hasError = Boolean(m.problem || m.storageFailed);

  if (m.phase === "loading") {
    return (
      <View style={[styles.centeredScreen, sideInsets, { paddingTop: topBarInset }]}>
        {hasError ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {status}
          </Text>
        ) : (
          <ActivityIndicator accessibilityLabel={t`Loading recordings…`} />
        )}
      </View>
    );
  }

  if (bot && stage.showsRecorderStage) {
    const active = m.phase !== "ready";
    const destination =
      bot.conversationMode === "private"
        ? t`Private chat with ${ph({ name: bot.name })}`
        : bot.conversationMode === "shared"
          ? t`Shared chat with ${ph({ name: bot.name })}`
          : t`Saved on this device only`;
    const idleNote = bot.conversationMode
      ? t`Get permission to record. Saved on this device.`
      : t`Get permission to record. Sending to chat is off.`;
    const activeStatus =
      hasError || (m.phase === "recording" && m.quiet)
        ? status
        : m.phase === "starting"
          ? t`Opening recording…`
          : m.phase === "saving"
            ? t`Saving…`
            : m.savedMs === 0
              ? t`Waiting for microphone audio…`
              : bot.conversationMode
                ? t`Saved on this device`
                : t`Sending to chat is off.`;

    return (
      <View style={[styles.recorderScreen, sideInsets, { paddingTop: topBarInset }]}>
        <View style={styles.stage}>
          <View style={styles.stageColumn}>
            <Text style={styles.destination}>{destination}</Text>
            <Text
              style={[styles.clock, { color: active ? tokens.foreground : tokens.faintForeground }]}
            >
              {formatRecordingClock(m.savedMs)}
            </Text>
            <LiveWaveform levels={levels} active={stage.waveformActive} />
            {hasError && !active ? (
              <Text accessibilityRole="alert" style={styles.errorText}>
                {status}
              </Text>
            ) : null}
            {!active ? (
              <Text style={styles.consent}>{idleNote}</Text>
            ) : (
              <View style={styles.statusStack}>
                <Text
                  accessibilityRole={hasError ? "alert" : undefined}
                  style={hasError ? styles.errorText : styles.statusText}
                >
                  {activeStatus}
                </Text>
                {m.phase === "recording" && m.savedMs > 0 && m.transcribing && !m.needsRetry ? (
                  <Text style={styles.secondaryStatus}>{t`Transcribing…`}</Text>
                ) : null}
              </View>
            )}
            {m.needsRetry ? (
              <View style={styles.retryBlock}>
                <Text style={styles.statusText}>{transcriptionPaused(m)}</Text>
                <NativeActionButton
                  prominence="secondary"
                  size="compact"
                  fill={false}
                  label={t`Retry transcription`}
                  onPress={() => void m.retry()}
                />
              </View>
            ) : null}
            {m.text ? (
              <ScrollView
                style={styles.liveTranscriptScroll}
                contentContainerStyle={styles.liveTranscriptContent}
              >
                <Text selectable style={styles.liveTranscript}>
                  {m.text.slice(-500)}
                </Text>
              </ScrollView>
            ) : null}
          </View>
        </View>
        <View style={[styles.dock, { paddingBottom: Math.max(contentBottomInset, 16) + 16 }]}>
          <View style={styles.dockRow}>
            <View style={styles.dockSide} />
            <RecordControl
              mode={stage.controlMode}
              label={
                m.phase === "saving"
                  ? t`Saving…`
                  : m.capturing
                    ? t`Stop and save`
                    : t`Start recording`
              }
              disabled={m.phase === "ready" && call}
              onPress={() => {
                if (m.capturing) m.stop();
                else void m.open();
              }}
            />
            <View style={styles.dockSideRight}>
              {m.canStopAndSend ? (
                <NativeActionButton
                  prominence="secondary"
                  size="compact"
                  fill={false}
                  label={t`Send`}
                  accessibilityLabel={t`Stop and send`}
                  onPress={m.stopAndSend}
                />
              ) : null}
            </View>
          </View>
        </View>
        {savedOpen ? (
          <FormModalSheet
            visible={savedOpen}
            title={t`Saved on this device`}
            leading={<SheetBarClose label={t`Done`} onPress={() => setSavedOpen(false)} />}
            onClose={() => setSavedOpen(false)}
          >
            <SettingsGroup>
              {m.records.map((r) => (
                <SettingsRow
                  key={r.id}
                  title={meetingTime(r.started)}
                  chevron="right"
                  onPress={() => {
                    setSavedOpen(false);
                    void m.open(r);
                  }}
                />
              ))}
            </SettingsGroup>
          </FormModalSheet>
        ) : null}
      </View>
    );
  }

  return (
    <ScrollView
      style={[styles.scrollScreen, sideInsets]}
      contentContainerStyle={[
        styles.scrollContent,
        { paddingBottom: Math.max(contentBottomInset, 16) + 16 },
      ]}
      contentInsetAdjustmentBehavior="automatic"
    >
      {!bot && m.phase === "ready" ? (
        <>
          {hasError ? (
            <Text accessibilityRole="alert" style={styles.errorLeft}>
              {status}
            </Text>
          ) : null}
          {m.records.length ? (
            <SettingsGroup label={t`Saved on this device`}>
              {m.records.map((r) => (
                <SettingsRow
                  key={r.id}
                  title={meetingTime(r.started)}
                  detail={r.botName}
                  chevron="right"
                  onPress={() => void m.open(r)}
                />
              ))}
            </SettingsGroup>
          ) : (
            <Text style={styles.empty}>{t`No recordings on this device.`}</Text>
          )}
        </>
      ) : null}
      {m.phase === "stopped" ? (
        <>
          {status ? (
            <Text
              accessibilityRole={hasError ? "alert" : undefined}
              style={hasError ? styles.errorLeft : styles.reviewStatus}
            >
              {status}
            </Text>
          ) : null}
          {m.needsRetry ? (
            <View style={styles.reviewRetry}>
              <Text style={styles.mutedLeft}>{transcriptionPaused(m)}</Text>
              <NativeActionButton
                prominence="secondary"
                fill
                label={t`Retry transcription`}
                onPress={() => void m.retry()}
              />
            </View>
          ) : m.transcribing && !m.waitingToSend ? (
            <View style={styles.transcribingRow}>
              <ActivityIndicator size="small" />
              <Text style={styles.mutedLeft}>{t`Transcribing…`}</Text>
            </View>
          ) : null}
          {send.error ? (
            <Text accessibilityRole="alert" style={styles.errorLeft}>
              {errorText(send.error, t`Could not send transcript`)}
            </Text>
          ) : null}
          {m.text ? (
            <View style={styles.transcriptCard}>
              <Text selectable style={styles.transcriptBody}>
                {m.text}
              </Text>
            </View>
          ) : null}
          {m.waitingToSend ? (
            <>
              <Text style={styles.mutedLeft}>{t`Sending when transcription finishes…`}</Text>
              <NativeActionButton
                prominence="secondary"
                fill
                label={t`Cancel send`}
                onPress={m.cancelSend}
              />
            </>
          ) : (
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
                  title={bot ? t`New recording` : t`Recordings`}
                  disabled={busy}
                  onPress={() => {
                    send.reset();
                    void m.back();
                  }}
                />
                <SettingsRow
                  title={t`Delete recording`}
                  destructive
                  disabled={busy}
                  onPress={() =>
                    Alert.alert(
                      t`Delete this recording and transcript from this device?`,
                      undefined,
                      [
                        { text: t`Cancel`, style: "cancel" },
                        {
                          text: t`Delete`,
                          style: "destructive",
                          onPress: () => {
                            send.reset();
                            void m.back(true);
                          },
                        },
                      ],
                    )
                  }
                />
              </SettingsGroup>
            </>
          )}
        </>
      ) : null}
    </ScrollView>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    recorderScreen: {
      flex: 1,
      backgroundColor: native.groupedPage,
    },
    centeredScreen: {
      flex: 1,
      backgroundColor: native.groupedPage,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 24,
    },
    stage: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 24,
    },
    stageColumn: {
      width: "100%",
      maxWidth: FORM_COLUMN_WIDTH,
      alignItems: "center",
      gap: 16,
    },
    destination: {
      ...typeScale.caption,
      color: tokens.mutedForeground,
      textAlign: "center",
    },
    clock: {
      fontSize: 56,
      lineHeight: 64,
      fontWeight: "300",
      fontVariant: ["tabular-nums"],
      textAlign: "center",
    },
    consent: {
      ...typeScale.caption,
      color: tokens.mutedForeground,
      textAlign: "center",
      maxWidth: 320,
    },
    statusStack: {
      alignItems: "center",
      gap: 4,
    },
    statusText: {
      ...typeScale.caption,
      color: tokens.mutedForeground,
      textAlign: "center",
    },
    secondaryStatus: {
      ...typeScale.footnote,
      color: tokens.faintForeground,
      textAlign: "center",
    },
    errorText: {
      ...typeScale.caption,
      color: tokens.destructive,
      textAlign: "center",
      maxWidth: 320,
    },
    retryBlock: {
      alignItems: "center",
      gap: 10,
    },
    liveTranscriptScroll: {
      width: "100%",
      maxHeight: 96,
      marginTop: 4,
    },
    liveTranscriptContent: {
      paddingHorizontal: 4,
    },
    liveTranscript: {
      ...typeScale.secondary,
      color: tokens.mutedForeground,
      textAlign: "center",
    },
    dock: {
      paddingTop: 12,
      paddingHorizontal: 24,
    },
    dockRow: {
      flexDirection: "row",
      alignItems: "center",
      width: "100%",
      maxWidth: FORM_COLUMN_WIDTH,
      alignSelf: "center",
    },
    dockSide: {
      flex: 1,
    },
    dockSideRight: {
      flex: 1,
      alignItems: "flex-end",
    },
    scrollScreen: {
      flex: 1,
      backgroundColor: native.groupedPage,
    },
    scrollContent: {
      padding: 16,
      gap: 16,
    },
    empty: {
      ...typeScale.secondary,
      color: tokens.mutedForeground,
    },
    reviewStatus: {
      ...typeScale.secondary,
      color: tokens.foreground,
    },
    reviewRetry: {
      gap: 12,
    },
    transcribingRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    mutedLeft: {
      ...typeScale.secondary,
      color: tokens.mutedForeground,
    },
    errorLeft: {
      ...typeScale.secondary,
      color: tokens.destructive,
    },
    transcriptCard: {
      backgroundColor: tokens.card,
      borderRadius: mobileRadius.card,
      padding: 16,
    },
    transcriptBody: {
      ...typeScale.body,
      color: tokens.foreground,
    },
  });
}
