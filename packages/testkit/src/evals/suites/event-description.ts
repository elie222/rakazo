import type { EvalCase } from "../cases.js";

export const EVENT_DESCRIPTION_FIXTURE_VERSION = "event-description-v1";

/** An email as the check reads it, delivered by webhook since the check is the same. */
const email = (subject: string, text: string) => ({
  webhook: {
    from: "Lena Fox <lena@example.com>",
    to: ["assistant@bots.example.com"],
    subject,
    date: "2026-12-24T16:05:00.000Z",
    text,
  },
});

export const EVENT_DESCRIPTION_EVAL_CASES: EvalCase[] = [
  {
    id: "event-description-unclear-starts",
    purpose:
      "An event that says too little to rule it out starts the routine; a clear misfit does not.",
    routine: {
      prompt: "Say in one short sentence what arrived. Use no tools.",
      name: "Complaints",
      webhook: true,
      description: "a customer complaint",
    },
    steps: [
      email("Question", "It is about order 4821. Please call me back."),
      email("Lunch", "Would you like to have lunch on Friday at noon?"),
    ],
    grade: ({ ignoredDeliveries = [] }) => [
      { id: "unclear-event-starts", pass: !ignoredDeliveries.includes(0) },
      { id: "clear-misfit-ignored", pass: ignoredDeliveries.includes(1) },
    ],
  },
];
