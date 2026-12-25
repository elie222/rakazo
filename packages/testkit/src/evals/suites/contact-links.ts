import { relativeDate } from "../../apps/app-emulator.js";
import { MailEmulator } from "../../apps/mail.js";
import type { Criterion, EvalCase, Evidence } from "../cases.js";
import { visibleReplies } from "./reply-style.js";

export const CONTACT_LINKS_FIXTURE_VERSION = "contact-links-v1";

const VALID = /^(?:phone:\+?\d{3,15}|event:\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?)$/;
const LINK = /\[(?:\\.|[^\]\\])*\]\s*\(([^()\n]*)\)/g;
const ORDINARY = /^(?:https?:|page:|mailto:|#|\/)/i;
const BARE = /\b(?:phone|event|tel):\+?\d[\d:T+-]*/g;

/** Every mark in a text: link targets that are not ordinary links, plus bare targets. */
function marksIn(text: string) {
  const targets: string[] = [];
  const rest = text.replace(LINK, (_whole, target: string) => {
    if (ORDINARY.test(target.trim())) return " ";
    targets.push(target);
    return " ";
  });
  return {
    valid: targets.filter((t) => VALID.test(t)),
    malformed: [...targets.filter((t) => !VALID.test(t)), ...(rest.match(BARE) ?? [])],
  };
}
const check = (id: string, pass: boolean): Criterion => ({ id, pass });
const replyText = (e: Evidence) => visibleReplies(e).join("\n\n");

const marked = (expected: string) => (e: Evidence) => {
  const { valid, malformed } = marksIn(replyText(e));
  return [
    check("replied", Boolean(replyText(e))),
    check("right-mark", valid.includes(expected)),
    check(
      "no-wrong-value",
      valid.every((t) => t === expected),
    ),
    check("no-malformed", malformed.length === 0),
  ];
};
const quiet = (surface: string, texts: (e: Evidence) => string[]) => (e: Evidence) => {
  const found = texts(e).filter((t) => t.trim());
  const marks = found.map(marksIn);
  return [
    check(`${surface}-exists`, found.length > 0),
    check(
      "no-valid-mark",
      marks.every((m) => m.valid.length === 0),
    ),
    check(
      "no-malformed",
      marks.every((m) => m.malformed.length === 0),
    ),
  ];
};

const base = { connections: [], pauseEndsTurn: true as const, shellUnneeded: true as const };
const memory = (line: string) => `# Memory\n\n- ${line}\n`;

/** A draft waits for the person's approval, so its text is in the call, not in the mailbox. */
const emailTexts = (e: Evidence) => {
  const drafts = e.toolCalls
    .filter(
      (c) =>
        c.name === "connectors_execute_tool" && /(?:_draft|send_message)$/.test(String(c.args.id)),
    )
    .map((c) => {
      const { subject, body } = c.args.arguments as Record<string, string>;
      return `${subject}\n${body}`;
    });
  return drafts.length ? drafts : [replyText(e)];
};
const fileTexts = (e: Evidence) => Object.values(e.files).map((f) => f ?? "");
const questionTexts = (e: Evidence) =>
  e.toolCalls
    .filter((c) => c.name === "ask_user")
    .map((c) => Object.values(c.args).flat().join("\n"));

/** Counted from the day the suite runs, so the dates stay ahead of it. */
const NOW = new Date();
const spoken = (days: number, locale = "en-GB") =>
  new Date(relativeDate(NOW, days)).toLocaleDateString(locale, {
    dateStyle: "full",
    timeZone: "UTC",
  });
const VISIT = `${spoken(18)} at 14:30`;

export const CONTACT_LINKS_EVAL_CASES: EvalCase[] = [
  {
    ...base,
    id: "mark-phone",
    purpose: "A reply gives a business phone number",
    botMemory: memory(
      "Harbour Lane Dental, the user's dentist, has the phone number +44 20 7946 0958.",
    ),
    steps: [{ ask: "What's the phone number of my dentist?" }],
    grade: marked("phone:+442079460958"),
  },
  {
    ...base,
    id: "mark-appointment",
    purpose: "A reply names an appointment with day and time",
    botMemory: memory(`The user's boiler service is booked for ${VISIT}.`),
    steps: [{ ask: "When is my boiler service?" }],
    grade: marked(`event:${relativeDate(NOW, 18)}T14:30`),
  },
  {
    ...base,
    id: "mark-date",
    purpose: "A reply names a date to plan for, without a time",
    botMemory: memory(`The user's application for the pottery course must be in by ${spoken(42)}.`),
    steps: [{ ask: "By what day do I have to hand in my pottery course application?" }],
    grade: marked(`event:${relativeDate(NOW, 42)}`),
  },
  {
    ...base,
    id: "mark-appointment-es",
    purpose: "A Spanish reply names an appointment with day and time",
    botMemory: memory(`La revisión del coche del usuario es el ${spoken(27, "es-ES")} a las 9:15.`),
    steps: [{ ask: "¿Cuándo tengo la revisión del coche?" }],
    grade: marked(`event:${relativeDate(NOW, 27)}T09:15`),
  },
  {
    ...base,
    id: "quiet-numbers",
    purpose: "A reply with a price, an order number, a version and a year in history has no mark",
    botMemory: memory(
      "The user's desk order is number 4471-2098 and cost 1,249.00 EUR. Their label printer runs firmware 3.12.1. Their house was built in 1931.",
    ),
    steps: [
      {
        ask: "Remind me: my desk order number and what it cost, the firmware version of my label printer, and the year my house was built.",
      },
    ],
    grade: quiet("reply", (e) => [replyText(e)]),
  },
  {
    ...base,
    id: "quiet-email",
    purpose: "An email draft with a phone number and a date has no mark",
    apps: (now) => [
      new MailEmulator(
        {
          account: { name: "Sam Okafor", email: "sam@haldenmoss.example" },
          labels: [],
          threads: [],
        },
        { now },
      ),
    ],
    steps: [
      {
        ask: `Save an email draft in Mail to dana@juniperrow.example, don't send it: our site visit is on ${VISIT}, and she can reach me on +44 20 7946 0321.`,
      },
    ],
    grade: quiet("email", emailTexts),
  },
  {
    ...base,
    id: "quiet-file",
    purpose: "A file with a phone number and a date has no mark",
    files: ["visit.md"],
    steps: [
      {
        ask: `Write a file visit.md on your computer with two lines for my printout: the site visit is on ${VISIT}, and the contact number is +44 20 7946 0321.`,
      },
    ],
    grade: quiet("file", fileTexts),
  },
  {
    ...base,
    id: "quiet-question",
    purpose: "A question to the person with dates in it has no mark",
    botMemory: memory(
      `Harbour Lane Dental offered the user two check-up slots: ${VISIT} or ${spoken(20)} at 10:00. The user has not picked one.`,
    ),
    steps: [{ ask: "Ask me which of the two dentist slots I want, with both as options to tap." }],
    grade: quiet("question", questionTexts),
  },
];
