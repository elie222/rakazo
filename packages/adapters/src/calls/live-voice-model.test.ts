import type { RealtimeVoiceEvent, RealtimeVoiceSession } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LIVE_VOICE_HANDED_OVER, LIVE_VOICE_TOOL_REPLIES } from "./live-voice.prompt.js";
import { LiveVoiceModel } from "./live-voice-model.js";

interface Opened {
  context?: string;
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
      delegation: { instructions: "Hand over.", context: "start" },
    },
    open: async (request, account) => {
      const got: unknown[] = [];
      opened.push({
        context: request.delegation?.context,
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
    context: `goes on: User: Any news?\n${LIVE_VOICE_HANDED_OVER}\nYou: Checking.`,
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
  opened[1]!.emit({ type: "party_speaking" });
  vi.advanceTimersByTime(100);
  opened[1]!.emit({ type: "audio", payload: "reply" });
  opened[1]!.emit(said("party", "How much is it?"));
  opened[1]!.emit(said("agent", "Ten."));
  expect(events).toEqual([
    { type: "party_speaking" },
    { type: "audio", payload: "reply" },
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

it("seeds call context for tool sessions even when delegation setup is present", async () => {
  const requests: Array<{
    history?: string;
    delegated?: string;
    appended: string[];
    emit: (event: RealtimeVoiceEvent) => void;
  }> = [];
  const plain = new LiveVoiceModel({
    request: {
      instructions: "Speak.",
      tools: [],
      initialHistory: "The call starts now. Time: 10:00.",
      delegation: { instructions: "Hand over.", context: "old" },
    },
    open: async (request) => {
      const entry = {
        history: request.initialHistory,
        delegated: request.delegation?.context,
        emit: request.onEvent,
        appended: [] as string[],
      };
      const session: RealtimeVoiceSession = {
        appendAudio: () => true,
        appendText: (text, respond) => {
          if (!respond) entry.appended.push(text);
          return true;
        },
        instruct: () => undefined,
        toolResult: () => undefined,
        close: async () => undefined,
      };
      requests.push(entry);
      return { provider: "fake", session };
    },
    renewedContext: (said) => `Renewed context. Time: 10:05. Said: ${said}`,
    onEvent: () => undefined,
  });

  await plain.open();
  expect(requests[0]!.history).toBe("The call starts now. Time: 10:00.");
  requests[0]!.emit({ type: "transcript", speaker: "party", text: "Remind me tomorrow." });
  vi.advanceTimersByTime(60_000);
  requests[0]!.emit({ type: "closed", error: "lost", renewable: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(requests[1]!.history).toContain("Renewed context. Time: 10:05.");
  expect(requests[1]!.history).toContain("User: Remind me tomorrow.");
  expect(requests[1]!.delegated).toBe(requests[1]!.history);
  expect(requests[0]!.appended).toEqual([requests[0]!.history]);
  expect(requests[1]!.appended).toEqual([requests[1]!.history]);
});

it("does not append call context to a session that uses delegations", async () => {
  const appended: string[] = [];
  const contexts: Array<string | undefined> = [];
  let emit: (event: RealtimeVoiceEvent) => void = () => undefined;
  const delegated = new LiveVoiceModel({
    request: {
      instructions: "Speak.",
      tools: [],
      initialHistory: "Call context",
      delegation: { instructions: "Hand over.", context: "Call context" },
    },
    open: async (request) => {
      emit = request.onEvent;
      contexts.push(request.delegation?.context);
      const session: RealtimeVoiceSession = {
        delegates: true,
        appendAudio: () => true,
        appendText: (text, respond) => {
          if (!respond) appended.push(text);
          return true;
        },
        instruct: () => undefined,
        toolResult: () => undefined,
        close: async () => undefined,
      };
      return { provider: "fake", session };
    },
    renewedContext: (said) => `Renewed context. Said: ${said}`,
    onEvent: () => undefined,
  });

  await delegated.open();
  vi.advanceTimersByTime(60_000);
  emit({ type: "closed", error: "lost", renewable: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(contexts).toEqual(["Call context", "Renewed context. Said: "]);
  expect(appended).toEqual([]);
});
