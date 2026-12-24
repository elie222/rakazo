import type { AskQuestion, AskQuestionAnswer, MessageBlock } from "@rakazo/contracts";
import { resolveAskChoice } from "@rakazo/core";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

/** What the one-question card answers with: an option id, typed text, or several picks. */
export type OneAnswer = string | AskQuestionAnswer;

/** Makes the one-question card draw one step of a card that asks several questions. */
export type AskStep = {
  /** The answer this question already has. */
  given?: AskQuestionAnswer;
  last: boolean;
  position?: ReactNode;
  /** Back, Skip and Next. They answer through the card, with any text typed into it. */
  controls: (
    submit: (answer: OneAnswer) => Promise<void>,
    sending: boolean,
    typed: string,
  ) => ReactNode;
};

type Draft = { step: number; answers: AskQuestionAnswer[] };

function readDraft(saved: string): Draft {
  try {
    return JSON.parse(saved);
  } catch {
    return { step: 0, answers: [] };
  }
}

function questionAnswer(question: AskQuestion, answer: OneAnswer): AskQuestionAnswer {
  if (typeof answer !== "string") return answer;
  const option = resolveAskChoice(answer, question.options);
  return option ? { selectedIds: [option.id] } : { selectedIds: [], otherAnswer: answer };
}

/** Steps through a card that asks several questions and sends their answers together. */
export function useQuestionCard(
  block: Extract<MessageBlock, { kind: "ask" }>,
  questions: AskQuestion[],
  /** Where this device keeps the card's unsent answers. */
  saved: { read: () => string; write: (draft: string) => void },
  send: (answer: { answers: AskQuestionAnswer[] }) => Promise<void>,
) {
  const [draft, setDraft] = useState(() => readDraft(saved.read()));
  const [sent, setSent] = useState<AskQuestionAnswer[]>();
  const answered = block.status === "answered";
  const store = useRef(saved);
  store.current = saved;
  // Answered here, on another device or by typing: nothing is left to restore.
  useEffect(() => {
    if (answered) store.current.write("");
  }, [answered]);

  const { step } = draft;
  const { text, options, multiple } = questions[step]!;
  const given = draft.answers[step];
  const last = step === questions.length - 1;
  const change = (next: Draft) => {
    setDraft(next);
    saved.write(JSON.stringify(next));
  };
  return {
    answers: block.answers ?? (answered ? undefined : sent),
    /** The current question as a card of its own. */
    question: { ...block, text, multiple, actions: options, questions: undefined },
    step,
    last,
    given,
    /** The answer Next keeps. The button of a question with several picks is on the card itself. */
    kept: !multiple && (given?.selectedIds.length || given?.otherAnswer) ? given : undefined,
    back: () => change({ ...draft, step: step - 1 }),
    answer: async (value: OneAnswer) => {
      const answers = [...draft.answers];
      answers[step] = questionAnswer(questions[step]!, value);
      change({ step: last ? step : step + 1, answers });
      if (!last) return;
      await send({ answers });
      saved.write("");
      setSent(answers);
    },
  };
}
