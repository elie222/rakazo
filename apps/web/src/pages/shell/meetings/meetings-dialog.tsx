import { Trans, useLingui } from "@lingui/react/macro";
import { canLeaveMeeting } from "@rakazo/contracts";
import type { MeetingControlAction } from "@rakazo/i18n/meeting";
import {
  meetingControlActionLabel,
  meetingControlActions,
  meetingPlatformLabel,
  meetingSafetyLabel,
  meetingStatusLabel,
  meetingTime,
} from "@rakazo/i18n/meeting";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Ellipsis } from "lucide-react";
import { useState } from "react";
import { ErrorNotice } from "../../../components/ErrorNotice";
import { Notice } from "../../../components/Notice";
import { OverlayDialog } from "../../../components/OverlayDialog";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorDetails } from "../../../lib/query/user-error";
import { useEventListener } from "../../../lib/use-event-listener";
import { MeetingCalendar } from "./meeting-calendar";
import { MeetingTranscript } from "./meeting-transcript";

export default function MeetingsDialog({
  botId,
  showCalendar,
  onClose,
}: {
  botId: string;
  showCalendar: boolean;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [selected, select] = useState<string>();
  const [url, setUrl] = useState("");
  const [rejoinNotice, setRejoinNotice] = useState(false);
  const queries = useSpaceQueries();
  const read = queries.meetings.list.queryOptions({ input: { botId } });
  const list = useQuery(read);
  useEventListener(window, "focus", () => void list.refetch({ cancelRefetch: false }));
  const join = useSave({
    save: (url: string, rpc) => rpc.meetings.join({ botId, url, shareTranscript: true }),
    stale: [read.queryKey],
    onSaved: () => {
      setUrl("");
      setRejoinNotice(false);
    },
  });
  const leave = useSave({
    save: (id: string, rpc) => rpc.meetings.leave({ id }),
    stale: [read.queryKey],
  });
  const control = useSave<
    { id: string; action: MeetingControlAction },
    { requiresRejoin: boolean }
  >({
    save: (input, rpc) => rpc.meetings.control(input),
    stale: [read.queryKey],
    onSaved: (saved) => {
      if (saved.requiresRejoin) setRejoinNotice(true);
    },
  });
  const busy = join.pending || leave.pending || control.pending;
  const activeTranscript = list.error
    ? undefined
    : list.data?.meetings.find((meeting) => meeting.id === selected && meeting.transcriptAvailable);
  const error = join.error ?? leave.error ?? control.error ?? list.error;
  return (
    <OverlayDialog
      onClose={onClose}
      size="md"
      contentClassName="bg-dialog"
      headerClassName="items-center px-6 pt-6 pb-4 sm:px-6 sm:pt-6"
      bodyClassName="px-6 pt-0 pb-6 sm:px-6"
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
                if (url.trim() && !busy) join.run(url.trim());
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
                  aria-describedby="meeting-capture-notice"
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
              <p id="meeting-capture-notice" className="text-body-sm text-muted-foreground">
                <Trans>Get permission to record and share the transcript with this Space.</Trans>
              </p>
            </form>
          ) : list.isPending ? (
            <p role="status" className="text-muted-foreground">
              <Trans>Loading meetings…</Trans>
            </p>
          ) : list.data ? (
            <p className="text-muted-foreground">
              <Trans>Meeting joins are unavailable.</Trans>
            </p>
          ) : null}
          {error ? <ErrorNotice error={errorDetails(error, t`Could not update meetings`)} /> : null}
          {rejoinNotice ? (
            <Notice tone="warning">
              <Trans>
                Trust confirmed. Interactivity cannot be re-enabled during a live call. Leave the
                meeting and add the bot again to turn it back on.
              </Trans>
            </Notice>
          ) : null}
          {!list.error && list.data?.meetings.length ? (
            <ul aria-label={t`Recent meetings`} className="divide-y border-t">
              {list.data.meetings.map((meeting) => {
                const canRead = meeting.transcriptAvailable;
                const canLeave = canLeaveMeeting(meeting.status);
                const platform = meetingPlatformLabel(meeting.platform);
                const time = canRead || !canLeave ? meetingTime(meeting.createdAt) : "";
                const safetySummary = meetingSafetyLabel(meeting.safety);
                const actions = canLeave
                  ? meetingControlActions(meeting.status, meeting.safety)
                  : [];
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
                      {safetySummary ? (
                        <p className="text-body-sm text-muted-foreground">{safetySummary}</p>
                      ) : null}
                      {meeting.error ? (
                        <p className="text-body-sm text-destructive">{meeting.error}</p>
                      ) : null}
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
                      <div className="flex items-center gap-1.5">
                        {actions.length > 0 ? (
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              aria-label={t`Meeting actions`}
                              disabled={busy}
                              render={<Button variant="ghost" size="icon-sm" />}
                            >
                              <Ellipsis className="size-4" />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-max">
                              {actions.map((action) => (
                                <DropdownMenuItem
                                  key={action}
                                  onClick={() => control.run({ id: meeting.id, action })}
                                >
                                  {meetingControlActionLabel(action)}
                                </DropdownMenuItem>
                              ))}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        ) : null}
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() => leave.run(meeting.id)}
                        >
                          <Trans>Leave meeting</Trans>
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {list.data?.enabled ? (
            <MeetingCalendar botId={botId} initiallyOpen={showCalendar} />
          ) : null}
        </div>
      )}
    </OverlayDialog>
  );
}
