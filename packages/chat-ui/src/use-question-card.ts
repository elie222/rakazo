import type { AskQuestion, AskQuestionAnswer, CardAnswer, MessageBlock } from "@rakazo/contracts";
import { useEffect, useState } from "react";

/** Makes the one-question card draw one step of a card that asks several questions. */
export type AskStep = {
  given?: AskQuestionAnswer;
  last: boolean;
  back?: () => void;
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
  return {
    /** The current question as a card of its own. */
    question: { ...block, text, multiple, actions: options },
    /** Counts the moves, so each one starts the question's card afresh. */
    turn,
    last,
    given,
    back: step > 0 ? () => change({ ...draft, step: step - 1 }) : undefined,
    answer: async (value: CardAnswer["answer"]) => {
      const answers = [...draft.answers];
      // A step answers with its selection, never with the text of a one-question card.
      answers[step] = value as AskQuestionAnswer;
      if (!last) return change({ step: step + 1, answers });
      setDraft({ step, answers });
      saved.write(JSON.stringify({ step, answers }));
      await send({ answers });
      saved.write("");
    },
  };
}
