import { useLingui } from "@lingui/react/macro";
import { isImageInputConfirmation } from "@rakazo/core";
import { Button, toast } from "@rakazo/ui-web";
import { CornerDownLeft, FileIcon, Paperclip, Plus, X } from "lucide-react";
import { useRef } from "react";
import { useCallSession } from "../../../../lib/calls/call-session";
import { errorText } from "../../../../lib/query/user-error";
import { HoldToTalkControls, HoldToTalkStrip, useHoldToTalk } from "../../composer/hold-to-talk";
import {
  addTaskDraftFiles,
  appendTaskDraftText,
  beginTaskDraftSend,
  clearTaskDraft,
  failTaskDraftSend,
  removeTaskDraftFile,
  setTaskDraftText,
  useTaskDraft,
} from "./task-drafts";

export type TaskVoice = { transcribe?: boolean };

/**
 * The task thread's reply box: text, optional file attachments, hold-to-talk dictation, and
 * image-capability fallback. Drafts live in a reactive store keyed by user + chat + task so
 * leaving a task mid-send or mid-transcription never loses words or replays a sent draft.
 */
export function ReplyBox({
  draftKey,
  placeholder,
  testId,
  voice,
  attachFiles,
  onSend,
}: {
  draftKey: string;
  placeholder: string;
  testId: string;
  voice?: TaskVoice | null;
  attachFiles?: boolean;
  onSend?: (
    text: string,
    files: File[],
    clientNonce: string,
    imageHandling?: "file",
  ) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const draft = useTaskDraft(draftKey);
  const callSession = useCallSession();
  const inCall = Boolean(callSession);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const canSend = Boolean(onSend && !draft.sending && (draft.text.trim() || draft.files.length));

  const talk = useHoldToTalk({
    transcribe: voice?.transcribe,
    disabled: !onSend || draft.sending || inCall,
    // Write straight into the draft store so transcription landing after unmount is kept.
    onText: (words) => appendTaskDraftText(draftKey, words),
  });

  const send = async (imageHandling?: "file") => {
    if (!onSend || draft.sending) return;
    const trimmed = draft.text.trim();
    if (!trimmed && !draft.files.length) return;
    const snapshot = beginTaskDraftSend(draftKey);
    try {
      await onSend(snapshot.text.trim(), [...snapshot.files], snapshot.nonce, imageHandling);
      clearTaskDraft(draftKey);
    } catch (error: unknown) {
      if (isImageInputConfirmation(error)) {
        failTaskDraftSend(draftKey, errorText(error));
        return;
      }
      failTaskDraftSend(draftKey, null);
      toast.error(errorText(error, t`Couldn't send the reply`));
    }
  };

  return (
    <form
      data-testid={testId}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      className="flex flex-col gap-2"
    >
      {draft.files.length > 0 ? (
        <ul data-testid="task-reply-files" className="flex flex-wrap gap-1.5 px-1">
          {draft.files.map((file, index) => (
            <li
              key={`${index}:${file.name}:${file.size}`}
              className="flex max-w-full items-center gap-1.5 rounded-full bg-muted py-1 ps-2.5 pe-1.5 text-body-sm text-foreground"
            >
              <Paperclip
                aria-hidden
                size={13}
                strokeWidth={1.8}
                className="shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 truncate" dir="auto">
                {file.name}
              </span>
              <button
                type="button"
                disabled={draft.sending}
                aria-label={t`Remove ${file.name}`}
                onClick={() => removeTaskDraftFile(draftKey, index)}
                className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                <X aria-hidden size={12} strokeWidth={2} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex items-center gap-1.5 rounded-3xl border border-border bg-card py-1.5 ps-2 pe-1.5">
        {attachFiles ? (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                const picked = Array.from(event.target.files ?? []);
                event.target.value = "";
                if (picked.length) addTaskDraftFiles(draftKey, picked);
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t`Attach files`}
              disabled={!onSend || draft.sending || Boolean(talk.recording)}
              onClick={() => fileInputRef.current?.click()}
              className="shrink-0 rounded-full text-muted-foreground hover:text-foreground"
            >
              <Plus size={16} strokeWidth={1.8} />
            </Button>
          </>
        ) : null}

        {talk.recording ? (
          <HoldToTalkStrip talk={talk} />
        ) : (
          <input
            type="text"
            value={draft.text}
            disabled={!onSend || draft.sending}
            aria-label={placeholder}
            placeholder={placeholder}
            onChange={(event) => setTaskDraftText(draftKey, event.target.value)}
            className="min-w-0 flex-1 bg-transparent px-1.5 text-body text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50"
          />
        )}

        {voice && (!canSend || talk.recording) ? (
          <HoldToTalkControls talk={talk} disabled={!onSend || draft.sending || inCall} />
        ) : null}

        {!talk.recording ? (
          <Button
            type="submit"
            size="icon"
            aria-label={t`Send reply`}
            disabled={!canSend}
            className="shrink-0 rounded-full"
          >
            <CornerDownLeft size={16} strokeWidth={2} />
          </Button>
        ) : null}
      </div>

      {draft.imageRefusal ? (
        <div
          role="alert"
          data-testid="task-reply-image-refusal"
          className="flex flex-col items-start gap-2 rounded-2xl border border-border bg-muted/50 px-3.5 py-2.5 text-body-sm text-foreground"
        >
          <p>{draft.imageRefusal}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={draft.sending}
            onClick={() => void send("file")}
          >
            <FileIcon data-icon="inline-start" aria-hidden="true" />
            {t`Send as file`}
          </Button>
          <p className="text-muted-foreground">
            {t`The bot can use the file but won't see the picture.`}
          </p>
        </div>
      ) : null}
    </form>
  );
}
