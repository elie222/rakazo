import { Trans, useLingui } from "@lingui/react/macro";
import type { AskStep, OneAnswer } from "@rakazo/chat-ui/question-card";
import { useQuestionCard } from "@rakazo/chat-ui/question-card";
import { majorityDirection } from "@rakazo/chat-ui/text-direction";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { AskQuestion } from "@rakazo/contracts";
import { askDetailIsMarkdown, questionAnswerLabels } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import type { ComponentType } from "react";
import { useEffect, useRef } from "react";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import type { AskCardProps } from "./AskCard";
import { ChatCard } from "./ChatCard";

/** The one-question card, which also draws one step of a card with several. */
export type PromptCardProps = Omit<AskCardProps, "onAnswer"> & {
  onAnswer: (answer: OneAnswer) => Promise<void>;
  step?: AskStep;
};

type QuestionCardProps = AskCardProps & {
  /** Draws one question, and several that were closed or answered by typing. */
  Card: ComponentType<PromptCardProps>;
};

/** Several questions on one card: one at a time, then all their answers together. */
export function QuestionCard({ Card, ...props }: QuestionCardProps) {
  return props.block.questions ? (
    <QuestionSteps {...props} Card={Card} questions={props.block.questions} />
  ) : (
    <Card {...props} />
  );
}

function QuestionSteps({
  Card,
  questions,
  ...props
}: QuestionCardProps & { questions: AskQuestion[] }) {
  const { t } = useLingui();
  const { block, messageId, canAnswer, onAnswer } = props;
  const draftKey = messageId ? `ask:${messageId}` : "";
  const card = useQuestionCard(
    block,
    questions,
    {
      read: () => readComposerDraft(draftKey),
      write: (draft) => writeComposerDraft(draftKey, draft),
    },
    onAnswer,
  );
  const { answers, question, step, last, given, kept } = card;
  const shown = useRef<HTMLFieldSetElement>(null);
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    shown.current?.focus();
  }, [step]);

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
        {block.detail ? (
          <div
            data-testid="ask-detail"
            dir={majorityDirection(block.detail)}
            className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap break-words text-body-lg leading-[1.5] text-foreground"
          >
            {askDetailIsMarkdown(block) ? (
              <ChatMarkdown>{block.detail}</ChatMarkdown>
            ) : (
              block.detail
            )}
          </div>
        ) : null}
      </ChatCard>
    );
  if (block.status === "answered" || !canAnswer) return <Card {...props} />;

  const position = step + 1;
  const total = questions.length;
  return (
    <fieldset
      ref={shown}
      tabIndex={-1}
      aria-label={question.text}
      className="min-w-0 max-w-full outline-none"
    >
      <Card
        {...props}
        key={step}
        block={question}
        onAnswer={card.answer}
        step={{
          given,
          last,
          position: (
            <p className="mb-1 text-body-sm text-muted-foreground tabular-nums">
              {t`${position} of ${total}`}
            </p>
          ),
          controls: (submit, sending, typed) => (
            <div className="mt-3.5 flex items-center gap-2">
              {step > 0 ? (
                <Button variant="ghost" className="-ms-2.5" disabled={sending} onClick={card.back}>
                  <Trans>Back</Trans>
                </Button>
              ) : null}
              <Button
                variant="ghost"
                className="ms-auto"
                disabled={sending}
                onClick={() => void submit({ selectedIds: [] })}
              >
                <Trans>Skip</Trans>
              </Button>
              {kept ? (
                <Button disabled={sending} onClick={() => void submit(typed || kept)}>
                  {last ? <Trans>Send</Trans> : <Trans>Next</Trans>}
                </Button>
              ) : null}
            </div>
          ),
        }}
      />
    </fieldset>
  );
}
