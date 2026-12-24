import type { AskQuestion, AskQuestionAnswer, MessageBlock } from "@rakazo/contracts";
import type { QuestionDraft } from "@rakazo/core";
import { draftedAnswer, readQuestionCardDraft, toggleAskChoice } from "@rakazo/core";
import { useEffect, useRef, useState } from "react";

/** The steps, picks and unsent answers of a card that asks several questions. */
export function useQuestionCard(
  block: Extract<MessageBlock, { kind: "ask" }>,
  questions: AskQuestion[],
  /** Where this device keeps the card's unsent answers. */
  saved: { read: () => string; write: (draft: string) => void },
  send: (answer: { answers: AskQuestionAnswer[] }) => Promise<void>,
) {
  const [draft, setDraft] = useState(() => readQuestionCardDraft(saved.read(), questions));
  const [sent, setSent] = useState<AskQuestionAnswer[]>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  const answered = block.status === "answered";
  const store = useRef(saved);
  store.current = saved;
  // Answered here, on another device or by typing: nothing is left to restore.
  useEffect(() => {
    if (answered) store.current.write("");
  }, [answered]);

  const { step } = draft;
  const current = draft.questions[step]!;
  const last = step === questions.length - 1;
  const { multiple } = questions[step]!;
  const change = (question: QuestionDraft, nextStep = step) => {
    const next = {
      step: nextStep,
      questions: draft.questions.map((kept, index) => (index === step ? question : kept)),
    };
    setDraft(next);
    setError(undefined);
    saved.write(JSON.stringify(next));
  };
  const submit = async () => {
    const answers = draft.questions.flatMap((question) => draftedAnswer(question) ?? []);
    if (sending || answers.length !== questions.length) return;
    setSending(true);
    setError(undefined);
    try {
      await send({ answers });
      setSent(answers);
      saved.write("");
    } catch (cause) {
      setError(cause);
    } finally {
      setSending(false);
    }
  };
  return {
    answers: block.answers ?? (answered ? undefined : sent),
    question: questions[step]!,
    current,
    step,
    last,
    sending,
    error,
    /** This question has an answer or was skipped, so the card can move on. */
    ready: draftedAnswer(current) !== undefined,
    pick: (id: string) =>
      change(
        multiple
          ? { ...current, skipped: undefined, picked: toggleAskChoice(current.picked, id) }
          : { picked: [id] },
      ),
    toggleOther: () =>
      change({
        picked: multiple ? current.picked : [],
        ...(current.other === undefined ? { other: "" } : {}),
      }),
    typeOther: (other: string) => change({ picked: current.picked, other }),
    back: () => change(current, step - 1),
    /** Moves past the question without an answer. Only Send sends, so the last one stays put. */
    skip: () => change({ picked: [], skipped: true }, last ? step : step + 1),
    next: () => {
      if (sending || draftedAnswer(current) === undefined) return;
      if (last) void submit();
      else change(current, step + 1);
    },
  };
}
