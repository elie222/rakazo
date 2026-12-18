import { useLingui } from "@lingui/react/macro";
import { useAnswerMentions } from "@rakazo/chat-ui/hooks";
import { resolveMentionPickerKey } from "@rakazo/core";
import { Button, Input } from "@rakazo/ui-web";
import { ArrowUp } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { MentionPicker } from "../../pages/shell/composer/composer-parts";

export function CustomAnswer({
  letter,
  submitting,
  onAnswer,
  onClose,
}: {
  letter: string;
  submitting: boolean;
  onAnswer: (answer: string) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { text, change, select, options, pick, completion } = useAnswerMentions();
  const input = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const [highlight, setHighlight] = useState<string>();
  const activeIndex = Math.max(
    0,
    options.findIndex((bot) => bot.id === highlight),
  );
  const open = options.length > 0 && !submitting;
  useLayoutEffect(() => {
    if (completion) input.current?.setSelectionRange(completion.start, completion.end);
  }, [completion]);
  return (
    <form
      className="relative -mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg bg-accent/50 px-2 py-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        onAnswer(text);
      }}
    >
      {open ? (
        <div className="absolute inset-x-0 bottom-full z-10 [&>div]:max-h-36">
          <MentionPicker
            listboxId={listboxId}
            options={options}
            activeIndex={activeIndex}
            onPick={pick}
            onHighlight={(bot) => setHighlight(bot.id)}
          />
        </div>
      ) : null}
      <span
        aria-hidden
        className="grid size-7 shrink-0 place-items-center rounded-md border border-border bg-muted text-body-sm text-muted-foreground"
      >
        {letter}
      </span>
      <Input
        ref={input}
        autoFocus
        size="sm"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open ? `${listboxId}-option-${activeIndex}` : undefined}
        aria-label={t`Something else`}
        placeholder={t`Something else`}
        value={text}
        disabled={submitting}
        onChange={({ currentTarget: field }) => {
          setHighlight(undefined);
          change(
            field.value,
            field.selectionStart ?? field.value.length,
            field.selectionEnd ?? field.value.length,
          );
        }}
        onSelect={({ currentTarget: field }) =>
          select({ start: field.selectionStart ?? 0, end: field.selectionEnd ?? 0 })
        }
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          const action = resolveMentionPickerKey({
            key: event.key,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            optionCount: options.length,
            highlightedIndex: activeIndex,
          });
          if (action.type === "move" || action.type === "complete") {
            event.preventDefault();
            const bot = options[action.index]!;
            if (action.type === "complete") pick(bot);
            else setHighlight(bot.id);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (open) select(null);
            else onClose();
          }
        }}
        onBlur={() => {
          select(null);
          if (!text.trim() && !submitting) onClose();
        }}
        className="flex-1 border-transparent bg-transparent px-0 text-body-lg shadow-none focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent md:text-body-lg"
      />
      <Button
        type="submit"
        size="icon-xs"
        aria-label={t`Send`}
        disabled={submitting || !text.trim()}
      >
        <ArrowUp className="size-3.5" />
      </Button>
    </form>
  );
}
