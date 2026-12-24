import { expect, it } from "vitest";
import { chatAppAskText } from "./chat-app-asks.js";
import { draftedAnswer, readQuestionCardDraft } from "./question-card.js";

const questions = [
  {
    text: "Which city?",
    options: [
      { id: "choice-1", label: "Berlin" },
      { id: "choice-2", label: "Seoul" },
    ],
  },
  {
    text: "Which days?",
    multiple: true as const,
    options: [
      { id: "choice-3", label: "Monday" },
      { id: "choice-4", label: "Tuesday" },
    ],
  },
];

it("restores a half-answered card, and an earlier question left open comes first", () => {
  const answered = {
    step: 1,
    questions: [{ picked: ["choice-2"] }, { picked: ["choice-3"], other: "Friday" }],
  };
  expect(readQuestionCardDraft(JSON.stringify(answered), questions)).toEqual(answered);
  expect(answered.questions.map(draftedAnswer)).toEqual([
    { selectedIds: ["choice-2"] },
    { selectedIds: ["choice-3"], otherAnswer: "Friday" },
  ]);
  // The saved pick belongs to another question, so the first one is open again.
  const foreign = { ...answered, questions: [{ picked: ["choice-3"] }, answered.questions[1]] };
  expect(readQuestionCardDraft(JSON.stringify(foreign), questions)).toEqual({
    step: 0,
    questions: [{ picked: [] }, answered.questions[1]],
  });
});

it.each(["", "null", "{", '{"step":7,"questions":"x"}'])("starts empty from %j", (saved) => {
  expect(readQuestionCardDraft(saved, questions)).toEqual({
    step: 0,
    questions: [{ picked: [] }, { picked: [] }],
  });
});

it("lists each question's options under it in a chat app", () => {
  expect(
    chatAppAskText({
      kind: "ask",
      text: "1. Which city?\n2. Which days?",
      detail: "For the offsite.",
      status: "pending",
      questions,
    }),
  ).toBe(
    [
      "1. Which city?",
      "A. Berlin",
      "B. Seoul",
      "2. Which days?",
      "A. Monday",
      "B. Tuesday",
      "For the offsite.",
      "(Answer in the app.)",
    ].join("\n"),
  );
});
