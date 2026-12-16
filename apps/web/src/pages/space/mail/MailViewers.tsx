import { Trans, useLingui } from "@lingui/react/macro";
import type { MailLabelDto, MailMailboxDto, MailThreadDetailDto } from "@rakazo/contracts";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SectionHeading,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Mail as MailIcon,
  MailOpen,
  Paperclip,
  Send,
  Tag,
} from "lucide-react";
import type { RefObject } from "react";
import { useEffect, useState } from "react";
import { IconTooltip } from "../../../components/IconTooltip";
import { WindowChrome } from "../../../components/WindowChrome";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useSave } from "../../../lib/query/query";
import { EmailBodyFrame } from "./EmailBodyFrame";

export function formatMailTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Takes the address out of a pasted `Name <address>`; the server accepts bare addresses only. */
function parseRecipientInput(raw: string): string[] {
  return raw
    .replace(/"[^"]*"/g, "")
    .split(/[,;]/)
    .flatMap((entry) => {
      const named = [...entry.matchAll(/<([^<>]*)>/g)].map((match) => match[1]!);
      return named.length > 0 ? named : entry.split(/\s+/);
    })
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function ThreadViewer({
  detail,
  allLabels,
  archivePending,
  readPending,
  labelsPending,
  onBack,
  onToggleArchive,
  onToggleRead,
  onUpdateLabels,
  onSent,
  besideRail = false,
  replyInputRef,
}: {
  detail: MailThreadDetailDto;
  allLabels: readonly MailLabelDto[];
  archivePending: boolean;
  readPending: boolean;
  labelsPending: boolean;
  onBack: () => void;
  onToggleArchive: (archived: boolean, throughMessageId: string) => void;
  onToggleRead: (read: boolean, throughMessageId: string) => void;
  onUpdateLabels: (labelIds: string[]) => void;
  onSent: () => void;
  besideRail?: boolean;
  replyInputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useLingui();
  const [replyText, setReplyText] = useState("");
  const latest = detail.messages.at(-1);
  const lastInbound = [...detail.messages].reverse().find((m) => !m.sent);
  const defaultReplyTarget = {
    address: lastInbound?.fromAddress ?? latest?.to[0] ?? "",
    inReplyToMessageId: lastInbound?.id ?? latest?.id,
  };
  const [lockedTarget, setLockedTarget] = useState<{
    address: string;
    inReplyToMessageId: string | undefined;
  } | null>(null);
  const activeReplyTarget = lockedTarget ?? defaultReplyTarget;
  const replyToAddress = activeReplyTarget.address;
  const isArchived = detail.messages.every((m) => m.archivedAt !== null);
  const hasUnread = detail.messages.some((m) => !m.sent && m.readAt === null);
  const currentLabelIds = new Set(detail.labels.map((l) => l.id));

  const replySave = useSave({
    save: (text: string, client) =>
      client.mail.send({
        mailboxId: detail.mailboxId,
        to: [activeReplyTarget.address],
        text,
        inReplyToMessageId: activeReplyTarget.inReplyToMessageId,
      }),
    failed: t`Couldn't send reply`,
    onSaved: () => {
      setReplyText("");
      setLockedTarget(null);
      toast.success(t`Reply sent`);
      onSent();
    },
  });

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center justify-between gap-3 border-b border-border px-6 py-3.5">
        <div className="flex min-w-0 items-center gap-2">
          {besideRail && desktopBridge() ? (
            <WindowChrome besideRail className="max-md:hidden" />
          ) : null}
          <IconTooltip label={t`Back (Esc)`}>
            <Button variant="ghost" size="icon" aria-label={t`Back`} onClick={onBack}>
              <ArrowLeft className="size-4" />
            </Button>
          </IconTooltip>
          <SectionHeading variant="heading" className="truncate">
            {detail.subject || t`(No subject)`}
          </SectionHeading>
        </div>

        {latest ? (
          <div className="flex shrink-0 items-center gap-1">
            <IconTooltip label={isArchived ? t`Move to inbox` : t`Archive`}>
              <Button
                variant="ghost"
                size="icon"
                disabled={archivePending}
                aria-label={isArchived ? t`Move to inbox` : t`Archive`}
                onClick={() => onToggleArchive(!isArchived, latest.id)}
              >
                {isArchived ? (
                  <ArchiveRestore className="size-4" />
                ) : (
                  <Archive className="size-4" />
                )}
              </Button>
            </IconTooltip>
            <IconTooltip label={hasUnread ? t`Mark as read` : t`Mark as unread`}>
              <Button
                variant="ghost"
                size="icon"
                disabled={readPending}
                aria-label={hasUnread ? t`Mark as read` : t`Mark as unread`}
                onClick={() => onToggleRead(hasUnread, latest.id)}
              >
                {hasUnread ? <MailOpen className="size-4" /> : <MailIcon className="size-4" />}
              </Button>
            </IconTooltip>
            {allLabels.length > 0 ? (
              <Popover>
                <PopoverTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={labelsPending}
                      aria-label={t`Labels`}
                    />
                  }
                >
                  <Tag className="size-4" />
                </PopoverTrigger>
                <PopoverContent align="end" className="w-52 p-2">
                  <div className="space-y-1">
                    {allLabels.map((label) => {
                      const checked = currentLabelIds.has(label.id);
                      const checkboxId = `mail-thread-label-${label.id}`;
                      return (
                        <div
                          key={label.id}
                          className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-body-sm hover:bg-accent ${
                            labelsPending ? "pointer-events-none" : ""
                          }`}
                        >
                          <Checkbox
                            id={checkboxId}
                            checked={checked}
                            disabled={labelsPending}
                            onCheckedChange={(next) => {
                              const updated = next
                                ? [...currentLabelIds, label.id]
                                : [...currentLabelIds].filter((id) => id !== label.id);
                              onUpdateLabels(updated);
                            }}
                          />
                          <label
                            htmlFor={checkboxId}
                            className={`min-w-0 flex-1 truncate ${
                              labelsPending ? "cursor-not-allowed opacity-50" : "cursor-pointer"
                            }`}
                          >
                            {label.name}
                          </label>
                        </div>
                      );
                    })}
                  </div>
                </PopoverContent>
              </Popover>
            ) : null}
          </div>
        ) : null}
      </header>

      <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
        {detail.labels.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {detail.labels.map((label) => (
              <Badge key={label.id} variant="secondary">
                {label.name}
              </Badge>
            ))}
          </div>
        ) : null}

        {detail.messages.map((message) => (
          <article
            key={message.id}
            className="rounded-xl border border-border bg-card p-5 space-y-3"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-1.5 text-body font-medium text-foreground">
                  <span className="truncate">{message.fromName || message.fromAddress}</span>
                  {message.fromName ? (
                    <span className="truncate text-label font-normal text-muted-foreground">
                      {message.fromAddress}
                    </span>
                  ) : null}
                  {!message.sent && !message.verified ? (
                    <Badge variant="outline">
                      <Trans>Unverified</Trans>
                    </Badge>
                  ) : null}
                </p>
                <p className="truncate text-caption text-muted-foreground">
                  <Trans>To:</Trans> {message.to.join(", ")}
                </p>
                {message.cc.length > 0 ? (
                  <p className="truncate text-caption text-muted-foreground">
                    <Trans>Cc:</Trans> {message.cc.join(", ")}
                  </p>
                ) : null}
              </div>
              <span className="shrink-0 text-caption tabular-nums text-muted-foreground">
                {formatMailTimestamp(message.receivedAt)}
              </span>
            </div>
            <EmailBodyFrame text={message.text} title={message.subject || t`Email message`} />
            {message.attachments.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {message.attachments.map((file, idx) => (
                  <Badge key={`${file.name}-${idx}`} variant="outline">
                    <Paperclip className="size-3 me-1" />
                    {file.name}
                  </Badge>
                ))}
              </div>
            ) : null}
          </article>
        ))}
      </div>

      {replyToAddress ? (
        <form
          className="border-t border-border bg-background px-6 py-4"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = replyText.trim();
            if (!trimmed) return;
            replySave.run(trimmed);
          }}
        >
          <div className="space-y-2">
            <Textarea
              ref={replyInputRef}
              rows={3}
              value={replyText}
              onChange={(event) => {
                const next = event.target.value;
                setReplyText(next);
                if (!next) {
                  setLockedTarget(null);
                } else if (!lockedTarget) {
                  setLockedTarget(defaultReplyTarget);
                }
              }}
              placeholder={t`Reply to ${replyToAddress}…`}
            />
            <div className="flex justify-end">
              <Button type="submit" size="sm" disabled={replySave.pending || !replyText.trim()}>
                <Send className="size-3.5" data-icon="inline-start" />
                <Trans>Send reply</Trans>
              </Button>
            </div>
          </div>
        </form>
      ) : null}
    </div>
  );
}

export function ComposeMailDialog({
  open,
  onOpenChange,
  mailboxes,
  defaultMailboxId,
  onSent,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mailboxes: readonly MailMailboxDto[];
  defaultMailboxId: string;
  onSent: () => void;
}) {
  const { t } = useLingui();
  const [mailboxId, setMailboxId] = useState(defaultMailboxId);
  const [toRaw, setToRaw] = useState("");
  const [ccRaw, setCcRaw] = useState("");
  const [subject, setSubject] = useState("");
  const [text, setText] = useState("");

  useEffect(() => {
    setMailboxId(defaultMailboxId);
  }, [defaultMailboxId]);

  const sendSave = useSave({
    save: (
      input: {
        mailboxId: string;
        to: string[];
        cc?: string[];
        subject: string;
        text: string;
      },
      client,
    ) => client.mail.send(input),
    failed: t`Couldn't send email`,
    onSaved: () => {
      setToRaw("");
      setCcRaw("");
      setSubject("");
      setText("");
      toast.success(t`Email sent`);
      onSent();
    },
  });

  const toList = parseRecipientInput(toRaw);
  const ccList = parseRecipientInput(ccRaw);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100%-2rem)] overflow-y-auto pointer-fine:max-h-[calc(100%-5rem)] sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle>
            <Trans>New email</Trans>
          </DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (toList.length === 0 || !subject.trim() || !text.trim()) return;
            sendSave.run({
              mailboxId,
              to: toList,
              ...(ccList.length > 0 ? { cc: ccList } : {}),
              subject: subject.trim(),
              text: text.trim(),
            });
          }}
        >
          <FieldGroup>
            {mailboxes.length > 1 ? (
              <Field>
                <FieldLabel>
                  <Trans>From</Trans>
                </FieldLabel>
                <OptionSelect
                  value={mailboxId}
                  onValueChange={setMailboxId}
                  options={mailboxes.map((m) => ({
                    value: m.id,
                    label: `${m.displayName} (${m.address})`,
                  }))}
                />
              </Field>
            ) : null}
            <Field>
              <FieldLabel>
                <Trans>To</Trans>
              </FieldLabel>
              <Input
                value={toRaw}
                onChange={(event) => setToRaw(event.target.value)}
                placeholder="name@example.com"
                required
              />
            </Field>
            <Field>
              <FieldLabel>
                <Trans>Cc</Trans>
              </FieldLabel>
              <Input
                value={ccRaw}
                onChange={(event) => setCcRaw(event.target.value)}
                placeholder={t`Optional`}
              />
            </Field>
            <Field>
              <FieldLabel>
                <Trans>Subject</Trans>
              </FieldLabel>
              <Input
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                required
              />
            </Field>
            <Field>
              <FieldLabel>
                <Trans>Message</Trans>
              </FieldLabel>
              <Textarea
                rows={6}
                value={text}
                onChange={(event) => setText(event.target.value)}
                required
              />
            </Field>
          </FieldGroup>
          <DialogFooter className="mt-4">
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button
              type="submit"
              disabled={sendSave.pending || toList.length === 0 || !subject.trim() || !text.trim()}
            >
              <Send className="size-3.5" data-icon="inline-start" />
              <Trans>Send</Trans>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
