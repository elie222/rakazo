import { useLingui } from "@lingui/react/macro";
import type { RpcOutput } from "@rakazo/contracts";
import {
  MeetingCalendarAccountSchema,
  MeetingCalendarOAuthErrorSchema,
  MOBILE_MEETING_CALENDAR_CALLBACK_URL,
} from "@rakazo/contracts";
import type { MeetingCalendarAction } from "@rakazo/i18n/meeting";
import {
  meetingCalendarActionLabel,
  meetingCalendarActions,
  meetingCalendarSharingNotice,
  meetingCalendarStatusLabel,
  meetingPlatformLabel,
} from "@rakazo/i18n/meeting";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, Platform, ScrollView, StyleSheet } from "react-native";
import {
  SettingsFooter,
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../components/settings/settings-group";
import { useSpaceChanges } from "../lib/api/roster-signals";
import { errorText } from "../lib/api/user-error";
import { useDateLocale } from "../lib/i18n/i18n";
import { useSideInsets } from "../lib/layout/side-insets";
import { showIOSActionSheet } from "../lib/native/ios-action-sheet";
import { useScreenHeader } from "../lib/navigation/screen-header";
import { openSystemAuthSession } from "../lib/platform/browser-auth";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

type Account = { serverUrl: string; username: string; password: string };
type Action =
  | { kind: "autoJoin"; enabled: boolean }
  | { kind: "connect" | "disconnect" }
  | ({ kind: "connectAccount" } & Account)
  | { kind: MeetingCalendarAction; eventId: string };
type UpcomingEvent = RpcOutput<"meetingCalendar/upcoming">["events"][number];

export default function MeetingCalendarScreen() {
  const { botId = "" } = useLocalSearchParams<{ botId: string }>();
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const read = rpcQuery("meetingCalendar/upcoming", { botId });
  const { data, error, refetch } = useScreenQuery(read, { enabled: Boolean(botId) });
  const focused = useIsFocused();
  useSpaceChanges(
    "meetingCalendar",
    () => refetch({ cancelRefetch: false }),
    focused && Boolean(botId),
  );
  const save = useSave({
    sensitive: true,
    stale: [read.queryKey, rpcQuery("meetings/list", { botId }).queryKey],
    save: async (action: Action, send) => {
      switch (action.kind) {
        case "connect": {
          const started = await send("meetingCalendar/begin", { botId, client: "mobile" });
          const result = await openSystemAuthSession(
            started.authorizationUrl,
            MOBILE_MEETING_CALENDAR_CALLBACK_URL,
          );
          if (result.type !== "success") return;
          const { searchParams } = new URL(result.url);
          const state = searchParams.get("state");
          const code = searchParams.get("code");
          if (
            state !== started.state ||
            ["state", "code", "error"].some((key) => searchParams.getAll(key).length > 1)
          )
            throw new Error(t`Calendar sign-in did not complete.`);
          if (searchParams.has("error")) {
            const error = MeetingCalendarOAuthErrorSchema.safeParse(searchParams.get("error"));
            if (error.data === "denied") return;
            if (error.data === "unavailable") {
              throw new Error(t`Calendar sign-in is temporarily unavailable.`);
            }
            throw new Error(t`Calendar sign-in did not complete.`);
          }
          if (!code) throw new Error(t`Calendar sign-in did not complete.`);
          return send("meetingCalendar/complete", { state, code });
        }
        case "autoJoin":
          return send("meetingCalendar/autoJoin", { botId, enabled: action.enabled });
        case "connectAccount":
          return send("meetingCalendar/connectAccount", {
            botId,
            serverUrl: action.serverUrl,
            username: action.username,
            password: action.password,
          });
        case "disconnect":
          return send("meetingCalendar/disconnect", {});
        case "skip":
          return send("meetingCalendar/skip", { botId, eventId: action.eventId });
        case "removeSeries":
          return send("meetingCalendar/removeSeries", { botId, eventId: action.eventId });
        default:
          return send("meetingCalendar/select", {
            botId,
            eventId: action.eventId,
            scope: action.kind,
            shareTranscript: true,
          });
      }
    },
    onFailed: (cause) => Alert.alert(t`Could not update calendar`, errorText(cause, t`Try again.`)),
  });
  useScreenHeader({ title: t`Auto-join` });
  const sideInsets = useSideInsets();
  const format = new Intl.DateTimeFormat(dateLocale, {
    dateStyle: "medium",
    timeStyle: "short",
  });

  function pick(event: UpcomingEvent, title: string) {
    const availableActions = meetingCalendarActions(event);
    const message = meetingCalendarSharingNotice(availableActions);
    const actions = availableActions.map((kind) => ({
      kind,
      label: meetingCalendarActionLabel(kind),
    }));
    const dispatch = (kind: MeetingCalendarAction) => save.run({ kind, eventId: event.id });
    if (Platform.OS === "ios") {
      showIOSActionSheet(
        {
          title,
          message,
          options: [...actions.map(({ label }) => label), t`Cancel`],
          cancelButtonIndex: actions.length,
        },
        (index) => {
          const action = actions[index];
          if (action) dispatch(action.kind);
        },
      );
    } else {
      // Android alerts fit three buttons. Back or tapping outside cancels a full menu.
      const buttons = actions.map(({ label, kind }) => ({
        text: label,
        onPress: () => dispatch(kind),
      }));
      Alert.alert(
        title,
        message,
        buttons.length === 3 ? buttons : [{ text: t`Cancel`, style: "cancel" }, ...buttons],
        { cancelable: true },
      );
    }
  }

  return (
    <ScrollView
      style={sideInsets}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.content}
    >
      {error ? (
        <SettingsGroup label={t`Could not load calendar`}>
          <SettingsRow title={t`Try again`} onPress={() => void refetch()} />
        </SettingsGroup>
      ) : !data ? (
        <ActivityIndicator />
      ) : !data.available ? (
        <SettingsFooter>{t`Calendar scheduling is unavailable.`}</SettingsFooter>
      ) : data.disconnecting || data.connecting ? (
        <SettingsGroup
          label={data.disconnecting ? t`Disconnecting calendar…` : t`Connecting calendar…`}
        >
          <SettingsRow
            title={data.disconnecting ? t`Try again` : t`Disconnect calendar`}
            disabled={save.pending}
            onPress={() => save.run({ kind: "disconnect" })}
          />
        </SettingsGroup>
      ) : !data.connected && data.signIn === "password" ? (
        <CalendarAccountForm
          calendarLabel={data.calendarLabel}
          pending={save.pending}
          onConnect={(account) => save.run({ kind: "connectAccount", ...account })}
        />
      ) : !data.connected ? (
        <SettingsGroup
          footer={t`Connecting shares calendar access with the meeting service. You choose which meetings your bot joins.`}
        >
          <SettingsRow
            title={t`Connect ${data.calendarLabel}`}
            chevron="right"
            disabled={save.pending}
            onPress={() => save.run({ kind: "connect" })}
          />
        </SettingsGroup>
      ) : (
        <>
          {data.autoJoin ? (
            <SettingsGroup
              footer={
                data.autoJoin === "another_bot"
                  ? undefined
                  : t`Transcripts are shared with this Space.`
              }
            >
              {data.autoJoin === "another_bot" ? (
                <SettingsRow title={t`Another bot joins this calendar automatically.`} />
              ) : (
                <SettingsSwitch
                  label={t`Join all eligible meetings`}
                  value={data.autoJoin === "this_bot"}
                  disabled={save.pending}
                  onChange={(enabled) => save.run({ kind: "autoJoin", enabled })}
                />
              )}
            </SettingsGroup>
          ) : null}
          <SettingsGroup label={t`Upcoming meetings`}>
            {data.events.length ? (
              data.events.map((event) => {
                const title = event.title || t`Untitled meeting`;
                const value = meetingCalendarStatusLabel(event);
                return (
                  <SettingsRow
                    key={event.id}
                    title={title}
                    detail={`${format.format(event.startsAt)} (${meetingPlatformLabel(event.platform)})`}
                    value={value}
                    chevron="right"
                    disabled={save.pending}
                    onPress={() => pick(event, title)}
                  />
                );
              })
            ) : (
              <SettingsRow title={t`No upcoming meetings`} />
            )}
          </SettingsGroup>
          <SettingsGroup>
            <SettingsRow
              title={t`Disconnect calendar`}
              disabled={save.pending}
              onPress={() =>
                Alert.alert(
                  t`Disconnect calendar?`,
                  t`Your bot will be removed from upcoming meetings on this calendar.`,
                  [
                    { text: t`Cancel`, style: "cancel" },
                    {
                      text: t`Disconnect`,
                      style: "destructive",
                      onPress: () => save.run({ kind: "disconnect" }),
                    },
                  ],
                )
              }
            />
          </SettingsGroup>
        </>
      )}
    </ScrollView>
  );
}

function CalendarAccountForm({
  calendarLabel,
  pending,
  onConnect,
}: {
  calendarLabel: string;
  pending: boolean;
  onConnect: (account: Account) => void;
}) {
  const { t } = useLingui();
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const ready = MeetingCalendarAccountSchema.safeParse({ serverUrl, username, password }).success;
  return (
    <>
      <SettingsGroup
        label={calendarLabel}
        footer={t`Use an app password made for Rakazo. Rakazo reads your upcoming meetings, and you choose which ones your bot joins.`}
      >
        <SettingsInputRow
          accessibilityLabel={t`Server address`}
          placeholder="https://calendar.example.com"
          keyboardType="url"
          textContentType="URL"
          autoCorrect={false}
          autoCapitalize="none"
          editable={!pending}
          value={serverUrl}
          onChangeText={setServerUrl}
        />
        <SettingsInputRow
          accessibilityLabel={t`Username`}
          placeholder={t`Username`}
          textContentType="none"
          autoComplete="off"
          importantForAutofill="no"
          autoCorrect={false}
          autoCapitalize="none"
          editable={!pending}
          value={username}
          onChangeText={setUsername}
        />
        <SettingsInputRow
          accessibilityLabel={t`App password`}
          placeholder={t`App password`}
          textContentType="none"
          autoComplete="off"
          importantForAutofill="no"
          secureTextEntry
          autoCorrect={false}
          autoCapitalize="none"
          editable={!pending}
          value={password}
          onChangeText={setPassword}
        />
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow
          title={t`Connect calendar`}
          disabled={pending || !ready}
          onPress={() => {
            onConnect({ serverUrl, username, password });
            setPassword("");
          }}
        />
      </SettingsGroup>
    </>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32, gap: 20 },
});
