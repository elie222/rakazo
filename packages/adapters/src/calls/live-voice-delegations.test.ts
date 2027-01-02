import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LIVE_VOICE_DELEGATION_REPLIES } from "./live-voice.prompt.js";
import { LiveVoiceDelegations } from "./live-voice-delegations.js";

class FakeBot {
  readonly chat: string[] = [];
  readonly answers: { callId: string; text: string; speak: boolean }[] = [];
  hungUp = 0;
  busy = false;

  record = (speaker: "user" | "bot", text: string) => void this.chat.push(`${speaker}: ${text}`);
  send = async (callId: string, words: string) => {
    this.chat.push(`user -> bot (${callId}): ${words}`);
    this.busy = true;
  };
  underWay = () => this.busy;
  answer = (callId: string, text: string, speak: boolean) =>
    void this.answers.push({ callId, text, speak });
  waiting = () => undefined;
  hangUp = () => {
    this.hungUp += 1;
  };
  /** The model is heard out a second after it said its line. */
  hangUpAfterWords = (stillTrue: () => boolean) =>
    void setTimeout(() => stillTrue() && this.hangUp(), 1_000);
}

let bot: FakeBot;
let call: LiveVoiceDelegations;

beforeEach(() => {
  vi.useFakeTimers();
  bot = new FakeBot();
  call = new LiveVoiceDelegations(bot);
});
afterEach(() => vi.useRealTimers());

it("sends the caller's own words once and leaves out the line that reads the result", async () => {
  call.heard("Cześć.");
  call.said("Hej, w czym pomóc?", false);
  call.heard("Jaki dzień był 11 dni temu?");
  await call.take("d1");
  call.said("Już sprawdzam.", false);
  // The bot has written its answer in the chat itself.
  call.said("To był piątek, czwarty grudnia.", true);

  expect(bot.chat).toEqual([
    "user: Cześć.",
    "bot: Hej, w czym pomóc?",
    "user -> bot (d1): Jaki dzień był 11 dni temu?",
    "bot: Już sprawdzam.",
  ]);
});

it("starts nothing when the model delegates again without new words", async () => {
  call.heard("Wyślij maila do Ani.");
  await call.take("d1");
  await call.take("d2");
  bot.busy = false;
  await call.take("d3");
  expect(bot.chat).toEqual(["user -> bot (d1): Wyślij maila do Ani."]);
  expect(bot.answers).toEqual([
    { callId: "d2", text: LIVE_VOICE_DELEGATION_REPLIES.alreadyWorking, speak: false },
    { callId: "d3", text: LIVE_VOICE_DELEGATION_REPLIES.nothingToHandOver, speak: false },
  ]);
});

it("still hands over words the model began to answer before it delegated them", async () => {
  call.heard("Gdzie wczoraj był prezydent?");
  call.said("Hmm, sprawdzę to.", false);
  await call.take("d1");
  await call.take("d2");
  expect(bot.chat.filter((line) => line.startsWith("user -> bot"))).toEqual([
    "user -> bot (d1): Gdzie wczoraj był prezydent?",
  ]);
});

it("writes words once even when the model delegates long after acknowledging them", async () => {
  call.heard("Znajdź mi ekspres do kawy.");
  call.said("Mm-hmm.", false);
  vi.advanceTimersByTime(10_000);
  await call.take("d1");
  expect(bot.chat).toEqual(["user -> bot (d1): Znajdź mi ekspres do kawy.", "bot: Mm-hmm."]);
});

it("records small talk in order at the next turn and at hangup", () => {
  call.heard("Dzień dobry.");
  call.said("Dzień dobry!", false);
  call.heard("Co słychać?");
  expect(bot.chat).toEqual(["user: Dzień dobry.", "bot: Dzień dobry!"]);
  call.said("Wszystko dobrze.", false);
  call.heard("To świetnie.");
  call.end();
  expect(bot.chat.slice(2)).toEqual([
    "user: Co słychać?",
    "bot: Wszystko dobrze.",
    "user: To świetnie.",
  ]);
});

it("hangs up after the goodbye, whether or not the model answers it", async () => {
  call.heard("Goodbye.");
  call.said("Talk soon!", false);
  vi.advanceTimersByTime(6_000);
  expect(bot.hungUp).toBe(0);
  vi.advanceTimersByTime(1_000);
  expect(bot.hungUp).toBe(1);
  expect(bot.chat).toEqual(["user: Goodbye.", "bot: Talk soon!"]);

  call.end();
  call = new LiveVoiceDelegations(bot);
  call.heard("Goodbye.");
  await call.take("d1");
  expect(bot.answers).toEqual([
    { callId: "d1", text: LIVE_VOICE_DELEGATION_REPLIES.sayGoodbye, speak: true },
  ]);
  vi.advanceTimersByTime(7_000);
  expect(bot.hungUp).toBe(2);
});

it("stays on the line when the caller goes on after a goodbye", async () => {
  call.heard("To wszystko.");
  call.said("Do usłyszenia!", false);
  vi.advanceTimersByTime(500);
  call.speaking();
  vi.advanceTimersByTime(10_000);
  expect(bot.hungUp).toBe(0);

  call.heard("A nie, jeszcze jedno, sprawdź pogodę.");
  await call.take("d1");
  expect(bot.chat.at(-1)).toBe("user -> bot (d1): A nie, jeszcze jedno, sprawdź pogodę.");

  call.heard("Na razie.");
  vi.advanceTimersByTime(7_000);
  expect(bot.hungUp).toBe(1);
});

it("hangs up when the model only says that it does, but not while the bot works", async () => {
  call.heard("Wystarczy, możemy już skończyć tę rozmowę.");
  await call.take("d1");
  call.said("Jasne, rozłączam się.", false);
  vi.advanceTimersByTime(10_000);
  expect(bot.hungUp).toBe(0);

  bot.busy = false;
  call.heard("No to skończ, wolę.");
  call.said("Jasne, rozłączam się.", false);
  vi.advanceTimersByTime(7_000);
  expect(bot.hungUp).toBe(1);
});

it("stays on the line when the goodbye was meant for someone else in the room", () => {
  call.heard("Goodbye.");
  call.said("Talk soon!", false);
  vi.advanceTimersByTime(5_500);
  call.heard("No, I meant my neighbour.");
  vi.advanceTimersByTime(20_000);
  expect(bot.hungUp).toBe(0);

  call.heard("Goodbye.");
  call.speaking();
  // The line that answers the goodbye ends only after the caller's next words began.
  call.said("Goodbye!", false);
  vi.advanceTimersByTime(20_000);
  expect(bot.hungUp).toBe(0);
});

it("does not wait for a caller who asked to hang up", () => {
  call.heard("Thanks, you can hang up.");
  call.said("Bye!", false);
  vi.advanceTimersByTime(1_000);
  expect(bot.hungUp).toBe(1);
});

it("knows whether the caller has heard the model since each request", async () => {
  call.heard("Which day was it 11 days ago?");
  await call.take("d1");
  expect(call.heardSince("d1")).toBe(false);
  call.saying();
  expect(call.heardSince("d1")).toBe(true);
  call.said("Friday.", false);
  call.heard("And 12 days ago?");
  await call.take("d2");
  expect([call.heardSince("d1"), call.heardSince("d2")]).toEqual([true, false]);

  // The model can answer before it hands over.
  call.heard("And 13?");
  call.said("Wednesday.", false);
  await call.take("d3");
  expect(call.heardSince("d3")).toBe(true);
});

it("does not count a line the caller interrupted or may have lost with the connection", async () => {
  call.heard("Which day was it 11 days ago?");
  await call.take("d1");
  call.saying();
  call.interrupted();
  call.saying();
  expect(call.heardSince("d1")).toBe(false);
  call.said("It was", false);
  expect(call.heardSince("d1")).toBe(false);

  call.said("Friday.", false);
  call.saying();
  call.disconnected();
  expect(call.heardSince("d1")).toBe(false);
  call.said("Anything else?", false);
  expect(call.heardSince("d1")).toBe(false);
  call.said("Friday.", false);
  expect(call.heardSince("d1")).toBe(true);
});

it("forgets a request once its result is handed over, and the oldest of too many", async () => {
  const ask = async (callId: string) => {
    call.heard("Which day was it 11 days ago?");
    await call.take(callId);
  };
  await ask("d0");
  await ask("d1");
  await ask("d2");
  call.said("Friday.", false);
  call.settled("d1");
  const known = () => ["d0", "d1", "d2"].map((callId) => call.heardSince(callId));
  expect(known()).toEqual([true, false, true]);
  for (let i = 3; i < 102; i++) await ask(`d${i}`);
  expect(known()).toEqual([false, false, true]);
});

it("keeps the last words when the call ends", async () => {
  call.heard("Sprawdź pogodę.");
  await call.take("d1");
  call.heard("Albo nie, rozłączam się.");
  call.end();
  expect(bot.chat.at(-1)).toBe("user: Albo nie, rozłączam się.");
});

it("ends an oversized turn without handing over a fragment or recording it twice", async () => {
  const line = "字".repeat(12_000);
  call.heard(line);
  call.heard(line);
  expect(bot.hungUp).toBe(1);
  await call.take("late");
  call.end();
  expect(bot.chat).toEqual([`user: ${line}`, `user: ${line}`]);
});

it("bounds tiny reply fragments held behind a pending request", () => {
  call.heard("Check the forecast.");
  for (let i = 0; i < 256; i++) call.said("a", false);
  expect(bot.hungUp).toBe(1);
  call.end();
  expect(bot.chat).toHaveLength(257);
  expect(bot.chat[0]).toBe("user: Check the forecast.");
});
