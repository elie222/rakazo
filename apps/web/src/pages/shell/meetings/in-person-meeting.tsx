import { Trans, useLingui } from "@lingui/react/macro";
import type { MeetingBot, MeetingMessage } from "@rakazo/chat-ui/in-person-meeting";
import { sendMeetingTranscript, useInPersonMeeting } from "@rakazo/chat-ui/in-person-meeting";
import {
  meetingTime,
  recordingConsent,
  recordingStatus,
  transcriptionPaused,
} from "@rakazo/i18n/meeting";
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
  const device = useMemo(() => browserMeetingDevice(user, spaceId), [user, spaceId]);
  const send = useSave({
    save: (message: MeetingMessage, rpc) =>
      sendMeetingTranscript(message, (part) =>
        rpc.threads.send(part, { context: { expectedUserId: user ?? "", spaceId } }),
      ),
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
  useEventListener(
    m.active || m.fileBusy || send.pending ? window : null,
    "beforeunload",
    (event) => event.preventDefault(),
  );
  useEventListener(m.active ? window : null, "pagehide", m.interrupt);
  const busy = send.pending || m.fileBusy;
  const status = recordingStatus(m);
  return (
    <OverlayDialog
      title={bot ? t`Record in-person meeting` : t`Meeting recordings`}
      onClose={onClose}
      closeDisabled={m.active || busy}
      size="md"
      bodyClassName="flex flex-col gap-3"
    >
      {m.phase === "ready" ? (
        <>
          {bot ? (
            <>
              <p className="text-muted-foreground">{recordingConsent(bot)}</p>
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
        <div className="flex flex-col items-end gap-2">
          <Notice tone="warning" className="w-full">
            {transcriptionPaused(m)}
          </Notice>
          <Button variant="outline" onClick={() => void m.retry()}>
            <Trans>Retry transcription</Trans>
          </Button>
        </div>
      ) : m.transcribing && !m.waitingToSend ? (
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
      {m.capturing ? (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => m.stop()}>
            <Trans>Stop and save</Trans>
          </Button>
          {m.canStopAndSend ? (
            <Button onClick={m.stopAndSend}>
              <Trans>Stop and send</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {m.waitingToSend ? (
        <div className="flex items-center justify-between gap-2">
          <p role="status">
            <Trans>Sending when transcription finishes…</Trans>
          </p>
          <Button variant="outline" onClick={m.cancelSend}>
            <Trans>Cancel send</Trans>
          </Button>
        </div>
      ) : m.phase === "stopped" ? (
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
          {m.canSend ? (
            <Button disabled={busy} onClick={m.submit}>
              {send.pending ? t`Sending…` : t`Send transcript`}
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
