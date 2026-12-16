import { expect, it } from "vitest";
import { LIVE_VOICE_DELEGATION_REPLIES } from "./live-voice.prompt.js";
import { liveVoiceNewsText, repeatsLiveModel } from "./live-voice-news.js";

const { restInChat } = LIVE_VOICE_DELEGATION_REPLIES;

it("speaks an answer as plain sentences, cut at one when it is long", () => {
  const answer = (text: string) =>
    liveVoiceNewsText({ kind: "answer", text, late: false, request: "" });
  expect(answer("To był **piątek**, 4 grudnia.")).toBe("To był piątek, 4 grudnia.");
  const sentence = `${"Kraków ".repeat(40).trim()}.`;
  expect(answer(Array(6).fill(sentence).join(" "))).toBe(
    `${Array(3).fill(sentence).join(" ")} ${restInChat}`,
  );
});

it("speaks only the opening of a late result and points to the rest", () => {
  const late = (text: string) =>
    liveVoiceNewsText({ kind: "answer", text, late: true, request: "" });
  expect(late("Loty do Rzymu są od 300 zł.")).toBe("Loty do Rzymu są od 300 zł.");
  expect(late("Loty do Rzymu są od 300 zł.\n\n- piątek 6:10\n- sobota 9:40")).toBe(
    `Loty do Rzymu są od 300 zł. ${restInChat}`,
  );
});

it("announces started work once, but never drops an answer said along with it", () => {
  const started = (text: string) => ({ kind: "started" as const, text });
  expect(repeatsLiveModel(started("Szukam lotów."), false)).toBe(false);
  expect(repeatsLiveModel(started("Szukam lotów."), true)).toBe(true);
  expect(repeatsLiveModel(started("Jutro będzie padać. Szukam lotów."), true)).toBe(false);
});
