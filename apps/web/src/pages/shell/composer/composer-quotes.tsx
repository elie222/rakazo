import { useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import { REPLY_QUOTE_COMMENT_MAX_LENGTH } from "@rakazo/contracts";
import { Input } from "@rakazo/ui-web";
import { X } from "lucide-react";
import { useEventListener } from "../../../lib/use-event-listener";
import type { ArmedQuote } from "./use-composer-actions";

export type QuoteActions = {
  authorOf: (message: ThreadMessage) => string;
  remove: (index: number) => void;
  comment: (index: number, comment: string) => void;
};

/**
 * The passages the next reply quotes, above the message field. Each takes a comment once there
 * are several; with one, the message itself is the comment.
 */
export function ComposerQuotes({
  quotes,
  actions,
  onCancel,
}: {
  quotes: readonly ArmedQuote[];
  actions: QuoteActions;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  useEventListener(window, "keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (event.keyCode === 229) return;
    event.preventDefault();
    onCancel();
  });
  return (
    <ul
      aria-label={t`Quotes`}
      data-testid="composer-quotes"
      className="mb-2 flex max-h-[40dvh] list-none flex-col gap-1.5 overflow-y-auto"
    >
      {quotes.map((quote, index) => {
        const excerpt = quote.text.replace(/\s+/gu, " ").slice(0, 120);
        return (
          <li
            key={`${quote.message.id}:${quote.text}`}
            data-testid="reply-chip"
            className="rounded-xl border border-border bg-muted px-3 py-1.5 text-body-sm"
          >
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-muted-foreground" dir="auto">
                <span className="font-medium">{actions.authorOf(quote.message)}</span>: {excerpt}
              </span>
              <button
                type="button"
                aria-label={t`Remove quote: ${excerpt}`}
                // The last quote going cancels the reply, as the chip's own cancel does.
                onClick={() => (quotes.length === 1 ? onCancel() : actions.remove(index))}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <X size={13} strokeWidth={2} />
              </button>
            </div>
            {quotes.length > 1 || quote.comment ? (
              <Input
                size="sm"
                data-testid="quote-comment"
                value={quote.comment ?? ""}
                maxLength={REPLY_QUOTE_COMMENT_MAX_LENGTH}
                placeholder={t`Add a comment`}
                aria-label={t`Comment on: ${excerpt}`}
                onChange={(event) => actions.comment(index, event.target.value)}
                className="mt-1.5 bg-background"
                dir="auto"
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
