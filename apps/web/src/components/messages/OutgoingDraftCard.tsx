import { Trans, useLingui } from "@lingui/react/macro";
import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import {
  OutgoingDraftValues,
  outgoingDraftAnswer,
  outgoingDraftPresentation,
} from "@rakazo/contracts";
import {
  Button,
  buttonVariants,
  Input,
  Label,
  Textarea,
  toast,
  writeClipboard,
} from "@rakazo/ui-web";
import { ArrowUpRight, Copy, Globe, Mail, MessageSquare } from "lucide-react";
import { useId, useState } from "react";
import type { ArtifactTarget } from "../../lib/pages/artifact-open";
import { useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { Notice } from "../Notice";
import { ChatCard, ChatCardActions, ChatCardHeader } from "./ChatCard";
import { ChatCardStatus } from "./ChatCardStatus";

export function OutgoingDraftCard({
  block,
  message,
  target,
  canAnswer,
}: {
  block: Extract<MessageBlock, { kind: "ask" }>;
  message: ThreadMessage;
  target: ArtifactTarget;
  canAnswer: boolean;
}) {
  const draft = block.outgoingDraft!;
  const { t } = useLingui();
  const id = useId();
  const [values, setValues] = useState(draft.values);
  const answer = useSave({
    save: (input: string, rpc) =>
      rpc.threads.answer({
        ...target,
        runId: message.runId!,
        messageId: message.id,
        answer: input,
      }),
  });
  const { status, shown, isEmail, isPost, isReply } = outgoingDraftPresentation(
    block,
    draft.values,
    values,
    canAnswer && Boolean(message.runId),
    !answer.pending && !answer.error ? answer.input : undefined,
  );
  const open = status === "pending";
  const toLabel = t`To`;
  const Icon = isEmail ? Mail : isPost ? Globe : MessageSquare;
  const [copying, setCopying] = useState(false);
  async function copyDraft() {
    if (values.kind !== "email" || copying) return;
    setCopying(true);
    try {
      const text = [
        `${t`To`}: ${values.to}`,
        `${t`Subject`}: ${values.subject}`,
        "",
        values.body,
      ].join("\n");
      if (await writeClipboard(text)) toast.success(t`Draft copied`);
      else toast.error(t`Couldn’t copy the draft`);
    } finally {
      setCopying(false);
    }
  }
  const inlineField = "rounded-sm border-transparent px-0 py-0 shadow-none dark:bg-transparent";

  return (
    <ChatCard data-testid="outgoing-draft-card" size={isEmail ? "lg" : "xl"}>
      <ChatCardHeader
        icon={<Icon aria-hidden="true" className="size-4 shrink-0" />}
        label={isReply ? t`${draft.source} reply` : t`${draft.source} draft`}
        action={
          isPost && draft.replyLink ? (
            <a
              href={draft.replyLink}
              target="_blank"
              rel="noreferrer"
              className={`${buttonVariants({ variant: "ghost", size: "xs" })} -me-2 font-normal text-muted-foreground hover:text-foreground`}
            >
              <Trans>View post</Trans>
              <ArrowUpRight aria-hidden="true" className="size-3.5" />
            </a>
          ) : null
        }
      />
      {open && block.detail ? (
        <p className="mt-3 whitespace-pre-wrap break-words border-s-2 border-warning ps-3 text-body-sm">
          {block.detail}
        </p>
      ) : null}
      <fieldset disabled={answer.pending} className="mt-3 min-w-0">
        {shown.kind === "email" ? (
          open && values.kind === "email" ? (
            <Input
              aria-label={t`Subject`}
              placeholder={t`Subject`}
              className={`${inlineField} mb-1 font-semibold text-heading3 md:text-heading3`}
              value={values.subject}
              onChange={(event) => setValues({ ...values, subject: event.target.value })}
            />
          ) : shown.subject ? (
            <p className="mb-1 break-words py-1 text-body-lg font-semibold">{shown.subject}</p>
          ) : null
        ) : null}
        {shown.kind === "post" || values.kind === "post" ? null : (
          <div className="flex min-w-0 items-baseline gap-3 border-b border-border pb-2">
            {open ? (
              <Label
                htmlFor={`${id}-to`}
                className="shrink-0 text-body-sm font-normal text-muted-foreground"
              >
                {toLabel}
              </Label>
            ) : (
              <span className="shrink-0 text-body-sm text-muted-foreground">{toLabel}</span>
            )}
            {open ? (
              <Textarea
                id={`${id}-to`}
                rows={1}
                inputMode={isEmail ? "email" : "text"}
                spellCheck={false}
                autoCapitalize="none"
                className={`${inlineField} min-h-0 resize-none break-all`}
                value={values.to}
                onChange={(event) => setValues({ ...values, to: event.target.value })}
              />
            ) : (
              <p className="min-w-0 break-all text-body">{shown.to}</p>
            )}
          </div>
        )}
        <div className={isEmail ? "mt-3" : "mt-1"}>
          {open ? (
            <Textarea
              aria-label={t`Message`}
              placeholder={t`Message`}
              rows={isPost ? 1 : 3}
              className={`${inlineField} ${isPost ? "field-sizing-content min-h-6" : "min-h-20"} resize-none leading-relaxed`}
              value={values.body}
              onChange={(event) => setValues({ ...values, body: event.target.value })}
            />
          ) : (
            <p className="whitespace-pre-wrap break-words text-body leading-relaxed">
              {shown.body}
            </p>
          )}
        </div>
      </fieldset>
      {open ? (
        <ChatCardActions>
          <Button
            type="button"
            disabled={answer.pending || !OutgoingDraftValues.safeParse(values).success}
            onClick={() => answer.run(outgoingDraftAnswer(values))}
          >
            {isPost ? <Trans>Post</Trans> : <Trans>Send</Trans>}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={answer.pending}
            onClick={() => answer.run("deny")}
          >
            <Trans>Discard</Trans>
          </Button>
          {isEmail ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ms-auto text-muted-foreground"
              disabled={answer.pending || copying}
              onClick={() => void copyDraft()}
            >
              <Copy aria-hidden="true" data-icon="inline-start" />
              <Trans>Copy</Trans>
            </Button>
          ) : null}
        </ChatCardActions>
      ) : (
        <ChatCardStatus checked={status === "approved"}>
          {status === "superseded"
            ? t`Closed by a new message`
            : status === "expired"
              ? t`Expired`
              : status === "discarded"
                ? t`Discarded`
                : status === "approved"
                  ? t`Approved`
                  : t`No longer active`}
        </ChatCardStatus>
      )}
      {answer.error ? (
        <Notice tone="error" className="mt-3">
          {errorText(answer.error, t`Couldn’t submit the draft`)}
        </Notice>
      ) : null}
    </ChatCard>
  );
}
