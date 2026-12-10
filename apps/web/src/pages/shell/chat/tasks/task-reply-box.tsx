import { useLingui } from "@lingui/react/macro";
import { isImageInputConfirmation, newClientId } from "@rakazo/core";
import { Button, toast } from "@rakazo/ui-web";
import { CornerDownLeft, FileIcon, Paperclip, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useCallSession } from "../../../../lib/calls/call-session";
import { errorText } from "../../../../lib/query/user-error";
import { HoldToTalkControls, HoldToTalkStrip, useHoldToTalk } from "../../composer/hold-to-talk";

/** Unsent replies by thread, with the send name each one keeps until it is edited. */
const drafts = new Map<string, { text: string; files: File[]; nonce: string }>();

/** Hold-to-talk is offered where the account can dictate; transcribe picks the server's recognizer. */
export type TaskVoice = { transcribe?: boolean };

/**
 * A rounded box like the chat's composer, for a reply in a thread or a new task: files on the
 * left, then the words, then the microphone while it is empty and the send key once it is not.
 */
export function ReplyBox({
  placeholder,
  onSend,
  testId,
  draftKey,
  voice,
  attachFiles = false,
}: {
  placeholder: string;
  onSend?: (
    text: string,
    files: File[],
    clientNonce: string,
    imageHandling?: "file",
  ) => Promise<unknown>;
  testId: string;
  /** Keeps the draft while another thread is open. */
  draftKey?: string;
  voice?: TaskVoice | null;
  attachFiles?: boolean;
}) {
  const { t } = useLingui();
  const [saved] = useState(() => (draftKey ? drafts.get(draftKey) : undefined));
  const [text, setText] = useState(saved?.text ?? "");
  const [files, setFiles] = useState<File[]>(saved?.files ?? []);
  const [sending, setSending] = useState(false);
  // A recipient that cannot read an image refuses the draft; the reader may send it as a file.
  const [imageRefusal, setImageRefusal] = useState<string | null>(null);
  // One send per draft: retrying the same draft asks the server for the message it may already hold.
  const draftNonce = useRef(saved?.nonce ?? newClientId());
  useEffect(() => {
    if (!draftKey) return;
    if (text || files.length) drafts.set(draftKey, { text, files, nonce: draftNonce.current });
    else drafts.delete(draftKey);
  }, [draftKey, text, files]);
  // An edited draft is a different message, so it gets its own send name.
  const edited = () => {
    draftNonce.current = newClientId();
    setImageRefusal(null);
  };
  const fileInput = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const disabled = !onSend;
  // A call holds the microphone, as it does for the chat's composer.
  const onCall = useCallSession() !== null;
  const talk = useHoldToTalk({
    transcribe: voice?.transcribe,
    disabled: disabled || sending || !voice || onCall,
    // Dictated words join the draft for the reader to check and send.
    onText: (heard) => {
      edited();
      setText((current) => (current.trim() ? `${current.trimEnd()} ${heard}` : heard));
      field.current?.focus();
    },
  });
  const empty = !text.trim() && files.length === 0;
  async function send(imageHandling?: "file") {
    const value = text.trim();
    if ((!value && files.length === 0) || !onSend || sending) return;
    setSending(true);
    try {
      const nonce = draftNonce.current;
      await (imageHandling
        ? onSend(value, files, nonce, imageHandling)
        : onSend(value, files, nonce));
      // The box may have closed while it sent, so the sent draft is dropped here, not by the effect.
      if (draftKey && drafts.get(draftKey)?.nonce === nonce) drafts.delete(draftKey);
      draftNonce.current = newClientId();
      setText("");
      setFiles([]);
      setImageRefusal(null);
    } catch (error) {
      const message = errorText(error, t`Couldn't send. Try again.`);
      if (isImageInputConfirmation(error)) setImageRefusal(message);
      else toast.error(message);
    } finally {
      setSending(false);
    }
  }
  return (
    <form
      data-testid={testId}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <div className="flex flex-col rounded-[22px] border border-border bg-background py-1.5 shadow-xs transition-colors duration-150 focus-within:border-ring motion-reduce:transition-none">
        {files.length ? (
          <ul className="flex flex-wrap gap-1.5 px-3 pt-1.5 pb-1">
            {files.map((file, index) => (
              <li
                key={`${index}:${file.name}`}
                className="flex max-w-full items-center gap-1.5 rounded-full bg-muted py-1 ps-2.5 pe-1 text-body-sm text-foreground"
              >
                <Paperclip aria-hidden size={13} strokeWidth={1.8} className="shrink-0" />
                <span className="min-w-0 truncate" dir="auto">
                  {file.name}
                </span>
                <button
                  type="button"
                  disabled={sending}
                  aria-label={t`Remove ${file.name}`}
                  onClick={() => {
                    edited();
                    setFiles((current) => current.filter((_, i) => i !== index));
                  }}
                  className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X aria-hidden size={12} strokeWidth={2} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex items-end gap-1 px-1.5">
          {attachFiles ? (
            <>
              <button
                type="button"
                aria-label={t`Add files`}
                disabled={disabled || sending || talk.recording !== null}
                onClick={() => fileInput.current?.click()}
                className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground/75 hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <Plus aria-hidden size={19} strokeWidth={1.8} />
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  const picked = [...(event.target.files ?? [])];
                  if (picked.length) {
                    edited();
                    setFiles((current) => [...current, ...picked]);
                  }
                  event.target.value = "";
                }}
              />
            </>
          ) : (
            <span className="w-2 shrink-0" />
          )}
          {talk.recording ? (
            <div className="flex min-h-8 min-w-0 flex-1 items-center px-1">
              <HoldToTalkStrip talk={talk} />
            </div>
          ) : (
            <textarea
              ref={field}
              rows={1}
              value={text}
              disabled={disabled || sending}
              aria-label={placeholder}
              placeholder={placeholder}
              onChange={(event) => {
                edited();
                setText(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send();
                }
              }}
              className="max-h-40 min-h-8 flex-1 resize-none bg-transparent px-1 py-1 text-body-lg text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground disabled:cursor-not-allowed"
            />
          )}
          {voice && empty && !sending ? (
            <HoldToTalkControls talk={talk} disabled={disabled} />
          ) : (
            <button
              type="submit"
              aria-label={t`Send`}
              disabled={disabled || sending || empty}
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground"
            >
              <CornerDownLeft aria-hidden size={18} strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>
      {imageRefusal ? (
        <div
          role="alert"
          className="flex flex-col items-start gap-2 px-3 pt-2 text-body-sm text-muted-foreground"
        >
          <p>{imageRefusal}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={sending}
            onClick={() => void send("file")}
          >
            <FileIcon data-icon="inline-start" aria-hidden="true" />
            {t`Send as file`}
          </Button>
          <p>{t`The bot can use the file but won't see the picture.`}</p>
        </div>
      ) : null}
    </form>
  );
}
