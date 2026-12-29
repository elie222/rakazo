import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterContext, RealtimeVoiceEvent } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { openAILiveModel, openOpenAILiveSession } from "./openai-live.js";

/** How long the start of a speech is kept at most. */
const RESERVE_MS = 300;

const context = { signal: new AbortController().signal } as AdapterContext;

let http: Server;
let wss: WebSocketServer;
let url: string;
let provider: WebSocket | undefined;
let authorization: string | undefined;
let received: Record<string, unknown>[];
/** All but `party_speaking`, which is counted instead. */
let events: RealtimeVoiceEvent[];
let partySpeaking: number;
/** What the service answers to `session.start`. */
let startReply: Record<string, unknown>;

beforeEach(async () => {
  // The sockets stay real; only waiting is simulated.
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  received = [];
  events = [];
  partySpeaking = 0;
  provider = undefined;
  startReply = { type: "session.started" };
  http = createServer();
  wss = new WebSocketServer({ server: http });
  wss.on("connection", (socket, request) => {
    provider = socket;
    authorization = request.headers.authorization;
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      received.push(message);
      if (message.type === "session.start") server(startReply);
      if (message.type === "session.close") {
        server({ type: "session.closed", reason: "close_requested" });
      }
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/v1/live/sessions`;
});

afterEach(async () => {
  for (const socket of wss.clients) socket.terminate();
  wss.close();
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  vi.useRealTimers();
});

function server(event: Record<string, unknown>) {
  provider!.send(JSON.stringify(event));
}

function open(
  overrides: { voiceId?: string; initialHistory?: string; delegation?: undefined } = {},
  choice = "gpt-live",
) {
  const heardEvents = events;
  return openOpenAILiveSession(
    openAILiveModel(choice)!,
    {
      apiKey: "sk-test",
      instructions: "Use your tools.",
      tools: [{ name: "ask_bot", description: "Ask.", parameters: {} }],
      audioFormat: "pcm16_24k",
      delegation: { instructions: "Hand work over.", context: "It is Tuesday." },
      onEvent: (event) => {
        if (event.type === "party_speaking") partySpeaking += 1;
        else heardEvents.push(event);
      },
      ...overrides,
    },
    context,
    { url },
  );
}

async function until(predicate: () => boolean) {
  while (!predicate()) await new Promise((resolve) => setImmediate(resolve));
}

/** Sends events and waits until the adapter has read them. */
async function deliver(...sent: Record<string, unknown>[]) {
  for (const event of sent) server(event);
  const pong = new Promise((resolve) => provider!.once("pong", resolve));
  provider!.ping();
  await pong;
}

const pcm = (amplitude: number) => {
  const bytes = Buffer.alloc(480);
  for (let i = 0; i < 240; i++) bytes.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2);
  return bytes.toString("base64");
};
const heard = (delta: string) => ({ type: "session.input_transcript.delta", delta });
const said = (delta: string, start_ms = 0) => ({
  type: "session.output_transcript.delta",
  delta,
  start_ms,
});
const delegated = (id: string) => ({ type: "session.delegation.created", delegation: { id } });
const sent = (type: string) => received.filter((message) => message.type === type);

it("starts a session that hands work over instead of calling tools", async () => {
  const session = await open({ voiceId: "halo" });
  expect(authorization).toBe("Bearer sk-test");
  expect(received[0]).toEqual({
    type: "session.start",
    session: {
      model: "gpt-live-1.2",
      instructions: "Hand work over.",
      input: [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "It is Tuesday." }],
        },
      ],
      audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: "halo" } },
      delegation: { type: "client", acknowledgement_delay_ms: 800 },
    },
  });
  expect(session.delegates).toBe(true);
  await session.close();
  expect(events).toEqual([{ type: "closed" }]);
});

it("gives the earlier chat silently, once, when the caller first speaks", async () => {
  const history = "Earlier chat about a jacket. ".repeat(30);
  const session = await open({ initialHistory: history });
  const given = () => sent("session.thinking.append");
  await deliver(said("Hello."), heard("[noise]"));
  expect(JSON.stringify(received)).not.toContain("jacket");
  await deliver(heard("Hi"), heard(" there."));
  await session.close();
  const pieces = given().map(({ content }) => content);
  expect(pieces.join("")).toBe(history);
  for (const { delegation_id, content } of given()) {
    expect(delegation_id).toBeNull();
    // The service takes at most 500 tokens at a time.
    expect(Buffer.byteLength(content as string)).toBeLessThanOrEqual(500);
  }
});

it("speaks with the default voice when the chosen one belongs to another model", async () => {
  await open({ voiceId: "onyx" });
  expect(received[0]).toMatchObject({ session: { audio: { output: { voice: "marin" } } } });
});

it("calls GPT Live 1.1 when chosen, without the voices that came with 1.2", async () => {
  await open({ voiceId: "tanyang" }, "gpt-live-1.1");
  expect(received[0]).toMatchObject({
    session: { model: "gpt-live-1.1", audio: { output: { voice: "marin" } } },
  });
});

it("forwards a custom gpt-live model id", async () => {
  await open({ voiceId: "tanyang" }, "gpt-live-1.3");
  expect(received[0]).toMatchObject({
    session: { model: "gpt-live-1.3", audio: { output: { voice: "tanyang" } } },
  });
});

it("refuses a call that cannot take delegations", async () => {
  await expect(open({ delegation: undefined })).rejects.toThrow("only available for calls");
  expect(provider).toBeUndefined();
});

it.each(["invalid_model", "model_not_found"])(
  "says when the account has no access to the model (%s)",
  async (code) => {
    startReply = { type: "error", error: { type: "invalid_request_error", code } };
    const refusal = open();
    await expect(refusal).rejects.toBeInstanceOf(VoiceAccountError);
    await expect(refusal).rejects.toThrow("no access to GPT Live 1.2");
    expect(events).toEqual([]);
  },
);

it.each([
  ["rate_limit_exceeded", "VoiceProviderRefusedError"],
  ["insufficient_quota", "VoiceAccountError"],
  ["server_error", "VoiceProviderUnavailableError"],
])("tells a refused start from an outage (%s)", async (code, name) => {
  startReply = { type: "error", error: { code } };
  await expect(open()).rejects.toMatchObject({ name });
});

it("keeps raw provider diagnostics out of account errors", async () => {
  startReply = { type: "error", error: { code: "insufficient_quota", message: "private detail" } };
  await expect(open()).rejects.toMatchObject({ message: "OpenAI refused the call." });
});

it("fills a muted or stalled microphone with silence", async () => {
  const session = await open();
  session.appendAudio("AAEC");
  vi.advanceTimersByTime(100);
  await until(() => sent("session.input_audio.append").length === 1);
  expect(sent("session.input_audio.append")[0]!.audio).toBe("AAEC");

  vi.advanceTimersByTime(300);
  await until(() => sent("session.input_audio.append").length === 4);
  expect(sent("session.input_audio.append").at(-1)!.audio).toBe(
    Buffer.alloc(4_800).toString("base64"),
  );
});

it("drops silence while the socket is backed up and resumes when it drains", async () => {
  await open();
  const buffered = vi.spyOn(WebSocket.prototype, "bufferedAmount", "get");
  try {
    buffered.mockReturnValue(4 * 1024 * 1024);
    vi.advanceTimersByTime(500);
    await deliver();
    expect(sent("session.input_audio.append")).toHaveLength(0);
  } finally {
    buffered.mockRestore();
  }
  vi.advanceTimersByTime(100);
  await deliver();
  expect(sent("session.input_audio.append")).toHaveLength(1);
});

it("emits speech_started and holds bot audio when the caller interrupts, then resumes once the bot goes quiet or no words follow", async () => {
  const session = await open();
  // Alternating ±4000 PCM16 at 24 kHz is strong mid-band speech well above the 300 Hz rumble filter.
  const speechChunk = (() => {
    const buffer = Buffer.alloc(480); // 10 ms at 24 kHz PCM16
    for (let i = 0; i < buffer.length / 2; i++) {
      buffer.writeInt16LE(i % 2 === 0 ? 4_000 : -4_000, i * 2);
    }
    return buffer.toString("base64");
  })();
  const quiet = pcm(0);
  const loud = pcm(4_000);
  const audio = (delta: string) => ({ type: "session.output_audio.delta", delta });

  // Bot is speaking audibly.
  await deliver(audio(loud));
  vi.advanceTimersByTime(RESERVE_MS);
  expect(events.filter((event) => event.type === "audio")).toHaveLength(1);
  events.length = 0;

  // Sustained caller speech (~130 ms) triggers speech_started once and holds subsequent bot audio.
  for (let i = 0; i < 15; i++) session.appendAudio(speechChunk);
  expect(events).toEqual([{ type: "speech_started" }]);
  events.length = 0;

  await deliver(audio(loud));
  expect(events).toEqual([]);

  // If no caller words arrive for 1.5 s, resume playback. A muted caller sends no audio meanwhile.
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_500);
  await deliver(audio(loud));
  now.mockRestore();
  expect(events).toHaveLength(1);
  expect(events[0]?.type).toBe("audio");
  events.length = 0;

  // Interrupt again, confirm words arrived, and verify playback resumes once the model goes quiet.
  for (let i = 0; i < 15; i++) session.appendAudio(speechChunk);
  expect(events).toEqual([{ type: "speech_started" }]);
  events.length = 0;
  await deliver(heard("Wait"));
  for (let i = 0; i < 200; i++) session.appendAudio(quiet);
  await deliver(audio(loud));
  expect(events).toEqual([]);

  const silence = Array.from({ length: 45 }, () => audio(quiet));
  await deliver(...silence, audio(loud));
  vi.advanceTimersByTime(RESERVE_MS);
  expect(events.some((event) => event.type === "audio")).toBe(true);
});

it("plays speech with its soft start and inner pauses, but not the silence around it", async () => {
  await open();
  const [quiet, soft, loud, pause] = [pcm(0), pcm(90), pcm(4_000), pcm(1)];
  const audio = (delta: string) => ({ type: "session.output_audio.delta", delta });
  const silence = (chunks: number) => Array.from({ length: chunks }, () => audio(quiet));
  const names = { [quiet]: "quiet", [soft]: "soft", [loud]: "loud", [pause]: "pause" };
  /** Each 10 ms the player was given, once it has played them all. */
  const played = () => {
    vi.advanceTimersByTime(1_000);
    return events.splice(0).flatMap((event) => {
      if (event.type !== "audio") return [event.type];
      const pcm = Buffer.from(event.payload, "base64");
      return Array.from({ length: pcm.length / 480 }, (_, i) => {
        const name = names[pcm.toString("base64", i * 480, (i + 1) * 480)];
        return i || event.pauseMs === undefined ? name : `${name} after ${event.pauseMs} ms`;
      });
    });
  };
  await deliver(audio(quiet), audio(soft), audio(loud), audio(pause), audio(loud));
  expect(played()).toEqual(["soft after 1000 ms", "loud", "pause", "loud"]);

  // The first 400 ms of silence are played, with 200 more for a player that has little left. What
  // is left out of the rest counts as a pause, and so does the wait for the reserve.
  await deliver(...silence(70), audio(loud));
  expect(played().slice(60)).toEqual(["quiet after 590 ms", "loud"]);
  await deliver(...silence(41), audio(loud));
  expect(played().slice(60)).toEqual(["quiet after 300 ms", "loud"]);
  await deliver(...silence(500), audio(loud));
  expect(played().slice(60)).toEqual(["quiet after 1000 ms", "loud"]);

  // Speech that stalled and goes on with a quiet chunk was late, and says no pause of itself.
  vi.advanceTimersByTime(1_000);
  await deliver(audio(quiet), audio(loud));
  expect(events).toHaveLength(2);
  for (const event of events) expect(event).not.toHaveProperty("pauseMs");
});

it("reports the caller's words before the delegation they caused, late ones included", async () => {
  await open();
  await deliver(heard("Jaki dzień był"), delegated("d1"));
  vi.advanceTimersByTime(200);
  await deliver(heard(" 11 dni temu?"));
  vi.advanceTimersByTime(200);
  expect(events).toEqual([]);
  vi.advanceTimersByTime(50);
  expect(events).toEqual([
    { type: "transcript", speaker: "party", text: "Jaki dzień był 11 dni temu?" },
    { type: "delegation", callId: "d1" },
  ]);
});

it("says at once that the caller is talking, but not for background noise", async () => {
  await open();
  await deliver({ type: "session.input_transcript.delta", delta: " .", start_ms: 1_000 });
  // A cough, cut off before its end.
  await deliver({ type: "session.input_transcript.delta", delta: " [sn", start_ms: 1_100 });
  await deliver({ type: "session.input_transcript.delta", delta: "iff", start_ms: 1_200 });
  expect(partySpeaking).toBe(0);
  vi.advanceTimersByTime(5_000);
  expect(events).toEqual([]);
  await deliver({ type: "session.input_transcript.delta", delta: " A nie", start_ms: 7_000 });
  expect(partySpeaking).toBe(1);
  expect(events).toEqual([]);
});

it("waits for words when a delegation comes before any, but not for ever", async () => {
  await open();
  await deliver(delegated("d1"));
  vi.advanceTimersByTime(900);
  expect(events).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(events).toEqual([{ type: "delegation", callId: "d1" }]);
});

it("hands back silent notes and spoken results, and marks the line that reads one out", async () => {
  const session = await open();
  session.toolResult("d1", "Already running.", false);
  session.toolResult("d1", "To był piątek.", true);
  await until(() => sent("session.commentary.append").length === 1);
  expect(sent("session.thinking.append")[0]).toMatchObject({
    delegation_id: "d1",
    content: "Already running.",
  });
  const result = sent("session.commentary.append")[0]!;
  expect(result).toMatchObject({ delegation_id: "d1", content: "To był piątek." });

  await deliver(
    said("Już sprawdzam.", 4_600),
    said(" To był", 6_200),
    { type: "session.commentary.appended", client_event_id: result.event_id, start_ms: 6_200 },
    said(" piątek.", 6_400),
  );
  await session.close();
  expect(events).toEqual([
    { type: "transcript", speaker: "agent", text: "Już sprawdzam." },
    { type: "transcript", speaker: "agent", text: "To był piątek.", relayed: true },
    { type: "closed" },
  ]);
});

it("reports the last words and starts no more work once it is asked to close", async () => {
  const session = await open();
  await deliver(heard("Do widzenia"), delegated("d1"));
  const closed = session.close();
  expect(events).toEqual([{ type: "transcript", speaker: "party", text: "Do widzenia" }]);
  await closed;
  vi.advanceTimersByTime(5_000);
  expect(sent("session.close")).toHaveLength(1);
  expect(events.slice(1)).toEqual([{ type: "closed" }]);
});

it("hangs up when the service does not confirm the close", async () => {
  const session = await open();
  provider!.removeAllListeners("message");
  const closed = session.close();
  vi.advanceTimersByTime(3_000);
  await closed;
  expect(events).toEqual([{ type: "closed" }]);
});

it("says why the service ended the call", async () => {
  await open();
  await deliver(said("Chwila"));
  server({ type: "session.closed", reason: "expired" });
  await until(() => events.some((event) => event.type === "closed"));
  expect(events).toEqual([
    { type: "transcript", speaker: "agent", text: "Chwila" },
    {
      type: "closed",
      error: "The call reached the longest time the voice service allows.",
      renewable: true,
    },
  ]);
});
