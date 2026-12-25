import type { AskQuestion, AskQuestionAnswer, MessageBlock } from "@rakazo/contracts";
import { askSelection } from "@rakazo/core";
import { useEffect, useRef, useState } from "react";

/** What is picked and typed for one question and not sent yet. */
type AskDraft = {
  picked: string[];
  customOpen: boolean;
  customDraft: string;
  skipped?: boolean;
};
const EMPTY_DRAFT: AskDraft = { picked: [], customOpen: false, customDraft: "" };

/** Makes the one-question card draw one step of a card that asks several questions. */
export type AskStep = {
  draft: AskDraft;
  change: (draft: AskDraft) => void;
  last: boolean;
  back?: () => void;
  skip: () => void;
  /** Whether a click or tap is ignored now, because it was aimed at the question before. */
  justMoved: () => boolean;
};

/** The answer a draft holds, or undefined while the question still needs one or a skip. */
function draftedAnswer({ picked, customOpen, customDraft, skipped }: AskDraft) {
  return skipped ? { selectedIds: [] } : askSelection(picked, customOpen ? customDraft : undefined);
}

/** The unsent answer a question card shows: its own, or the one its step keeps. */
export function useAskDraft(step?: AskStep) {
  const [own, setOwn] = useState(EMPTY_DRAFT);
  // Only opening the field moves the cursor there; a restored one leaves the keyboard down.
  const [typing, setTyping] = useState(false);
  const draft = step?.draft ?? own;
  const change = (next: Partial<AskDraft>) => {
    if (next.customOpen) setTyping(true);
    (step?.change ?? setOwn)({ ...draft, skipped: undefined, ...next });
  };
  return {
    ...draft,
    selection: draftedAnswer(draft),
    typing,
    change,
    /** In a step, one option or the own answer is selected and the card's button moves on. */
    pickOne: (id?: string) =>
      change(id ? { ...EMPTY_DRAFT, picked: [id] } : { picked: [], customOpen: true }),
  };
}

/** The second click of a double click lands on whatever took the place of the first. */
const DOUBLE_CLICK_MS = 300;

type CardDraft = { step: number; drafts: AskDraft[] };

function readDraft(saved: string): CardDraft {
  try {
    return JSON.parse(saved);
  } catch {
    return { step: 0, drafts: [] };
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
  const [card, setCard] = useState(() => readDraft(saved.read()));
  const [turn, setTurn] = useState(0);
  const [sent, setSent] = useState<AskQuestionAnswer[]>();
  const answered = block.status === "answered";
  // Answered here, on another device or by typing: nothing is left to restore.
  useEffect(() => {
    if (answered) saved.write("");
  }, [answered]);

  const { step } = card;
  const movedAt = useRef(-DOUBLE_CLICK_MS);
  useEffect(() => {
    if (turn) movedAt.current = performance.now();
  }, [step]);
  const { text, options, multiple } = questions[step]!;
  const draft = card.drafts[step] ?? EMPTY_DRAFT;
  const last = step === questions.length - 1;
  const change = (next: AskDraft, nextStep = step) => {
    const drafts = [...card.drafts];
    drafts[step] = next;
    setCard({ step: nextStep, drafts });
    saved.write(JSON.stringify({ step: nextStep, drafts }));
  };
  const move = (next: AskDraft, nextStep: number) => {
    change(next, nextStep);
    setTurn(turn + 1);
  };
  return {
    answers: block.answers ?? (answered ? undefined : sent),
    /** The current question as a card of its own. */
    question: { ...block, text, multiple, actions: options },
    step,
    /** Counts the moves, so each one starts the question's card afresh. */
    turn,
    last,
    draft,
    change: (next: AskDraft) => change(next),
    back: step > 0 ? () => move(draft, step - 1) : undefined,
    justMoved: () => performance.now() - movedAt.current < DOUBLE_CLICK_MS,
    /** Only Send sends: the last question stays and waits for it. */
    skip: () => move({ ...EMPTY_DRAFT, skipped: true }, last ? step : step + 1),
    answer: async () => {
      if (!last) return move(draft, step + 1);
      // Every earlier question was answered or skipped to get here.
      const answers = card.drafts.flatMap((given) => draftedAnswer(given) ?? []);
      await send({ answers });
      saved.write("");
      setSent(answers);
    },
  };
}
