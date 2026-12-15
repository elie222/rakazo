import { Trans, useLingui } from "@lingui/react/macro";
import type { MeetingBot, MeetingMessage } from "@rakazo/chat-ui/in-person-meeting";
import { useInPersonMeeting } from "@rakazo/chat-ui/in-person-meeting";
import { meetingTime, recordingStatus } from "@rakazo/i18n/meeting";
import { Button } from "@rakazo/ui-web";
import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { ErrorNotice } from "../../../components/ErrorNotice";
import { Notice } from "../../../components/Notice";
import { OverlayDialog } from "../../../components/OverlayDialog";
import { useQueryUserId, useSave } from "../../../lib/query/query";
import { errorDetails } from "../../../lib/query/user-error";
import { useEventListener } from "../../../lib/use-event-listener";
import { browserMeetingDevice } from "./recording-device";

export function InPersonMeeting({
  bot,
  onClose,
  onBack,
}: {
  bot?: MeetingBot;
  onClose: () => void;
  onBack?: () => void;
}) {
  const { t } = useLingui();
  const user = useQueryUserId();
  const spaceId = bot?.spaceId;
  const name = bot?.name;
  const device = useMemo(() => browserMeetingDevice(user, spaceId), [user, spaceId]);
  const send = useSave({
    save: (message: MeetingMessage, rpc) => rpc.threads.send(message),
    onSaved: onClose,
    closesScreen: true,
  });
  const m = useInPersonMeeting(bot, device, send.run);
  const [confirm, setConfirm] = useState(false);
  const transcript = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (transcript.current && m.active)
      transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [m.text, m.active]);
  useEventListener(m.active ? window : null, "beforeunload", (event) => event.preventDefault());
  useEventListener(m.active ? window : null, "pagehide", m.interrupt);
  const busy = send.pending || m.exporting;
  const status = recordingStatus(m);
  return (
    <OverlayDialog
      title={bot ? t`Record meeting` : t`Meeting recordings`}
      onClose={onClose}
      closeDisabled={m.active || busy}
      size="md"
      contentClassName="bg-dialog"
      headerClassName="items-center px-6 pt-6 pb-4 sm:px-6 sm:pt-6"
      bodyClassName="flex flex-col gap-3 px-6 pt-0 pb-6 sm:px-6"
    >
      {m.phase === "ready" ? (
        <>
          {bot ? (
            <>
              <p className="text-muted-foreground">
                {bot.conversationMode === "private"
                  ? t`Get permission to record, transcribe and send to your private chat with ${name}. A copy of the audio is saved on this device.`
                  : t`Get permission to record, transcribe and send to the shared chat with ${name}. A copy of the audio is saved on this device.`}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={onBack}>
                  <Trans>Back to meetings</Trans>
                </Button>
                <Button onClick={() => void m.open()}>
                  <Trans>Start recording</Trans>
                </Button>
              </div>
            </>
          ) : null}
          {m.records.length ? (
            <div className="flex flex-col items-start gap-1 border-t pt-3">
              <p className="font-medium">
                <Trans>Saved on this device</Trans>
              </p>
              {m.records.map((r) => (
                <Button key={r.id} variant="ghost" onClick={() => void m.open(r)}>
                  {meetingTime(r.started)}
                  {!bot ? <span className="text-muted-foreground">{r.botName}</span> : null}
                </Button>
              ))}
            </div>
          ) : !bot ? (
            <Trans>No recordings on this device.</Trans>
          ) : null}
        </>
      ) : null}
      {m.problem || m.storageFailed ? (
        <Notice tone="error">{status}</Notice>
      ) : status ? (
        <p className="font-medium">{status}</p>
      ) : null}
      {m.needsRetry ? (
        <div className="flex items-center justify-between gap-2">
          <span>
            <Trans>Transcription paused</Trans>
          </span>
          <Button variant="outline" onClick={() => void m.retry()}>
            <Trans>Retry transcription</Trans>
          </Button>
        </div>
      ) : m.transcribing ? (
        <p role="status">
          <Trans>Transcribing…</Trans>
        </p>
      ) : null}
      {m.text ? (
        <p ref={transcript} dir="auto" className="max-h-64 overflow-auto wrap-anywhere select-text">
          {m.text}
        </p>
      ) : null}
      {send.error ? (
        <ErrorNotice error={errorDetails(send.error, t`Could not send transcript`)} />
      ) : null}
      {m.phase === "recording" || m.phase === "starting" ? (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => m.stop()}>
            <Trans>Stop and save</Trans>
          </Button>
          {!m.paused ? (
            <Button disabled={!m.savedMs} onClick={() => m.stop(true)}>
              <Trans>Stop and send</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {m.phase === "stopped" ? (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy}
            variant="outline"
            onClick={() => {
              send.reset();
              void m.back();
            }}
          >
            <Trans>Recordings</Trans>
          </Button>
          {m.savedMs ? (
            <Button disabled={busy} variant="outline" onClick={() => void m.download()}>
              <Trans>Download audio</Trans>
            </Button>
          ) : null}
          <Button disabled={busy} variant="ghost" onClick={() => setConfirm(true)}>
            <Trans>Delete</Trans>
          </Button>
          {bot && m.complete && m.text && !m.tooLong ? (
            <Button disabled={busy} onClick={m.submit}>
              <Trans>Send transcript</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title={t`Delete this recording and transcript from this device?`}
          confirmLabel={t`Delete`}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            send.reset();
            void m.back(true);
          }}
        />
      ) : null}
    </OverlayDialog>
  );
}
