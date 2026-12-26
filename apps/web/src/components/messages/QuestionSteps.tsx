import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { AskStep } from "@rakazo/chat-ui/question-card";
import { useQuestionCard } from "@rakazo/chat-ui/question-card";
import type { AskQuestion } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { Fragment, useEffect, useRef } from "react";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import { AnsweredQuestions } from "./AnsweredQuestions";
import type { AskCardProps } from "./AskCard";

/** `position` reads "1 of 3" in the person's language. */
export type ShownStep = AskStep & { position: string };

/** Several questions on one card: one at a time, then all their answers together. */
export function QuestionSteps({
  block,
  questions,
  draftKey = "",
  canAnswer,
  onAnswer,
  children,
}: Pick<AskCardProps, "block" | "draftKey" | "canAnswer" | "onAnswer"> & {
  questions: AskQuestion[];
  /** The one-question card, drawing what is given here in place of the whole block. */
  children: (shown?: Pick<AskCardProps, "block" | "onAnswer"> & { step: ShownStep }) => ReactNode;
}) {
  const { t } = useLingui();
  const card = useQuestionCard(
    block,
    questions,
    {
      read: () => readComposerDraft(draftKey),
      write: (draft) => writeComposerDraft(draftKey, draft),
    },
    onAnswer,
  );
  const { answers, question, step, turn } = card;
  const shown = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (!turn) return;
    shown.current?.focus({ preventScroll: true });
    // The whole card if it fits, and always the start of the question.
    shown.current?.scrollIntoView?.({ block: "nearest" });
    shown.current?.querySelector("p")?.scrollIntoView?.({ block: "nearest" });
  }, [turn]);
  if (answers) return <AnsweredQuestions block={block} questions={questions} answers={answers} />;
  // Closed or answered by typing, it is the plain card with every question in its text.
  if (block.status === "answered" || !canAnswer) return children();
  const position = t`${ph({ picked: step + 1 })} of ${ph({ total: questions.length })}`;
  return (
    <fieldset
      ref={shown}
      tabIndex={-1}
      aria-label={question.text}
      onClickCapture={(event) => {
        if (!card.justMoved()) return;
        // Also keeps the browser from flipping a checkbox that stays as it was.
        event.preventDefault();
        event.stopPropagation();
      }}
      className="min-w-0 max-w-full outline-none"
    >
      <Fragment key={turn}>
        {children({ block: question, onAnswer: card.answer, step: { ...card, position } })}
      </Fragment>
    </fieldset>
  );
}
