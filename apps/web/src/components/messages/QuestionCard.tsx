import { Trans, useLingui } from "@lingui/react/macro";
import { useQuestionCard } from "@rakazo/chat-ui/question-card";
import { majorityDirection } from "@rakazo/chat-ui/text-direction";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { AskQuestion, CardAnswer, ThreadMessage } from "@rakazo/contracts";
import { askDetailIsMarkdown, askOptionLetter, questionAnswerLabels } from "@rakazo/core";
import { Button, Input, toast } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import { errorText } from "../../lib/query/user-error";
import { isComposingKey } from "../../pages/shell/shell-shortcuts";
import { AskCheckbox } from "./AskCheckbox";
import { ChatCard } from "./ChatCard";
import { OptionRow } from "./OptionRow";

type AskBlock = Extract<ThreadMessage["blocks"][number], { kind: "ask" }>;
type QuestionCardProps = {
  block: AskBlock;
  messageId?: string;
  canAnswer: boolean;
  onAnswer: (answer: CardAnswer["answer"]) => Promise<void>;
  /** The plain card, for one question and for several that were closed or answered by typing. */
  children: ReactNode;
};

/** Several questions on one card: one at a time, then all their answers together. */
export function QuestionCard(props: QuestionCardProps) {
  return props.block.questions ? (
    <QuestionSteps {...props} questions={props.block.questions} />
  ) : (
    props.children
  );
}

function QuestionSteps({
  block,
  questions,
  messageId,
  canAnswer,
  onAnswer,
  children,
}: QuestionCardProps & { questions: AskQuestion[] }) {
  const { t } = useLingui();
  const draftKey = messageId ? `ask:${messageId}` : "";
  const card = useQuestionCard(
    block,
    questions,
    {
      read: () => readComposerDraft(draftKey),
      write: (draft) => writeComposerDraft(draftKey, draft),
    },
    async (answer) => {
      try {
        await onAnswer(answer);
      } catch (error) {
        toast.error(errorText(error, t`Could not submit this answer`));
        throw error;
      }
    },
  );
  // Only opening the field moves the cursor there; a restored card leaves the composer focused.
  const [typing, setTyping] = useState(false);
  const { question, current, step, last, sending, answers } = card;
  const heading = useRef<HTMLDivElement>(null);
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    heading.current?.focus();
  }, [step]);

  if (!answers && (block.status === "answered" || !canAnswer)) return children;
  const detail = block.detail ? (
    <div
      data-testid="ask-detail"
      dir={majorityDirection(block.detail)}
      className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap break-words text-body-lg leading-[1.5] text-foreground"
    >
      {askDetailIsMarkdown(block) ? <ChatMarkdown>{block.detail}</ChatMarkdown> : block.detail}
    </div>
  ) : null;
  if (answers)
    return (
      <ChatCard data-testid="question-card">
        <dl className="space-y-3">
          {questions.map((asked, index) => {
            const labels = questionAnswerLabels(asked, answers[index]!).join(", ");
            return (
              <div key={index}>
                <dt className="text-body text-muted-foreground">
                  <ChatMarkdown>{asked.text}</ChatMarkdown>
                </dt>
                <dd
                  dir={majorityDirection(labels)}
                  className={
                    labels
                      ? "mt-0.5 whitespace-pre-wrap break-words text-body-lg text-foreground"
                      : "mt-0.5 text-body-lg text-muted-foreground"
                  }
                >
                  {labels || <Trans>Skipped</Trans>}
                </dd>
              </div>
            );
          })}
        </dl>
        {detail}
      </ChatCard>
    );

  const position = step + 1;
  const total = questions.length;
  const Option = question.multiple ? AskCheckbox : undefined;
  const openOther = () => {
    setTyping(true);
    card.toggleOther();
  };
  return (
    <ChatCard data-testid="question-card">
      <div ref={heading} tabIndex={-1} className="outline-none">
        <p className="text-body-sm text-muted-foreground tabular-nums">{t`${position} of ${total}`}</p>
        <div className="mt-1 text-body-lg leading-[1.5] text-foreground">
          <ChatMarkdown>{question.text}</ChatMarkdown>
        </div>
      </div>
      {detail}
      <div key={step} className="mt-2.5 space-y-0.5">
        {question.options.map((option, index) =>
          Option ? (
            <Option
              key={option.id}
              label={option.label}
              checked={current.picked.includes(option.id)}
              disabled={sending}
              onChange={() => card.pick(option.id)}
            />
          ) : (
            <OptionRow
              key={option.id}
              letter={askOptionLetter(index)}
              selected={current.picked.includes(option.id)}
              disabled={sending}
              onClick={() => card.pick(option.id)}
            >
              {option.label}
            </OptionRow>
          ),
        )}
        {Option ? (
          <Option
            label={t`Something else`}
            checked={current.other !== undefined}
            disabled={sending}
            onChange={openOther}
          />
        ) : (
          <OptionRow
            letter={askOptionLetter(question.options.length)}
            selected={current.other !== undefined}
            disabled={sending}
            onClick={openOther}
          >
            <Trans>Something else</Trans>
          </OptionRow>
        )}
        {current.other !== undefined ? (
          <Input
            autoFocus={typing}
            aria-label={t`Your answer`}
            placeholder={t`Your answer`}
            disabled={sending}
            value={current.other}
            onChange={(event) => card.typeOther(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isComposingKey(event.nativeEvent)) return;
              event.preventDefault();
              card.next();
            }}
          />
        ) : null}
      </div>
      <div className="mt-3.5 flex items-center gap-2">
        {step > 0 ? (
          <Button variant="ghost" className="-ms-2.5" disabled={sending} onClick={card.back}>
            <Trans>Back</Trans>
          </Button>
        ) : null}
        <Button
          variant="ghost"
          className="ms-auto"
          disabled={sending || current.skipped}
          onClick={card.skip}
        >
          {current.skipped ? <Trans>Skipped</Trans> : <Trans>Skip</Trans>}
        </Button>
        <Button disabled={sending || !card.ready} onClick={card.next}>
          {sending ? <Trans>Sending…</Trans> : last ? <Trans>Send</Trans> : <Trans>Next</Trans>}
        </Button>
      </div>
    </ChatCard>
  );
}
