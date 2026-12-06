import { useLingui } from "@lingui/react/macro";
import type { ReplyPreview, ReplyQuote, ThreadMessage } from "@rakazo/contracts";
import {
  formatTimeSeparator,
  isPageOriginReply,
  isPeerReceiptBlocks,
  replyLabel,
  replyLineLabel,
} from "@rakazo/core";
import { Button, cn, Spinner } from "@rakazo/ui-web";
import { ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";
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
export function UnreadDivider({
  afterSeparator = false,
  unreadTarget = false,
}: {
  afterSeparator?: boolean;
  unreadTarget?: boolean;
}) {
  const { t } = useLingui();
  return (
    <div
      data-testid="unread-divider"
      data-unread-target={unreadTarget ? "" : undefined}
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

/** Floating pill below the chat header that jumps up to the first unread message. */
export function UnreadJumpButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  const { t } = useLingui();
  return (
    <Button
      variant="floating"
      size="sm"
      data-testid="jump-to-unread"
      aria-label={t`Jump to new messages`}
      disabled={loading}
      onClick={onClick}
      className="absolute top-(--chat-top-clearance) left-1/2 z-20 -translate-x-1/2 shadow-md transition-colors duration-150 motion-reduce:transition-none"
    >
      {loading ? (
        <Spinner data-icon="inline-start" aria-hidden="true" />
      ) : (
        <ChevronUp
          data-icon="inline-start"
          strokeWidth={2}
          className="text-unread"
          aria-hidden="true"
        />
      )}
      {t`New messages`}
    </Button>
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
  onJump,
}: {
  message: ThreadMessage;
  fallbackText?: string;
  target?: ArtifactTarget;
  author: string;
  onJump?: (id: string) => void;
}) {
  const { t } = useLingui();
  // Peer receipts use internal reply links for routing; their bodies belong in the peer view.
  if (isPeerReceiptBlocks(message.blocks) || isPageOriginReply(message)) return null;
  if (!message.replyToMessageId && message.replyQuote == null) return null;
  // Picked quotes show inside the bubble.
  if (message.replyQuotes?.length) return null;
  const unavailable = message.replyPreview === null || !message.replyToMessageId;
  if (unavailable)
    return (
      <div
        data-testid="reply-parent-preview"
        className={cn(
          "mb-1 truncate text-label text-muted-foreground",
          message.role === "user" && "text-end",
        )}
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
    <div className={cn("flex", message.role === "user" && "justify-end")}>
      <button
        type="button"
        data-testid="reply-parent-preview"
        aria-label={t`Jump to replied message: ${excerpt}`}
        onClick={() => {
          if (message.replyToMessageId) onJump?.(message.replyToMessageId);
        }}
        className="mb-1 flex min-w-0 max-w-full items-center gap-1 text-start text-label text-muted-foreground hover:text-foreground"
        dir="auto"
      >
        <span aria-hidden="true">↩ </span>
        {attachment?.kind === "image" && target ? (
          <ReplyThumbnail attachment={attachment} target={target} lazy />
        ) : null}
        <span className="min-w-0 truncate">
          {author}: {text}
        </span>
      </button>
    </div>
  );
}

/** A reply's picked quotes, each with its comment, inside the reply's bubble. */
export function QuoteWells({
  quotes,
  own,
  onJump,
}: {
  quotes: readonly ReplyQuote[];
  /** In your own bubble, which wears the chat's colour. */
  own: boolean;
  onJump?: (id: string) => void;
}) {
  const { t } = useLingui();
  return (
    <ul aria-label={t`Quotes`} className="m-0 mb-2 flex list-none flex-col gap-1.5 p-0 last:mb-0">
      {quotes.map((quote, index) => {
        const excerpt = quote.quote.replace(/\s+/gu, " ");
        return (
          <li
            // The same words can be quoted twice from different messages.
            key={`${quote.messageId}:${index}`}
            className={cn(
              "rounded-xl px-3 py-2",
              own ? "bg-chat-user-foreground/15" : "bg-foreground/5",
            )}
          >
            <button
              type="button"
              data-testid="reply-quote"
              aria-label={t`Jump to quoted message: ${excerpt.slice(0, 120)}`}
              onClick={() => onJump?.(quote.messageId)}
              // The excerpt is not this reply's own text, so it cannot be quoted from here.
              className="block w-full truncate text-start text-body-sm opacity-80 select-none hover:underline"
              dir="auto"
            >
              {excerpt}
            </button>
            {quote.comment ? (
              <p className="m-0 mt-1 whitespace-pre-wrap wrap-anywhere" dir="auto">
                {quote.comment}
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
