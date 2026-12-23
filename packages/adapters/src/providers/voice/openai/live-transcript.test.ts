import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveTranscript } from "./live-transcript.js";

let lines: string[];
let transcript: LiveTranscript;

beforeEach(() => {
  vi.useFakeTimers();
  lines = [];
  transcript = new LiveTranscript((speaker, text, relayed) =>
    lines.push(`${speaker}${relayed ? " (relayed)" : ""}: ${text}`),
  );
});
afterEach(() => vi.useRealTimers());

function say(speaker: "agent" | "party", ...deltas: string[]) {
  for (const delta of deltas) {
    transcript.add(speaker, delta, Date.now());
    vi.advanceTimersByTime(200);
  }
}

it("joins fragments into one line per turn, across a pause to think", () => {
  say("party", "Jaki jest", " dzisiaj");
  vi.advanceTimersByTime(2_000);
  say("party", " dzień?");
  expect(lines).toEqual([]);
  say("agent", "Dziś jest", " wtorek.");
  vi.advanceTimersByTime(5_000);
  expect(lines).toEqual(["party: Jaki jest dzisiaj dzień?", "agent: Dziś jest wtorek."]);
});

it("keeps words that are transcribed after the model began to answer", () => {
  say("party", "Opowiedz mi o");
  say("agent", "Jasne.");
  say("party", " Krakowie");
  vi.advanceTimersByTime(400);
  // Late words are no interruption, so the model's own pause does not end its line.
  say("agent", " Kraków to stare miasto.");
  vi.advanceTimersByTime(5_000);
  expect(lines).toEqual(["party: Opowiedz mi o Krakowie", "agent: Jasne. Kraków to stare miasto."]);
});

it("keeps a line whole while the model is audible without new words", () => {
  say("agent", "To był piątek, 4 grudnia ", "2026");
  for (let i = 0; i < 20; i++) {
    transcript.agentAudible();
    vi.advanceTimersByTime(100);
  }
  say("agent", " roku.");
  vi.advanceTimersByTime(1_200);
  expect(lines).toEqual(["agent: To był piątek, 4 grudnia 2026 roku."]);
});

it("keeps the order in which lines were said when the caller talks over the model", () => {
  say("agent", "Kraków to", " stare", " miasto");
  say("party", "Stop, wystarczy.");
  transcript.finish("party");
  expect(lines).toEqual(["agent: Kraków to stare miasto", "party: Stop, wystarczy."]);
});

it.each([
  ["before", 11_600],
  ["after", 10_600],
])("puts an interruption before the model's answer when it is transcribed %s it", (_, answerAt) => {
  transcript.add("agent", " żyli", 8_800);
  transcript.add("agent", " spokojnie,", 9_200);
  const rest = [
    { speaker: "party", text: " Stop.", at: 11_000 },
    { speaker: "agent", text: " Dobrze.", at: answerAt },
  ] as const;
  for (const { speaker, text, at } of rest.toSorted((a, b) => a.at - b.at)) {
    transcript.add(speaker, text, at);
  }
  transcript.finishAll();
  expect(lines).toEqual(["agent: żyli spokojnie,", "party: Stop.", "agent: Dobrze."]);
});

it("keeps a sentence whole across a pause before its next clause", () => {
  transcript.add("agent", " z Wawelem,", 22_800);
  transcript.add("agent", " i rynkiem.", 23_800);
  transcript.finishAll();
  expect(lines).toEqual(["agent: z Wawelem, i rynkiem."]);
});

it("leaves out the model's delivery cues", () => {
  say("agent", "Już sprawdzam,", " [chu", "ckle]", " spokojnie.");
  transcript.finishAll();
  expect(lines).toEqual(["agent: Już sprawdzam, spokojnie."]);
});

it("marks only what follows a handed-over result as relayed, until the caller speaks", () => {
  say("agent", "Już sprawdzam.");
  // The result's first words arrive just before the news that the model has read it.
  const resultAt = Date.now();
  say("agent", " To był");
  transcript.relayFrom(resultAt);
  say("agent", " piątek.");
  vi.advanceTimersByTime(1_500);
  say("agent", "Czwarty grudnia.");
  vi.advanceTimersByTime(1_500);
  say("party", "Dzięki.");
  say("agent", "Proszę.");
  transcript.finishAll();
  expect(lines).toEqual([
    "agent: Już sprawdzam.",
    "agent (relayed): To był piątek.",
    "agent (relayed): Czwarty grudnia.",
    "party: Dzięki.",
    "agent: Proszę.",
  ]);
});

it("keeps the first word of a result whole when it is dated just before the result", () => {
  transcript.add("agent", " Już sprawdzam.", 32_200);
  transcript.add("agent", " W sam", 34_000);
  transcript.relayFrom(34_200);
  transcript.add("agent", "ym Krakowie.", 34_200);
  transcript.finishAll();
  expect(lines).toEqual(["agent: Już sprawdzam.", "agent (relayed): W samym Krakowie."]);
});

it("lets the model finish its sentence before a result that arrives in the middle of it", () => {
  transcript.add("agent", " Patrzę,", 18_400);
  transcript.add("agent", " który to", 19_000);
  transcript.relayFrom(19_200);
  transcript.add("agent", " był dzień...", 19_400);
  transcript.add("agent", " To był", 19_800);
  transcript.add("agent", " piątek.", 20_000);
  transcript.finishAll();
  expect(lines).toEqual([
    "agent: Patrzę, który to był dzień...",
    "agent (relayed): To był piątek.",
  ]);
});

it("drops background noise transcribed as punctuation", () => {
  say("party", " . ", "…");
  transcript.finishAll();
  expect(lines).toEqual([]);
});
