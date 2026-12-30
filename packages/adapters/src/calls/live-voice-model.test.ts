import type { RealtimeVoiceEvent, RealtimeVoiceSession } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LIVE_VOICE_HANDED_OVER, LIVE_VOICE_TOOL_REPLIES } from "./live-voice.prompt.js";
import { LiveVoiceModel } from "./live-voice-model.js";

interface Opened {
  context?: string;
  history?: string;
  account?: string;
  emit: (event: RealtimeVoiceEvent) => void;
  got: unknown[];
}

let opened: Opened[];
let events: RealtimeVoiceEvent[];
let model: LiveVoiceModel;
/** What the next session waits for before it opens. */
let gate: Promise<void>;
beforeEach(() => {
  vi.useFakeTimers();
  opened = [];
  events = [];
  gate = Promise.resolve();
  model = new LiveVoiceModel({
    request: {
      instructions: "",
      tools: [],
      initialHistory: "earlier chat",
      delegation: { instructions: "Hand over.", context: "start" },
    },
    open: async (request, account) => {
      const got: unknown[] = [];
      opened.push({
        context: request.delegation?.context,
        history: request.initialHistory,
        account,
        emit: request.onEvent,
        got,
      });
      await gate;
      const session: RealtimeVoiceSession = {
        delegates: true,
        appendAudio: (payload) => got.push(payload) > 0,
        instruct: (text) => void got.push(text),
        toolResult: (callId, output) => void got.push([callId, output]),
        close: async () => void got.push("closed"),
      };
      return { provider: "fake", session, account: "subscription" };
    },
    renewedContext: (said) => `goes on: ${said}`,
    onEvent: (event) => events.push(event),
  });
});
afterEach(() => vi.useRealTimers());

it("still holds the earlier chat back in a new session while the caller has said nothing", async () => {
  await model.open();
  vi.advanceTimersByTime(60_000);
  opened[0]!.emit({ type: "closed", error: "lost", renewable: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(opened[1]).toMatchObject({ context: "goes on: ", history: "earlier chat" });
});

it("goes on in a new session that knows the conversation, on the same account", async () => {
  await model.open();
  opened[0]!.emit({ type: "transcript", speaker: "party", text: "Any news?" });
  opened[0]!.emit({ type: "delegation", callId: "d1" });
  opened[0]!.emit({ type: "transcript", speaker: "agent", text: "Checking." });
  events = [];
  vi.advanceTimersByTime(60_000);
  const next = deferred();
  gate = next.promise;
  opened[0]!.emit({ type: "closed", error: "lost", renewable: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(opened[0]!.got).toEqual(["closed"]);
  model.appendAudio("words said meanwhile");
  model.answer("d1", "Two letters.", true);
  next.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(opened[1]).toMatchObject({
    // It may have to answer at once, so the earlier chat no longer waits for the caller.
    context: `goes on: User: Any news?\n${LIVE_VOICE_HANDED_OVER}\nYou: Checking.\n\nearlier chat`,
    history: undefined,
    account: "subscription",
    got: ["words said meanwhile", LIVE_VOICE_TOOL_REPLIES.laterNews("Two letters.")],
  });
  expect(events).toEqual([]);
});

it("gives a new session what the broken one had not said yet", async () => {
  await model.open();
  const [broken] = opened;
  broken!.emit({ type: "delegation", callId: "d1" });
  model.answer("d1", "Told.", true);
  broken!.emit({ type: "transcript", speaker: "agent", text: "Told.", relayed: true });
  model.answer("d1", "Untold.", true);
  broken!.emit({ type: "transcript", speaker: "agent", text: "One moment." });
  vi.advanceTimersByTime(60_000);
  broken!.emit({ type: "closed", error: "lost", renewable: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(opened[1]!.got).toEqual([LIVE_VOICE_TOOL_REPLIES.laterNews("Untold.")]);
});

it("gives a new session an optional answer only while the model may still say it", async () => {
  const renewedWith = async (before: (emit: Opened["emit"]) => void) => {
    opened = [];
    await model.open();
    const { emit } = opened[0]!;
    emit({ type: "transcript", speaker: "party", text: "Any news?" });
    emit({ type: "delegation", callId: "d1" });
    vi.advanceTimersByTime(60_000);
    model.answer("d1", "Known.", true, true);
    before(emit);
    emit({ type: "closed", error: "lost", renewable: true });
    await vi.advanceTimersByTimeAsync(0);
    return opened[1]!.got;
  };
  const known = [LIVE_VOICE_TOOL_REPLIES.laterNews("Known.")];
  expect(await renewedWith(() => vi.advanceTimersByTime(9_999))).toEqual(known);
  opened[1]!.emit({ type: "transcript", speaker: "agent", text: "Known." });

  expect(await renewedWith(() => vi.advanceTimersByTime(10_000))).toEqual([]);

  // It has begun, so it is owed to its end however long that takes.
  const speaking = await renewedWith((emit) => {
    emit({ type: "audio", payload: "AAAA" });
    vi.advanceTimersByTime(30_000);
  });
  expect(speaking).toEqual(known);
  opened[1]!.emit({ type: "transcript", speaker: "agent", text: "Known." });

  // What it said was something else, and then it stayed silent.
  const other = await renewedWith((emit) => {
    emit({ type: "audio", payload: "AAAA" });
    emit({ type: "transcript", speaker: "agent", text: "One moment." });
    vi.advanceTimersByTime(10_000);
  });
  expect(other).toEqual([]);
});

it("lets a model stay silent on an optional answer that reached it in a new session", async () => {
  await model.open();
  const lose = async () => {
    opened.at(-1)!.emit({ type: "closed", error: "lost", renewable: true });
    await vi.advanceTimersByTimeAsync(0);
    return opened.at(-1)!.got;
  };
  const known = [LIVE_VOICE_TOOL_REPLIES.laterNews("Known.")];
  opened[0]!.emit({ type: "delegation", callId: "d1" });
  vi.advanceTimersByTime(60_000);
  model.answer("d1", "Known.", true, true);
  expect(await lose()).toEqual(known);
  vi.advanceTimersByTime(10_000);
  expect(await lose()).toEqual([]);

  // This session cannot take it as the answer to a delegation of an earlier one.
  model.answer("d1", "Known.", true, true);
  expect(opened[2]!.got).toEqual(known);
  vi.advanceTimersByTime(10_000);
  expect(await lose()).toEqual([]);
});

it("takes a line for the answer the model had to give, not for one it passed over", async () => {
  await model.open();
  const { emit } = opened[0]!;
  const audio = () => emit({ type: "audio", payload: "AAAA" });
  const say = (text: string) => emit({ type: "transcript", speaker: "agent", text, relayed: true });
  emit({ type: "delegation", callId: "d1" });
  vi.advanceTimersByTime(60_000);
  model.answer("d1", "Known.", true, true);
  vi.advanceTimersByTime(3_000);
  model.answer("d1", "New.", true);
  audio();
  say("New.");
  vi.advanceTimersByTime(10_000);
  expect(model.owesWords).toBe(false);

  // It had begun on the optional one before it was given the other.
  model.answer("d1", "Known.", true, true);
  audio();
  model.answer("d1", "New.", true);
  audio();
  say("Known, mostly.");
  vi.advanceTimersByTime(10_000);
  emit({ type: "closed", error: "lost", renewable: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(opened[1]!.got).toEqual([LIVE_VOICE_TOOL_REPLIES.laterNews("New.")]);
});

it("restores the second queued answer when the connection drops after the first", async () => {
  await model.open();
  vi.advanceTimersByTime(60_000);
  opened[0]!.emit({ type: "closed", error: "lost", renewable: true });
  model.answer("d1", "First.", true);
  model.answer("d2", "Second.", true);
  await vi.advanceTimersByTimeAsync(0);
  opened[1]!.emit({ type: "transcript", speaker: "agent", text: "First." });
  vi.advanceTimersByTime(60_000);
  opened[1]!.emit({ type: "closed", error: "lost", renewable: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(opened[2]!.got).toEqual([LIVE_VOICE_TOOL_REPLIES.laterNews("Second.")]);
});

it("keeps to itself what a new session remarks, unless the caller waits for a reply", async () => {
  const said = (speaker: "agent" | "party", text: string): RealtimeVoiceEvent => ({
    type: "transcript",
    speaker,
    text,
  });
  const renew = async (session: Opened) => {
    vi.advanceTimersByTime(60_000);
    session.emit({ type: "closed", error: "lost", renewable: true });
    await vi.advanceTimersByTimeAsync(0);
    events = [];
  };
  await model.open();
  opened[0]!.emit(said("agent", "Anything else?"));
  await renew(opened[0]!);
  opened[1]!.emit({ type: "audio", payload: "remark" });
  opened[1]!.emit(said("agent", "Got it."));
  expect(events).toEqual([]);
  opened[1]!.emit({ type: "audio", payload: "another remark" });
  opened[1]!.emit({ type: "audio", payload: "after a pause", pauseMs: 300 });
  opened[1]!.emit({ type: "party_speaking" });
  vi.advanceTimersByTime(100);
  opened[1]!.emit({ type: "audio", payload: "reply" });
  opened[1]!.emit({ type: "audio", payload: "more of it" });
  opened[1]!.emit(said("party", "How much is it?"));
  opened[1]!.emit(said("agent", "Ten."));
  expect(events).toEqual([
    { type: "party_speaking" },
    { type: "audio", payload: "reply", pauseMs: 1_000 },
    { type: "audio", payload: "more of it" },
    said("party", "How much is it?"),
    said("agent", "Ten."),
  ]);

  opened[1]!.emit(said("party", "And tomorrow?"));
  await renew(opened[1]!);
  opened[2]!.emit(said("agent", "Twelve."));
  expect(events).toEqual([said("agent", "Twelve.")]);
});

it("ends the call when a new session would not help or cannot be had", async () => {
  await model.open();
  opened[0]!.emit({ type: "closed", error: "at once", renewable: true });
  expect(events).toEqual([{ type: "closed", error: "at once", renewable: true }]);

  events = [];
  opened = [];
  await model.open();
  vi.advanceTimersByTime(60_000);
  const refused = deferred();
  gate = refused.promise;
  opened[0]!.emit({ type: "closed", error: "lost", renewable: true });
  await vi.advanceTimersByTimeAsync(0);
  refused.reject(new Error("No voice time left."));
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual([{ type: "closed", error: "No voice time left." }]);
});
