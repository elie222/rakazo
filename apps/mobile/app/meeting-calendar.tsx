import { useLingui } from "@lingui/react/macro";
import type { RpcOutput } from "@rakazo/contracts";
import {
  MeetingCalendarOAuthErrorSchema,
  MOBILE_MEETING_CALENDAR_CALLBACK_URL,
} from "@rakazo/contracts";
import {
  meetingCalendarActions,
  meetingCalendarSharingNotice,
  meetingCalendarStatusLabel,
  meetingPlatformLabel,
  meetingSafetyLabel,
} from "@rakazo/i18n/meeting";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { ActivityIndicator, Alert, Platform, ScrollView } from "react-native";
import { SettingsFooter, SettingsGroup, SettingsRow } from "../components/settings/settings-group";
import { RowMenu } from "../components/ui/row-menu";
import { useSpaceChanges } from "../lib/api/roster-signals";
import { errorText } from "../lib/api/user-error";
import { useDateLocale } from "../lib/i18n/i18n";
import { useSideInsets } from "../lib/layout/side-insets";
import type { MeetingCalendarScreenAction } from "../lib/meetings/meeting-calendar-actions";
import { meetingCalendarRowActions } from "../lib/meetings/meeting-calendar-actions";
import { showIOSActionSheet } from "../lib/native/ios-action-sheet";
import { useScreenHeader } from "../lib/navigation/screen-header";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

type Action = MeetingCalendarScreenAction;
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
    stale: [read.queryKey, rpcQuery("meetings/list", { botId }).queryKey],
    save: async (action: Action, send) => {
      switch (action.kind) {
        case "connect": {
          const started = await send("meetingCalendar/begin", { botId, client: "mobile" });
          const { openAuthSessionAsync } = await import("expo-web-browser");
          const result = await openAuthSessionAsync(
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
        case "disconnect":
          return send("meetingCalendar/disconnect", {});
        case "control":
          return send("meetings/control", { id: action.sessionId, action: action.control });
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

  function eventActions(event: UpcomingEvent) {
    return meetingCalendarRowActions(event).map(({ label, action }) => ({
      label,
      run: () => save.run(action),
    }));
  }

  function pick(event: UpcomingEvent, title: string) {
    const actions = eventActions(event);
    showIOSActionSheet(
      {
        title,
        message: meetingCalendarSharingNotice(meetingCalendarActions(event)),
        options: [...actions.map(({ label }) => label), t`Cancel`],
        cancelButtonIndex: actions.length,
      },
      (index) => actions[index]?.run(),
    );
  }

  // An Android alert shows at most three buttons, so a row can need a menu for all its actions.
  const android = Platform.OS === "android";
  const sharingNotice = android
    ? data?.events
        .map((event) => meetingCalendarSharingNotice(meetingCalendarActions(event)))
        .find(Boolean)
    : undefined;

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={sideInsets}>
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
          <SettingsGroup label={t`Upcoming meetings`} footer={sharingNotice}>
            {data.events.length ? (
              data.events.map((event) => {
                const title = event.title || t`Untitled meeting`;
                const value = meetingCalendarStatusLabel(event);
                const safetySummary = event.scheduled
                  ? meetingSafetyLabel(event.safety)
                  : undefined;
                const baseDetail = `${format.format(event.startsAt)} (${meetingPlatformLabel(event.platform)})`;
                const detail = safetySummary ? `${baseDetail}, ${safetySummary}` : baseDetail;
                if (android) {
                  const actions = eventActions(event);
                  return (
                    <RowMenu
                      key={event.id}
                      disabled={save.pending}
                      actions={actions.map(({ label }, index) => ({
                        id: String(index),
                        title: label,
                      }))}
                      onAction={(id) => actions[Number(id)]?.run()}
                    >
                      <SettingsRow
                        title={title}
                        detail={detail}
                        value={value}
                        chevron="right"
                        disabled={save.pending}
                        accessibilityRole="button"
                      />
                    </RowMenu>
                  );
                }
                return (
                  <SettingsRow
                    key={event.id}
                    title={title}
                    detail={detail}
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
