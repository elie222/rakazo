import { Trans, useLingui } from "@lingui/react/macro";
import { useCountdown } from "@rakazo/chat-ui/hooks";
import type { MeetingBot } from "@rakazo/chat-ui/in-person-meeting";
import { canLeaveMeeting } from "@rakazo/contracts";
import { countdownLabel, timeAvailableLabel } from "@rakazo/i18n/billing";
import {
  meetingLinkNotice,
  meetingPlatformLabel,
  meetingStatusLabel,
  meetingTime,
} from "@rakazo/i18n/meeting";
import { Button, Input } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Mic } from "lucide-react";
import { useState } from "react";
import { ErrorNotice } from "../../../components/ErrorNotice";
import { OverlayDialog } from "../../../components/OverlayDialog";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorDetails } from "../../../lib/query/user-error";
import { useEventListener } from "../../../lib/use-event-listener";
import { InPersonMeeting } from "./in-person-meeting";
import { MeetingCalendar } from "./meeting-calendar";
import { MeetingSetup } from "./meeting-setup";
import { MeetingTranscript } from "./meeting-transcript";
import { canRecordMeeting } from "./recording-support";

export default function MeetingsDialog({
  bot,
  showCalendar,
  onToggleCalendar,
  onClose,
}: {
  bot: MeetingBot;
  showCalendar: boolean;
  onToggleCalendar: () => void;
  onClose: () => void;
}) {
  const canRecord = canRecordMeeting();
  const botId = bot.id;
  const { t } = useLingui();
  const [destination, setDestination] = useState<MeetingBot>();
  const [selected, select] = useState<string>();
  const [url, setUrl] = useState("");
  const queries = useSpaceQueries();
  const read = queries.meetings.list.queryOptions({ input: { botId } });
  const list = useQuery(read);
  useEventListener(window, "focus", () => void list.refetch({ cancelRefetch: false }));
  const join = useSave({
    save: (url: string, rpc) => rpc.meetings.join({ botId, url, shareTranscript: true }),
    stale: [read.queryKey],
    onSaved: () => setUrl(""),
  });
  const leave = useSave({
    save: (id: string, rpc) => rpc.meetings.leave({ id }),
    stale: [read.queryKey],
  });
  const busy = join.pending || leave.pending;
  const activeTranscript = list.error
    ? undefined
    : list.data?.meetings.find((meeting) => meeting.id === selected && meeting.transcriptAvailable);
  const error = join.error ?? leave.error ?? list.error;
  if (destination)
    return (
      <InPersonMeeting
        bot={destination}
        onClose={onClose}
        onBack={() => setDestination(undefined)}
      />
    );
  return (
    <OverlayDialog
      onClose={onClose}
      size="md"
      headerLeading={
        activeTranscript ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="-ms-2 text-muted-foreground"
            aria-label={t`Back to meetings`}
            onClick={() => select(undefined)}
          >
            <ArrowLeft className="rtl:rotate-180" />
          </Button>
        ) : undefined
      }
      title={activeTranscript ? t`Transcript` : t`Meetings`}
    >
      {activeTranscript ? (
        <MeetingTranscript
          key={activeTranscript.id}
          id={activeTranscript.id}
          onRemoved={() => select(undefined)}
          listKey={read.queryKey}
        />
      ) : (
        <div className="flex flex-col gap-5">
          {list.data?.enabled ? (
            <form
              className="flex flex-col gap-2"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (!url.trim() || busy) return;
                leave.reset();
                join.run(url.trim());
              }}
            >
              <label htmlFor="meeting-link" className="font-medium">
                <Trans>Meeting link</Trans>
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id="meeting-link"
                  type="url"
                  size="lg"
                  aria-describedby={url.trim() ? "meeting-capture-notice" : undefined}
                  autoComplete="off"
                  value={url}
                  disabled={busy}
                  onChange={(event) => {
                    join.reset();
                    setUrl(event.target.value);
                  }}
                />
                <Button size="lg" type="submit" disabled={busy || !url.trim()}>
                  <Trans>Join meeting</Trans>
                </Button>
              </div>
              {list.data.availableSeconds !== undefined ? (
                <p className="text-body-sm text-muted-foreground">
                  {timeAvailableLabel(list.data.availableSeconds)}
                </p>
              ) : null}
              {url.trim() ? (
                <p
                  id="meeting-capture-notice"
                  role="status"
                  className="text-body-sm text-muted-foreground"
                >
                  {meetingLinkNotice()}
                </p>
              ) : null}
            </form>
          ) : list.isPending ? (
            <p role="status" className="text-muted-foreground">
              <Trans>Loading meetings…</Trans>
            </p>
          ) : list.data && !list.error ? (
            <MeetingSetup reason={list.data.setupRequired} />
          ) : null}
          {error ? <ErrorNotice error={errorDetails(error, t`Could not update meetings`)} /> : null}
          {list.data?.enabled ? (
            <MeetingCalendar botId={botId} open={showCalendar} onToggle={onToggleCalendar} />
          ) : list.data && !list.error ? (
            <MeetingSetup reason="calendar" />
          ) : null}
          {canRecord ? (
            <Button variant="outline" size="lg" onClick={() => setDestination(bot)}>
              <Mic />
              <Trans>Record in-person meeting</Trans>
            </Button>
          ) : null}
          {!list.error && list.data?.meetings.length ? (
            <ul aria-label={t`Recent meetings`} className="divide-y border-t">
              {list.data.meetings.map((meeting) => {
                const canRead = meeting.transcriptAvailable;
                const canLeave = canLeaveMeeting(meeting.status);
                const platform = meetingPlatformLabel(meeting.platform);
                const time = canRead || !canLeave ? meetingTime(meeting.createdAt) : "";
                return (
                  <li key={meeting.id} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className="font-medium">{platform}</p>
                      {!canLeave ? (
                        <p className="text-body-sm text-muted-foreground">{time}</p>
                      ) : null}
                      {canRead || meeting.error ? null : (
                        <p role="status" className="text-body-sm text-muted-foreground">
                          {meetingStatusLabel(meeting.status)}
                        </p>
                      )}
                      {meeting.error ? (
                        <p className="text-body-sm text-destructive">{meeting.error}</p>
                      ) : null}
                      <MeetingCountdown endsAt={meeting.endsAt} />
                    </div>
                    {canRead ? (
                      <Button
                        variant="ghost"
                        aria-label={t`View transcript: ${platform}, ${time}`}
                        onClick={() => select(meeting.id)}
                      >
                        <Trans>View transcript</Trans>
                        <ChevronRight className="size-4 rtl:rotate-180" />
                      </Button>
                    ) : canLeave ? (
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          join.reset();
                          leave.run(meeting.id);
                        }}
                      >
                        <Trans>Leave meeting</Trans>
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      )}
    </OverlayDialog>
  );
}

/** A short countdown before a bot leaves at the time its credits allow. */
function MeetingCountdown({ endsAt }: { endsAt?: string }) {
  const left = useCountdown(endsAt);
  if (left === null) return null;
  return (
    <p role="timer" className="text-body-sm tabular-nums text-warning">
      {countdownLabel(left)}
    </p>
  );
}
