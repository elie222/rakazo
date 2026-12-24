import { Trans, useLingui } from "@lingui/react/macro";
import { useSecondsSince } from "@rakazo/chat-ui/hooks";
import { PHONE_CALL_SAY_MAX_CHARS, PHONE_NUMBER_MAX_CHARS } from "@rakazo/contracts";
import { displayPhoneNumber } from "@rakazo/core";
import type { PhoneCallBlock } from "@rakazo/i18n/phone-call";
import {
  phoneCallCanTakeOver,
  phoneCallLive,
  phoneCallSpeaker,
  phoneCallStatusLine,
  phoneCallTakenOver,
} from "@rakazo/i18n/phone-call";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  cn,
  Field,
  FieldLabel,
  Input,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, ChevronDown, PhoneOff, PhoneOutgoing } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorDetails } from "../../lib/query/user-error";
import { BuiCard } from "../ai/primitives";
import { ConfirmDialog } from "../ConfirmDialog";
import { ErrorNotice } from "../ErrorNotice";

/** A phone call the bot placed for the user, from dialing to its outcome. */
export function PhoneCallCard({ block }: { block: PhoneCallBlock }) {
  const { t } = useLingui();
  const live = phoneCallLive(block);
  const seconds = useSecondsSince(
    block.takeover === "joined" ? "joined" : block.status,
    block.status === "connected" || block.status === "on_hold",
  );
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const end = useSave({
    save: (_, rpc) => rpc.phoneCalls.end({ callId: block.callId }),
    // The card turns ended from the thread, so the action stays busy until then.
    closesScreen: true,
    onSaved: () => setConfirmOpen(false),
  });
  const [takeOverOpen, setTakeOverOpen] = useState(false);
  const question = live && !phoneCallTakenOver(block) ? block.question?.trim() : undefined;
  return (
    <BuiCard
      data-testid="phone-call-card"
      data-call-status={block.status}
      className="flex w-full max-w-[440px] flex-col gap-2 px-4 py-3"
    >
      <div className="flex items-center gap-3">
        {live ? (
          <PhoneOutgoing className="size-4 shrink-0 text-success" aria-hidden="true" />
        ) : (
          <PhoneOff className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="truncate text-body font-medium text-foreground" dir="auto">
              <Trans>Call to {block.toLabel}</Trans>
            </span>
            <span className="shrink-0 text-label tabular-nums text-muted-foreground">
              {displayPhoneNumber(block.to)}
            </span>
          </div>
          <div className="truncate text-label tabular-nums text-muted-foreground">
            {phoneCallStatusLine(block, seconds)}
          </div>
        </div>
      </div>
      <p className="line-clamp-2 text-body text-muted-foreground" dir="auto">
        {block.goal}
      </p>
      {question ? (
        <div className="rounded-md bg-muted px-3 py-2 text-body">
          <p className="font-medium text-foreground">
            <Trans>The caller needs:</Trans>
          </p>
          <p className="whitespace-pre-wrap wrap-anywhere text-foreground" dir="auto">
            {question}
          </p>
        </div>
      ) : null}
      {live && block.takeover === "missed" ? (
        <p className="text-body text-muted-foreground">
          <Trans>You did not join, so the AI is still on the call.</Trans>
        </p>
      ) : null}
      {live && !phoneCallTakenOver(block) ? <PhoneCallSay callId={block.callId} /> : null}
      {!live && block.outcome ? (
        // The far end's words, summarized: plain text, never markup.
        <p className="whitespace-pre-wrap wrap-anywhere text-body text-foreground" dir="auto">
          {block.outcome}
        </p>
      ) : null}
      {block.lines > 0 ? (
        <Collapsible open={open} className="flex flex-col gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="-ms-2 self-start text-muted-foreground"
            aria-expanded={open}
            onClick={() => setOpen((wasOpen) => !wasOpen)}
          >
            {open ? <Trans>Hide transcript</Trans> : <Trans>Show transcript</Trans>}
            <ChevronDown
              className={cn(
                "size-4 transition-transform duration-150 ease-out motion-reduce:transition-none",
                open && "rotate-180",
              )}
              aria-hidden="true"
            />
          </Button>
          <CollapsibleContent>
            {open ? <PhoneCallTranscript block={block} /> : null}
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      {live ? (
        <div className="flex justify-end gap-2">
          {phoneCallCanTakeOver(block) ? (
            <Button variant="secondary" size="sm" onClick={() => setTakeOverOpen(true)}>
              <Trans>Take over</Trans>
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={end.pending}
            onClick={() => {
              end.reset();
              setConfirmOpen(true);
            }}
          >
            <Trans>End call</Trans>
          </Button>
        </div>
      ) : null}
      {takeOverOpen && live ? (
        <PhoneCallTakeOver callId={block.callId} onClose={() => setTakeOverOpen(false)} />
      ) : null}
      {confirmOpen ? (
        <ConfirmDialog
          title={t`End this call?`}
          confirmLabel={t`End call`}
          busy={end.pending}
          error={end.error && errorDetails(end.error, t`Could not end the call`).message}
          onCancel={() => setConfirmOpen(false)}
          onConfirm={() => end.run()}
        />
      ) : null}
    </BuiCard>
  );
}

/** Asks which phone to ring. The number is used once and never kept. */
function PhoneCallTakeOver({ callId, onClose }: { callId: string; onClose: () => void }) {
  const { t } = useLingui();
  const id = useId();
  const [phone, setPhone] = useState("");
  const takeOver = useSave({
    save: (_, rpc) => rpc.phoneCalls.takeOver({ callId, phone }),
    onSaved: onClose,
  });
  const ready = phone.trim() !== "" && !takeOver.pending;
  return (
    <ConfirmDialog
      title={t`Take over this call?`}
      description={t`Your phone rings. Answer and press 1 to join in place of the AI.`}
      confirmLabel={t`Take over`}
      variant="default"
      busy={takeOver.pending}
      confirmDisabled={!ready}
      error={
        takeOver.error && errorDetails(takeOver.error, t`Could not take over the call`).message
      }
      onCancel={onClose}
      onConfirm={() => takeOver.run()}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) takeOver.run();
        }}
      >
        <Field>
          <FieldLabel htmlFor={id}>
            <Trans>Your phone number</Trans>
          </FieldLabel>
          <Input
            id={id}
            type="tel"
            autoComplete="tel"
            value={phone}
            onChange={(event) => {
              takeOver.reset();
              setPhone(event.target.value);
            }}
            maxLength={PHONE_NUMBER_MAX_CHARS}
            readOnly={takeOver.pending}
          />
        </Field>
      </form>
    </ConfirmDialog>
  );
}

/** A message to the AI on the call; it lands in the transcript as the user's line. */
function PhoneCallSay({ callId }: { callId: string }) {
  const { t } = useLingui();
  const [text, setText] = useState("");
  const say = useSave({
    save: (message: string, rpc) => rpc.phoneCalls.say({ callId, text: message }),
    onSaved: () => setText(""),
    failed: t`Could not send the message`,
  });
  const message = text.trim();
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (message) say.run(message);
      }}
    >
      <Input
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={t`Message the AI on the call`}
        aria-label={t`Message the AI on the call`}
        maxLength={PHONE_CALL_SAY_MAX_CHARS}
        disabled={say.pending}
        dir="auto"
        className="flex-1"
      />
      <Button type="submit" size="icon" aria-label={t`Send`} disabled={say.pending || !message}>
        <ArrowUp aria-hidden="true" />
      </Button>
    </form>
  );
}

/** Read when opened, and again whenever the card's line count changes. */
function PhoneCallTranscript({ block }: { block: PhoneCallBlock }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const read = queries.phoneCalls.transcript.queryOptions({ input: { callId: block.callId } });
  const transcript = useQuery({ ...read, gcTime: 0, retry: false });
  const { refetch } = transcript;
  useEffect(() => {
    // A newer count replaces a read in flight, so the last lines always show.
    void refetch();
  }, [block.lines, refetch]);
  if (transcript.error) {
    return <ErrorNotice error={errorDetails(transcript.error, t`Could not load transcript`)} />;
  }
  if (!transcript.data) {
    return (
      <p role="status" className="text-body text-muted-foreground">
        <Trans>Loading transcript…</Trans>
      </p>
    );
  }
  return (
    <ol
      aria-label={t`Transcript`}
      className="flex max-h-[min(38vh,28rem)] flex-col gap-2 overflow-auto text-body"
    >
      {transcript.data.lines.map((line, index) => (
        <li key={index} dir="auto" className="whitespace-pre-wrap wrap-anywhere">
          {line.speaker === "note" ? (
            <span className="text-muted-foreground">{line.text}</span>
          ) : (
            <>
              <span className="font-medium text-foreground">
                {phoneCallSpeaker(line.speaker, block.toLabel)}
              </span>{" "}
              <span className="text-foreground">{line.text}</span>
            </>
          )}
        </li>
      ))}
    </ol>
  );
}
