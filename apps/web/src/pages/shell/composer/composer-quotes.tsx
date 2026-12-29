import { useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import { REPLY_QUOTE_COMMENT_MAX_LENGTH } from "@rakazo/contracts";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import { Textarea } from "@rakazo/ui-web/components/ui/textarea";
import { Pencil, TextQuote, X } from "lucide-react";
import { useId, useState } from "react";
import { useDismissOnEscape } from "../chat/chat-context";

export type QuoteActions = {
  authorOf: (message: ThreadMessage) => string;
  remove: (index: number) => void;
  comment: (index: number, comment: string) => void;
};

type Props = {
  quotes: readonly {
    key: string;
    author: string;
    text: string;
    comment?: string;
    autoOpen?: boolean;
  }[];
  actions: Pick<QuoteActions, "remove" | "comment">;
  onCancel: () => void;
  onSave: () => void;
  onSend: () => void;
  disabled: boolean;
};

export function ComposerQuotes(props: Props) {
  const { t } = useLingui();
  useDismissOnEscape(props.onCancel);
  return (
    <ul
      aria-label={t`Quotes`}
      data-testid="composer-quotes"
      className="mb-2 flex max-h-[30dvh] list-none flex-wrap gap-1.5 overflow-y-auto"
    >
      {props.quotes.map((quote, index) => (
        <Citation key={quote.key} {...props} index={index} />
      ))}
    </ul>
  );
}

function Citation({
  quotes,
  index,
  actions,
  onCancel,
  onSave,
  onSend,
  disabled,
}: Props & { index: number }) {
  const { t } = useLingui();
  const quote = quotes[index]!;
  const excerpt = quote.text.replace(/\s+/gu, " ").slice(0, 120);
  const id = useId();
  const [open, setOpen] = useState(index === quotes.length - 1 && quote.autoOpen !== false);
  // A new citation has no saved version. Cancel removes it, or restores an edit.
  const [saved, setSaved] = useState<string | null>(open ? null : (quote.comment ?? ""));
  const remove = () => (quotes.length === 1 ? onCancel() : actions.remove(index));
  function cancel() {
    setOpen(false);
    if (saved === null) remove();
    else if (saved !== (quote.comment ?? "")) actions.comment(index, saved);
    onSave();
  }
  function finish(send: boolean) {
    setOpen(false);
    setSaved(quote.comment ?? "");
    onSave();
    if (send) onSend();
  }
  return (
    <li
      data-testid="reply-chip"
      className="flex min-w-0 max-w-full items-center rounded-xl bg-muted pe-1 text-body-sm"
    >
      <Popover
        open={open}
        triggerId={id}
        onOpenChange={(next, details) => {
          if (details.reason === "escape-key") {
            cancel();
            return;
          }
          if (!next) setSaved(quote.comment ?? "");
          setOpen(next);
        }}
      >
        <PopoverTrigger
          id={id}
          aria-label={t`Edit citation: ${excerpt}`}
          title={`${quote.author}: ${quote.text}`}
          className="flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-start hover:bg-foreground/5"
        >
          <TextQuote className="size-4 shrink-0 text-muted-foreground" />
          <span className="max-w-56 truncate" dir="auto">
            {saved?.trim() || excerpt}
          </span>
          <Pencil className="size-3 shrink-0 text-muted-foreground" />
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          initialFocus={false}
          finalFocus={false}
          aria-label={t`Comment on: ${excerpt}`}
          className="w-80 max-w-[calc(100vw-2rem)] gap-2 rounded-xl"
        >
          <span className="truncate px-1 text-body-sm text-muted-foreground" dir="auto">
            {quote.author}: {excerpt}
          </span>
          <Textarea
            autoFocus
            data-testid="quote-comment"
            value={quote.comment ?? ""}
            maxLength={REPLY_QUOTE_COMMENT_MAX_LENGTH}
            aria-label={t`Comment on: ${excerpt}`}
            dir="auto"
            onChange={(event) => actions.comment(index, event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) {
                if (event.key === "Escape") event.stopPropagation();
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancel();
              }
              if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                const send = event.metaKey || event.ctrlKey;
                if (!send || !disabled) finish(send);
              }
            }}
            className="max-h-40 resize-none rounded-none border-0 px-1 py-0.5 shadow-none focus-visible:ring-0 dark:bg-transparent"
          />
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={cancel}>{t`Cancel`}</Button>
            <Button size="sm" onClick={() => finish(false)}>{t`Save`}</Button>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => finish(true)}
            >{t`Send`}</Button>
          </div>
        </PopoverContent>
      </Popover>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t`Remove quote: ${excerpt}`}
        onClick={remove}
        className="shrink-0 text-muted-foreground"
      >
        <X />
      </Button>
    </li>
  );
}
