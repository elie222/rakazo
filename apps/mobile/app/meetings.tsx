import { useLingui } from "@lingui/react/macro";
import { useCountdown } from "@rakazo/chat-ui/hooks";
import type { MeetingBot } from "@rakazo/chat-ui/in-person-meeting";
import { canLeaveMeeting } from "@rakazo/contracts";
import {
  meetingDestination,
  refreshQueriesAfterInFlight,
  showCalendarStatusRetry,
} from "@rakazo/core";
import { countdownLabel, timeAvailableLabel } from "@rakazo/i18n/billing";
import {
  meetingLinkNotice,
  meetingPlatformLabel,
  meetingSetup,
  meetingStatusLabel,
  meetingTime,
} from "@rakazo/i18n/meeting";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import { InPersonMeeting } from "../components/meetings/in-person-meeting";
import { NativeActionButton } from "../components/native/native-action-button";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
} from "../components/settings/settings-group";
import { LoadFailure } from "../components/ui/load-failure";
import { useSpaceChanges } from "../lib/api/roster-signals";
import { errorText } from "../lib/api/user-error";
import { mobileTokens } from "../lib/appearance/appearance";
import { useDateLocale } from "../lib/i18n/i18n";
import { useSideInsets } from "../lib/layout/side-insets";
import { useRecordingAccount } from "../lib/meetings/recording-device";
import { native, useThemedStyles } from "../lib/native/native";
import { useScreenHeader } from "../lib/navigation/screen-header";
import { openExternalUrl } from "../lib/platform/open-url";
import { queryClient, rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

export default function MeetingsScreen() {
  const account = useRecordingAccount();
  if (account === null) return null;
  return <AccountMeetings key={account} />;
}

function AccountMeetings() {
  const {
    botId = "",
    record,
    threadId,
  } = useLocalSearchParams<{ botId?: string; record?: string; threadId?: string }>();
  const library = record === "saved";
  const inPerson = record === "1";
  const botQuery = useScreenQuery(rpcQuery("bots/get", { botId }), { enabled: Boolean(botId) });
  const liveBot = botQuery.data;
  const [savedBot, setSavedBot] = useState<MeetingBot>();
  const [savedChecked, setSavedChecked] = useState(!botId);
  useEffect(() => {
    if (!botId || liveBot) {
      setSavedChecked(true);
      return;
    }
    let current = true;
    setSavedChecked(false);
    void bestEffort(
      "read saved meeting bot",
      import("../lib/inbox/saved-chats")
        .then(async ({ loadSavedInbox }) => {
          const saved = await loadSavedInbox();
          const match = saved?.bots.find((item) => item.id === botId);
          if (current && match?.spaceId && match.threadId) {
            setSavedBot({
              id: match.id,
              spaceId: match.spaceId,
              threadId: match.threadId,
              name: match.name,
              conversationMode: match.conversationMode,
            });
          }
        })
        .finally(() => {
          if (current) setSavedChecked(true);
        }),
    );
    return () => {
      current = false;
    };
  }, [botId, liveBot]);
  const bot = liveBot ?? (savedBot?.id === botId ? savedBot : undefined);

  if (library) {
    return <InPersonMeeting />;
  }

  if (inPerson) {
    if (bot) {
      return <InPersonMeeting key={bot.id} bot={meetingDestination(bot, threadId)} />;
    }
    return <InPersonPending loading={Boolean(botId && (botQuery.isFetching || !savedChecked))} />;
  }

  return <OnlineMeetings botId={botId} threadId={threadId} bot={bot} />;
}

function InPersonPending({ loading }: { loading: boolean }) {
  const { t } = useLingui();
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createStyles);
  useScreenHeader({ title: t`In-person meeting`, action: null });
  return (
    <View style={[styles.centered, sideInsets]}>
      {loading ? (
        <ActivityIndicator accessibilityLabel={t`Loading meetings…`} />
      ) : (
        <Text style={styles.note}>{t`In-person recording is unavailable.`}</Text>
      )}
    </View>
  );
}

function OnlineMeetings({
  botId,
  threadId,
  bot,
}: {
  botId: string;
  threadId?: string;
  bot?: MeetingBot;
}) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const router = useRouter();
  const [url, setUrl] = useState("");
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createStyles);
  const read = rpcQuery("meetings/list", { botId });
  const list = useScreenQuery(read, { enabled: Boolean(botId) });
  const calendar = useScreenQuery(rpcQuery("meetingCalendar/status", { botId }), {
    enabled: Boolean(botId && list.data?.enabled),
  });
  const calendarStatusRetry = list.data?.enabled && showCalendarStatusRetry(calendar);
  const endingAt = list.data?.meetings.find((meeting) => meeting.endsAt)?.endsAt;
  const focused = useIsFocused();
  useSpaceChanges(
    "meetings",
    () => refreshQueriesAfterInFlight(queryClient, { queryKey: read.queryKey }),
    focused && Boolean(botId),
  );

  const join = useSave({
    save: (url: string, send) => send("meetings/join", { botId, url, shareTranscript: true }),
    stale: [read.queryKey],
    onSaved: () => setUrl(""),
  });
  const leave = useSave({
    save: (id: string, send) => send("meetings/leave", { id }),
    stale: [read.queryKey],
  });
  const busy = join.pending || leave.pending;
  const error = join.error ?? leave.error ?? list.error;
  const errorMessage = error ? errorText(error, t`Could not update meetings`) : "";
  useScreenHeader({ title: t`Meetings` });

  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      {list.data?.enabled ? (
        <>
          <SettingsGroup
            label={t`Meeting link`}
            footer={
              url.trim()
                ? meetingLinkNotice()
                : list.data.availableSeconds !== undefined
                  ? timeAvailableLabel(list.data.availableSeconds)
                  : undefined
            }
          >
            <SettingsInputRow
              accessibilityLabel={t`Meeting link`}
              keyboardType="url"
              autoCorrect={false}
              autoCapitalize="none"
              editable={!busy}
              value={url}
              onChangeText={(value) => {
                join.reset();
                setUrl(value);
              }}
            />
          </SettingsGroup>
          <NativeActionButton
            label={t`Join meeting`}
            busy={join.pending}
            disabled={busy || !url.trim()}
            onPress={() => join.run(url.trim())}
          />
        </>
      ) : list.isFetching ? (
        <ActivityIndicator accessibilityLabel={t`Loading meetings…`} />
      ) : list.data && !list.error && botId ? (
        <MeetingSetup reason={list.data.setupRequired} />
      ) : !botId ? (
        <Text style={styles.note}>{t`Meeting joins are unavailable.`}</Text>
      ) : null}
      {list.error && !list.data ? (
        <LoadFailure
          message={errorMessage}
          onRetry={() => void list.refetch({ cancelRefetch: false })}
        />
      ) : errorMessage ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {errorMessage}
        </Text>
      ) : null}
      {list.data?.enabled && calendar.data?.available ? (
        <SettingsGroup>
          <SettingsRow
            title={t`Auto-join calendar meetings`}
            chevron="right"
            onPress={() => router.push({ pathname: "/meeting-calendar", params: { botId } })}
          />
        </SettingsGroup>
      ) : calendarStatusRetry ? (
        <SettingsGroup label={t`Auto-join calendar meetings`}>
          <SettingsRow
            title={t`Could not load calendar`}
            value={t`Try again`}
            disabled={calendar.isFetching}
            onPress={() => void calendar.refetch()}
          />
        </SettingsGroup>
      ) : list.data &&
        !list.error &&
        botId &&
        (!list.data.enabled || (calendar.data && !calendar.error)) ? (
        <MeetingSetup reason="calendar" />
      ) : null}
      {bot ? (
        <NativeActionButton
          prominence="secondary"
          label={t`Record in-person meeting`}
          onPress={() =>
            router.push({
              pathname: "/meetings",
              params: threadId ? { botId, threadId, record: "1" } : { botId, record: "1" },
            })
          }
        />
      ) : null}
      {!list.error && list.data?.meetings.length ? (
        <SettingsGroup accessibilityLabel={t`Recent meetings`}>
          {list.data.meetings.map((meeting) => (
            <MeetingHistoryRow
              key={meeting.id}
              meeting={meeting}
              botId={botId}
              dateLocale={dateLocale}
              activeEndingAt={meeting.endsAt === endingAt ? endingAt : undefined}
              busy={busy}
              onLeave={() => leave.run(meeting.id)}
            />
          ))}
        </SettingsGroup>
      ) : null}
    </ScrollView>
  );
}

function MeetingHistoryRow({
  meeting,
  botId,
  dateLocale,
  activeEndingAt,
  busy,
  onLeave,
}: {
  meeting: {
    id: string;
    platform: Parameters<typeof meetingPlatformLabel>[0];
    status: Parameters<typeof canLeaveMeeting>[0] & Parameters<typeof meetingStatusLabel>[0];
    transcriptAvailable: boolean;
    createdAt: number;
    error?: string | null;
    endsAt?: string | null;
  };
  botId: string;
  dateLocale: string;
  activeEndingAt?: string;
  busy: boolean;
  onLeave: () => void;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const countdown = useCountdown(activeEndingAt);
  const canRead = meeting.transcriptAvailable;
  const canLeave = canLeaveMeeting(meeting.status);
  const time = canRead || !canLeave ? meetingTime(meeting.createdAt, dateLocale) : undefined;
  return (
    <SettingsRow
      title={meetingPlatformLabel(meeting.platform)}
      detail={
        canRead
          ? time
          : (meeting.error ??
            (countdown !== null ? countdownLabel(countdown) : meetingStatusLabel(meeting.status)))
      }
      value={canRead ? undefined : time}
      chevron={canRead ? "right" : undefined}
      accessibilityRole={canRead ? "button" : undefined}
      accessibilityHint={canRead ? t`View transcript` : undefined}
      onPress={
        canRead
          ? () =>
              router.push({
                pathname: "/meeting-transcript",
                params: { id: meeting.id, botId },
              })
          : undefined
      }
      trailing={
        canLeave ? (
          <NativeActionButton
            label={t`Leave meeting`}
            prominence="secondary"
            size="compact"
            disabled={busy}
            onPress={onLeave}
          />
        ) : undefined
      }
    />
  );
}

function MeetingSetup({ reason }: { reason: Parameters<typeof meetingSetup>[0] }) {
  const { t } = useLingui();
  const { title, description, url } = meetingSetup(reason);
  return (
    <SettingsGroup label={title} footer={description}>
      <SettingsRow
        title={t`Setup guide`}
        accessibilityRole="link"
        onPress={() => void openExternalUrl(url)}
      />
    </SettingsGroup>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    centered: {
      flex: 1,
      backgroundColor: native.groupedPage,
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
    },
    content: { padding: 16, gap: 16 },
    note: { color: native.secondaryLabel },
    error: { color: mobileTokens().destructive },
  });
}
