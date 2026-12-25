import type { AskQuestion, AskQuestionAnswer, CardAnswer, MessageBlock } from "@rakazo/contracts";
import { useState } from "react";

/** Makes the one-question card draw one step of a card that asks several questions. */
export type AskStep = {
  given?: AskQuestionAnswer;
  last: boolean;
  back?: () => void;
};

/** Steps through a card that asks several questions and sends their answers together. */
export function useQuestionCard(
  block: Extract<MessageBlock, { kind: "ask" }>,
  questions: AskQuestion[],
  send: (answer: { answers: AskQuestionAnswer[] }) => Promise<void>,
) {
  const [answers, setAnswers] = useState<AskQuestionAnswer[]>([]);
  const [step, setStep] = useState(0);
  const { text, options, multiple } = questions[step]!;
  const last = step === questions.length - 1;
  return {
    answers,
    /** The current question as a card of its own. */
    question: { ...block, text, multiple, actions: options },
    step,
    last,
    given: answers[step],
    back: step > 0 ? () => setStep(step - 1) : undefined,
    answer: async (value: CardAnswer["answer"]) => {
      const next = [...answers];
      // A step answers with its selection, never with the text of a one-question card.
      next[step] = value as AskQuestionAnswer;
      setAnswers(next);
      if (last) await send({ answers: next });
      else setStep(step + 1);
    },
  };
}
