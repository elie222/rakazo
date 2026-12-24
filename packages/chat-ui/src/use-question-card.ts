import type { AskQuestion, AskQuestionAnswer, CardAnswer, MessageBlock } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";

/** Makes the one-question card draw one step of a card that asks several questions. */
export type AskStep = {
  given?: AskQuestionAnswer;
  /** Set once this question was skipped, so the card's button works without an answer. */
  skipped?: AskQuestionAnswer;
  last: boolean;
  position?: ReactNode;
  controls: (sending: boolean) => ReactNode;
};

type Draft = { step: number; answers: AskQuestionAnswer[] };

function readDraft(saved: string): Draft {
  try {
    return JSON.parse(saved);
  } catch {
    return { step: 0, answers: [] };
  }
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
  const [turn, setTurn] = useState(0);
  const [sent, setSent] = useState<AskQuestionAnswer[]>();
  const answered = block.status === "answered";
  // Answered here, on another device or by typing: nothing is left to restore.
  useEffect(() => {
    if (answered) saved.write("");
  }, [answered]);

  const { step } = draft;
  const { text, options, multiple } = questions[step]!;
  const given = draft.answers[step];
  const last = step === questions.length - 1;
  const change = (next: Draft) => {
    setDraft(next);
    setTurn(turn + 1);
    saved.write(JSON.stringify(next));
  };
  const withAnswer = (answer: AskQuestionAnswer) => {
    const answers = [...draft.answers];
    answers[step] = answer;
    return answers;
  };
  return {
    answers: block.answers ?? (answered ? undefined : sent),
    /** The current question as a card of its own. */
    question: { ...block, text, multiple, actions: options, questions: undefined },
    step,
    /** Counts the moves, so each one starts the question's card afresh. */
    turn,
    last,
    given,
    skipped: given?.selectedIds.length || given?.otherAnswer ? undefined : given,
    back: () => change({ ...draft, step: step - 1 }),
    /** Only Send sends: the last question stays and waits for it, also after a double click. */
    skip: () => change({ step: last ? step : step + 1, answers: withAnswer({ selectedIds: [] }) }),
    answer: async (value: CardAnswer["answer"]) => {
      // A step answers with its selection, never with the text of a one-question card.
      const answers = withAnswer(value as AskQuestionAnswer);
      if (!last) return change({ step: step + 1, answers });
      setDraft({ step, answers });
      saved.write(JSON.stringify({ step, answers }));
      await send({ answers });
      saved.write("");
      setSent(answers);
    },
  };
}
