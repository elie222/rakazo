import { useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import { REPLY_QUOTE_COMMENT_MAX_LENGTH } from "@rakazo/contracts";
import { Button, Input } from "@rakazo/ui-web";
import { X } from "lucide-react";
import { useDismissOnEscape } from "../chat/chat-context";
import { composerKey } from "./composer-key";
import type { ArmedQuote } from "./use-composer-actions";

export type QuoteActions = {
  authorOf: (message: ThreadMessage) => string;
  remove: (index: number) => void;
  comment: (index: number, comment: string) => void;
};

export function ComposerQuotes({
  quotes,
  actions,
  onCancel,
  enterToSend,
  onSend,
}: {
  quotes: readonly ArmedQuote[];
  actions: QuoteActions;
  onCancel: () => void;
  enterToSend: boolean;
  onSend: () => void;
}) {
  const { t } = useLingui();
  useDismissOnEscape(onCancel);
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
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t`Remove quote: ${excerpt}`}
                // The last quote going cancels the reply, as the chip's own cancel does.
                onClick={() => (quotes.length === 1 ? onCancel() : actions.remove(index))}
                className="shrink-0 text-muted-foreground"
              >
                <X />
              </Button>
            </div>
            <Input
              autoFocus={index === quotes.length - 1}
              onKeyDown={(event) => {
                if (composerKey(event, enterToSend).type === "send") {
                  event.preventDefault();
                  onSend();
                }
              }}
              size="sm"
              data-testid="quote-comment"
              value={quote.comment ?? ""}
              maxLength={REPLY_QUOTE_COMMENT_MAX_LENGTH}
              placeholder={t`Add a comment`}
              aria-label={t`Comment on: ${excerpt}`}
              onChange={(event) => actions.comment(index, event.target.value)}
              className="mt-1.5 scroll-mb-2 bg-background"
              dir="auto"
            />
          </li>
        );
      })}
    </ul>
  );
}
