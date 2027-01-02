import { useLingui } from "@lingui/react/macro";
import type { ReplyPreview, ReplyQuote, ThreadMessage } from "@rakazo/contracts";
import {
  formatTimeSeparator,
  isOwnMessage,
  isPageOriginReply,
  isPeerReceiptBlocks,
  replyLabel,
  replyLineLabel,
} from "@rakazo/core";
import { cn, SectionHeading } from "@rakazo/ui-web";
import { ArrowUpLeft, ChevronDown, ChevronRight, Quote, Reply, X } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { useArtifactImage } from "../../../lib/pages/use-artifact-image";
import { useNearViewport } from "../../../lib/use-near-viewport";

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

export const TimeSeparator = memo(function TimeSeparator({
  createdAt,
  locale,
}: {
  createdAt: string;
  locale: string;
}) {
  const { t } = useLingui();
  return (
    <SectionHeading
      variant="label"
      data-testid="time-separator"
      className="mt-5 select-none text-center font-normal"
    >
      {formatTimeSeparator(createdAt, locale, { today: t`Today`, yesterday: t`Yesterday` })}
    </SectionHeading>
  );
});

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

/**
 * Escape dismisses the armed reply. Subscribed again whenever onDismiss changes, so it stays
 * after Escape handlers mounted since.
 */
export function useDismissOnEscape(onDismiss: () => void) {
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
}

export function ComposerReplyPreview({
  author,
  text,
  attachment,
  target,
  onDismiss,
}: {
  author: string;
  text: string;
  attachment?: ReplyPreview["attachment"];
  target?: ArtifactTarget;
  onDismiss: () => void;
}) {
  const { t } = useLingui();
  useDismissOnEscape(onDismiss);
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
        {replyLabel(null, text, attachment, { photo: t`Photo`, attachment: t`Attachment` })}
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

export function ReplyLine({
  message,
  fallbackText,
  target,
  author,
  meId,
  onViewReplies,
}: {
  message: ThreadMessage;
  meId?: string;
  fallbackText?: string;
  target?: ArtifactTarget;
  author: string;
  onViewReplies?: (id: string) => void;
}) {
  const { t } = useLingui();
  // Peer receipts use internal reply links for routing; their bodies belong in the peer view.
  if (isPeerReceiptBlocks(message.blocks) || isPageOriginReply(message)) return null;
  if (!message.replyToMessageId && message.replyQuote == null) return null;
  // Picked quotes show inside the bubble.
  if (message.replyQuotes?.length) return null;
  const own = isOwnMessage(message, meId);
  const unavailable = message.replyPreview === null || !message.replyToMessageId;
  if (unavailable)
    return (
      <div
        data-testid="reply-parent-preview"
        className={cn("mb-1 truncate text-label text-muted-foreground", own && "text-end")}
      >{t`Original message unavailable`}</div>
    );
  const attachment = message.replyPreview?.attachment;
  const text = replyLineLabel(message, fallbackText, {
    photo: t`Photo`,
    attachment: t`Attachment`,
  });
  const excerpt = text.replace(/\s+/gu, " ").slice(0, 120);
  // The wrapper aligns in the frame's direction; the quote keeps its own text direction.
  return (
    <div className={cn("flex", own && "justify-end")}>
      <button
        type="button"
        data-testid="reply-parent-preview"
        aria-label={t`View thread: ${excerpt}`}
        onClick={() => onViewReplies?.(message.id)}
        className="mb-1 flex min-w-0 max-w-full items-center gap-1 text-start text-label text-muted-foreground hover:text-foreground"
        dir="auto"
      >
        <Reply aria-hidden size={14} strokeWidth={1.7} className="shrink-0 rtl:-scale-x-100" />
        {attachment?.kind === "image" && target ? (
          <ReplyThumbnail attachment={attachment} target={target} lazy />
        ) : null}
        <span className="min-w-0 truncate">
          {author}: {text}
        </span>
        {onViewReplies ? (
          <ChevronRight aria-hidden size={14} className="shrink-0 rtl:-scale-x-100" />
        ) : null}
      </button>
    </div>
  );
}

export function QuoteWells({
  quotes,
  onJump,
}: {
  quotes: readonly ReplyQuote[];
  onJump?: (id: string) => void;
}) {
  const { t } = useLingui();
  return (
    <ul
      aria-label={t`Quotes`}
      className="m-0 mb-3 flex min-w-0 list-none flex-col gap-5 p-0 last:mb-0"
    >
      {quotes.map((quote, index) => (
        <QuotedPassage key={`${quote.messageId}:${index}`} quote={quote} onJump={onJump} />
      ))}
    </ul>
  );
}

function QuotedPassage({ quote, onJump }: { quote: ReplyQuote; onJump?: (id: string) => void }) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const excerpt = quote.quote.replace(/\s+/gu, " ");
  return (
    <li className="min-w-0">
      <div className="flex items-start gap-2 text-body-sm opacity-90">
        <button
          type="button"
          data-testid="reply-quote"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="flex min-w-0 flex-1 items-start gap-1.5 text-start select-none hover:underline"
        >
          <Quote aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span
            className={cn(
              "min-w-0 flex-1",
              expanded ? "whitespace-pre-wrap wrap-anywhere" : "truncate",
            )}
            dir="auto"
          >
            {expanded ? quote.quote : excerpt}
          </span>
          <ChevronDown
            aria-hidden
            className={cn("mt-0.5 size-3.5 shrink-0", expanded && "rotate-180")}
          />
        </button>
        {expanded && onJump ? (
          <button
            type="button"
            aria-label={t`Jump to quoted message: ${excerpt.slice(0, 120)}`}
            onClick={() => onJump(quote.messageId)}
            className="rounded hover:bg-current/10"
          >
            <ArrowUpLeft className="size-4" />
          </button>
        ) : null}
      </div>
      {quote.comment ? (
        <p className="m-0 mt-1 whitespace-pre-wrap wrap-anywhere" dir="auto">
          {quote.comment}
        </p>
      ) : null}
    </li>
  );
}
