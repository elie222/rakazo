import { expect, it } from "vitest";
import { chatAppAskText } from "./chat-app-asks.js";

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
