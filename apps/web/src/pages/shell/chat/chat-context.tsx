import { useLingui } from "@lingui/react/macro";
import type { ExtraReplyQuote, ReplyPreview, ThreadMessage } from "@rakazo/contracts";
import {
  formatTimeSeparator,
  isPageOriginReply,
  isPeerReceiptBlocks,
  isQuotesOnlyMessage,
  replyLabel,
  replyLineLabel,
  replyLineText,
} from "@rakazo/core";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { useArtifactImage } from "../../../lib/pages/use-artifact-image";
import { useNearViewport } from "../../../lib/use-near-viewport";
import { quoteExcerpt } from "./chat-shared";

function ReplyThumbnail({
  attachment,
  target,
  lazy = false,
}: {
  lazy?: boolean;
  attachment: NonNullable<ReplyPreview["attachment"]>;
  target: ArtifactTarget;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const visible = useNearViewport(container, lazy);
  const src = useArtifactImage(target, attachment.artifactId, visible);
  return (
    <span
      ref={container}
      aria-hidden="true"
      className="size-8 shrink-0 overflow-hidden rounded-md bg-muted"
    >
      {src ? (
        <img
          src={src}
          alt=""
          className="size-full object-cover"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      ) : null}
    </span>
  );
}

export function TimeSeparator({ createdAt, locale }: { createdAt: string; locale: string }) {
  const { t } = useLingui();
  return (
    <h3
      data-testid="time-separator"
      className="mt-5 select-none text-center text-label font-normal text-muted-foreground"
    >
      {formatTimeSeparator(createdAt, locale, { today: t`Today`, yesterday: t`Yesterday` })}
    </h3>
  );
}

/** Marks where the messages the user hadn't seen yet begin. */
export function UnreadDivider({ afterSeparator = false }: { afterSeparator?: boolean }) {
  const { t } = useLingui();
  return (
    <div
      data-testid="unread-divider"
      className={`flex select-none items-center gap-2.5 pb-2 ${afterSeparator ? "pt-0" : "pt-3.5"}`}
    >
      <span aria-hidden="true" className="h-px flex-1 bg-unread opacity-50" />
      <span className="text-label font-semibold uppercase tracking-[0.5px] text-unread">
        <span aria-hidden="true">{t`New`}</span>
        <span className="sr-only">{t`New messages`}</span>
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-unread opacity-50" />
    </div>
  );
}

export function ComposerReplyPreview({
  author,
  text,
  quote,
  attachment,
  target,
  onDismiss,
}: {
  author: string;
  text: string;
  quote?: string | null;
  attachment?: ReplyPreview["attachment"];
  target?: ArtifactTarget;
  onDismiss: () => void;
}) {
  const { t } = useLingui();
  // Subscribed again whenever onDismiss changes, so it stays after Escape handlers mounted since.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.isComposing &&
        event.keyCode !== 229
      ) {
        event.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);
  return (
    <div
      data-testid="reply-chip"
      className="mb-2 flex items-center gap-2 rounded-xl border border-border bg-muted px-3 py-1.5 text-body-sm"
    >
      {attachment?.kind === "image" && target ? (
        <ReplyThumbnail attachment={attachment} target={target} />
      ) : null}
      <span className="min-w-0 flex-1 truncate text-muted-foreground" dir="auto">
        <span className="font-medium">{author}</span>:{" "}
        {replyLabel(quote, text, attachment, { photo: t`Photo`, attachment: t`Attachment` })}
      </span>
      <button
        type="button"
        aria-label={t`Cancel reply`}
        onClick={onDismiss}
        className="shrink-0 text-muted-foreground hover:text-foreground"
      >
        <X size={13} strokeWidth={2} />
      </button>
    </div>
  );
}

/** Whether a message shows the quotes or the message it replies to. */
export function hasReplyLine(message: ThreadMessage): boolean {
  // Peer receipts use internal reply links for routing; their bodies belong in the peer view.
  if (isPeerReceiptBlocks(message.blocks) || isPageOriginReply(message)) return false;
  return Boolean(
    message.replyToMessageId || message.replyQuote != null || message.extraReplyQuotes?.length,
  );
}

function QuoteWell({
  testId,
  textTestId,
  words,
  author,
  comment,
  thumbnail,
  jumpLabel,
  onJump,
}: {
  testId: string;
  textTestId: string;
  words: string;
  author?: string;
  comment?: string | null;
  thumbnail?: ReactNode;
  jumpLabel: string;
  onJump?: () => void;
}) {
  const line = (
    <>
      {thumbnail}
      <span
        className="min-w-0 flex-1 truncate text-body-sm text-muted-foreground group-data-[surface=accent]/wells:text-chat-user-foreground/80"
        dir="auto"
      >
        {author ? `${author}: ` : null}
        <span data-testid={textTestId}>{words}</span>
      </span>
    </>
  );
  return (
    <li className="min-w-0 rounded-xl bg-foreground/5 px-3 py-2.5 group-data-[surface=accent]/wells:bg-chat-user-foreground/15">
      {onJump ? (
        <button
          type="button"
          data-testid={testId}
          aria-label={jumpLabel}
          onClick={onJump}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          {line}
        </button>
      ) : (
        <div data-testid={testId} className="flex min-w-0 items-center gap-2">
          {line}
        </div>
      )}
      {comment ? (
        <p
          data-testid="reply-quote-comment"
          className="m-0 mt-1.5 line-clamp-3 break-words border-chat-user border-s-2 ps-2.5 text-body group-data-[surface=accent]/wells:border-chat-user-foreground"
          dir="auto"
        >
          {comment}
        </p>
      ) : null}
    </li>
  );
}

/** A sent reply's quotes, stacked as wells inside its bubble. */
export function ReplyLine({
  message,
  fallbackText,
  target,
  author,
  authorOf,
  surface,
  onJump,
}: {
  message: ThreadMessage;
  fallbackText?: string;
  target?: ArtifactTarget;
  /** Who wrote the first quoted message, and each further one. */
  author?: string;
  authorOf?: (quote: ExtraReplyQuote, index: number) => string | undefined;
  surface?: "accent";
  onJump?: (id: string, quote?: string) => void;
}) {
  const { t } = useLingui();
  if (!hasReplyLine(message)) return null;
  const extraQuotes = message.extraReplyQuotes ?? [];
  const unavailable = message.replyPreview === null || !message.replyToMessageId;
  const attachment = message.replyPreview?.attachment;
  const text = replyLineLabel(message, fallbackText, {
    photo: t`Photo`,
    attachment: t`Attachment`,
  });
  // The accessible name keeps a shorter excerpt than the well, which clips the rest itself.
  const excerpt = quoteExcerpt(text).slice(0, 120);
  // A saved preview alone can also be a whole-message reply; quote metadata identifies a picked passage.
  const quoted =
    Boolean(message.replyQuote?.trim()) &&
    (isQuotesOnlyMessage(message) ||
      Boolean(message.replyQuoteComment) ||
      extraQuotes.length > 0 ||
      message.replyQuote !== message.replyPreview?.text);
  const replyTo = message.replyToMessageId;
  return (
    <ul
      aria-label={t`Quotes`}
      data-testid="reply-quote-wells"
      data-surface={surface}
      className="group/wells m-0 flex w-full min-w-0 list-none flex-col gap-2 p-0"
    >
      {unavailable ? (
        <QuoteWell
          testId="reply-parent-preview"
          textTestId="quote-card-text"
          words={t`Original message unavailable`}
          comment={message.replyQuoteComment}
          jumpLabel=""
        />
      ) : (
        <QuoteWell
          testId="reply-parent-preview"
          textTestId={quoted ? "quote-jump" : "quote-card-text"}
          words={quoteExcerpt(text)}
          author={author}
          comment={message.replyQuoteComment}
          thumbnail={
            attachment?.kind === "image" && target ? (
              <ReplyThumbnail attachment={attachment} target={target} lazy />
            ) : null
          }
          jumpLabel={
            quoted
              ? t`Jump to original message: ${excerpt}`
              : t`Jump to replied message: ${excerpt}`
          }
          onJump={() => {
            if (!replyTo) return;
            if (quoted) onJump?.(replyTo, message.replyQuote);
            else onJump?.(replyTo);
          }}
        />
      )}
      {extraQuotes.map((quote, index) => {
        const label = replyLineText(quote.text, undefined, "");
        const excerpt = quoteExcerpt(label).slice(0, 120);
        return (
          <QuoteWell
            // The same text can be quoted twice from different messages, so the place keeps keys apart.
            key={`${quote.messageId}:${index}`}
            testId="reply-extra-preview"
            textTestId="quote-jump"
            words={quoteExcerpt(label)}
            author={authorOf?.(quote, index)}
            comment={quote.comment}
            jumpLabel={t`Jump to original message: ${excerpt}`}
            onJump={() => onJump?.(quote.messageId, quote.text)}
          />
        );
      })}
    </ul>
  );
}
