import type { IncomingHttpHeaders, Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import type { AdapterContext, RealtimeVoiceEvent } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import type { Mock } from "vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import { VoiceProviderUnavailableError } from "../../../voice/voice-http.js";
import { openChatGptLiveSession } from "./chatgpt-live.js";
import type { WebRtcAudio } from "./webrtc-audio.js";

const context = { signal: new AbortController().signal } as AdapterContext;
const token = `x.${Buffer.from(
  JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } }),
).toString("base64url")}.x`;

let http: Server;
let wss: WebSocketServer;
let base: string;
let service: WebSocket | undefined;
let call: { url?: string; headers: IncomingHttpHeaders; body: Record<string, unknown> } | undefined;
let side: { url?: string; headers: IncomingHttpHeaders } | undefined;
/** What the service answers to a new call. */
let callReply: { status: number; body: string };
/** How many calls the service fails before it takes one. */
let failures: number;
let calls: number;
let received: Record<string, unknown>[];
let events: RealtimeVoiceEvent[];
/** The server's end of the audio connection. */
let audio: {
  onAudio: (pcm: Buffer) => void;
  onConnected: () => void;
  onLost: () => void;
  accept: Mock<WebRtcAudio["accept"]>;
  send: Mock<WebRtcAudio["send"]>;
  close: Mock<WebRtcAudio["close"]>;
};

beforeEach(async () => {
  received = [];
  events = [];
  service = call = side = undefined;
  callReply = { status: 201, body: "answer-sdp" };
  failures = calls = 0;
  http = createServer(async (request, response) => {
    call = {
      url: request.url,
      headers: request.headers,
      body: JSON.parse(await text(request)) as Record<string, unknown>,
    };
    calls += 1;
    response.writeHead(calls > failures ? callReply.status : 503, {
      location: "/v1/realtime/calls/rtc_u1_abc-9",
    });
    response.end(callReply.body);
  });
  wss = new WebSocketServer({ server: http });
  wss.on("connection", (socket, request) => {
    service = socket;
    side = { url: request.url, headers: request.headers };
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      received.push(message);
      if (message.type === "session.close") {
        server({ type: "session.closed", reason: "client_request" });
      }
    });
    server({ type: "session.started", session: { status: "active" } });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  base = `127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const socket of wss.clients) socket.terminate();
  wss.close();
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
});

function server(event: Record<string, unknown>) {
  service!.send(JSON.stringify(event));
}

function open(
  overrides: {
    apiKey?: string;
    model?: string;
    voiceId?: string;
    initialHistory?: string;
    connects?: (connect: () => void) => void;
  } = {},
) {
  const { connects = (connect) => connect(), ...request } = overrides;
  const heardEvents = events;
  return openChatGptLiveSession(
    {
      apiKey: token,
      instructions: "Use your tools.",
      tools: [],
      audioFormat: "pcm16_24k",
      delegation: { instructions: "Hand work over.", context: "It is Tuesday." },
      onEvent: (event) => {
        if (event.type !== "party_speaking") heardEvents.push(event);
      },
      ...request,
    },
    context,
    {
      callUrl: `http://${base}/calls`,
      sessionUrl: `ws://${base}/v1/live/`,
      openAudio: async (handlers) => {
        audio = {
          ...handlers,
          accept: vi.fn(async () => connects(handlers.onConnected)),
          send: vi.fn(),
          close: vi.fn(async () => undefined),
        };
        return { offer: "offer-sdp", accept: audio.accept, send: audio.send, close: audio.close };
      },
    },
  );
}

async function until(predicate: () => boolean) {
  while (!predicate()) await new Promise((resolve) => setImmediate(resolve));
}

async function deliver(...sent: Record<string, unknown>[]) {
  for (const event of sent) server(event);
  const pong = new Promise((resolve) => service!.once("pong", resolve));
  service!.ping();
  await pong;
}

const heard = (words: string, start_ms = 0) => ({
  type: "input_transcript.added",
  start_ms,
  item: { text: words },
});
const said = (words: string, start_ms = 0) => ({
  type: "output_transcript.added",
  start_ms,
  item: { text: words },
});
const sent = (type: string) => received.filter((message) => message.type === type);

it("starts the call as Rakazo on the ChatGPT account, over WebRTC and a socket beside it", async () => {
  await open({ voiceId: "maple" });
  expect(call!.body).toEqual({
    sdp: "offer-sdp",
    session: {
      model: "gpt-live-1.2-codex",
      instructions: "Hand work over.",
      audio: { output: { voice: "maple" } },
      delegation: { type: "client" },
    },
  });
  await until(() => received.length > 0);
  expect(received).toEqual([
    {
      type: "session.context.append",
      channel: "commentary",
      content: [{ type: "input_text", text: "It is Tuesday." }],
    },
  ]);
  expect(audio.accept).toHaveBeenCalledWith("answer-sdp");
  expect(side!.url).toBe("/v1/live/rtc_u1_abc-9");
  for (const { headers } of [call!, side!]) {
    expect(headers).toMatchObject({
      authorization: `Bearer ${token}`,
      "chatgpt-account-id": "acct-1",
      originator: "rakazo",
      "user-agent": "rakazo",
    });
  }
});

it("forwards an explicit ChatGPT live model id when chosen", async () => {
  await open({ model: "gpt-live-1.3-codex", voiceId: "cove" });
  expect(call!.body).toMatchObject({ session: { model: "gpt-live-1.3-codex" } });
});

it("gives the earlier chat silently, once, when the caller first speaks", async () => {
  const history = "Earlier chat: zażółć gęślą jaźń. ".repeat(30);
  const session = await open({ initialHistory: history });
  const given = () => sent("session.context.append").slice(1);
  await deliver(said("Hello."), heard("[noise]"));
  expect(given()).toEqual([]);
  await deliver(heard("Hi"), heard(" there."));
  await session.close();
  expect(given().map(textOf).join("")).toBe(history);
  for (const message of given()) {
    expect(message.channel).toBe("commentary");
    expect(Buffer.byteLength(textOf(message))).toBeLessThanOrEqual(500);
  }
});

it("speaks with ChatGPT's default voice when the chosen one belongs to another model", async () => {
  await open({ voiceId: "marin" });
  expect(call!.body).toMatchObject({ session: { audio: { output: { voice: "cove" } } } });
});

it("asks for a voice by the id ChatGPT lists it under", async () => {
  await open({ voiceId: "arbor" });
  expect(call!.body).toMatchObject({ session: { audio: { output: { voice: "fathom" } } } });
});

it("is not ready before the audio connection is", async () => {
  let connect: (() => void) | undefined;
  let ready = false;
  const opening = open({
    connects: (next) => {
      connect = next;
    },
  }).then(() => {
    ready = true;
  });
  await until(() => service !== undefined);
  await deliver();
  expect(ready).toBe(false);
  connect?.();
  await opening;
});

it("carries the caller's audio out and the model's back", async () => {
  const session = await open();
  session.appendAudio(Buffer.from([1, 2, 3, 4]).toString("base64"));
  expect(audio.send).toHaveBeenCalledWith(Buffer.from([1, 2, 3, 4]));
  const loud = Buffer.alloc(14_400, 0x20);
  audio.onAudio(loud);
  expect(events).toEqual([{ type: "audio", payload: loud.toString("base64"), pauseMs: 1_000 }]);
});

it("hands a spoken request over, and marks the line that reads its result out", async () => {
  const session = await open();
  await deliver(
    heard("Jaki jest", 4_400),
    heard(" dzień?", 4_800),
    { type: "delegation.created", item: { id: "d1" } },
    said("Już sprawdzam.", 6_600),
  );
  await until(() => events.some((event) => event.type === "delegation"));
  session.toolResult("d1", "Still working.", false);
  session.toolResult("d1", "To był piątek.", true);
  await until(() => sent("delegation.context.append").length === 2);
  const append = (channel: string, words: string) => ({
    type: "delegation.context.append",
    delegation_item_id: "d1",
    channel,
    content: [{ type: "input_text", text: words }],
  });
  expect(sent("delegation.context.append")).toEqual([
    append("commentary", "Still working."),
    append("speakable", "To był piątek."),
  ]);

  const read = (start_ms: number) => ({
    type: "delegation.context.appended",
    delegation_item_id: "d1",
    start_ms,
  });
  await deliver(read(8_400), read(8_600), said(" To był piątek.", 9_200));
  await session.close();
  expect(events).toEqual([
    { type: "transcript", speaker: "party", text: "Jaki jest dzień?" },
    { type: "delegation", callId: "d1" },
    { type: "transcript", speaker: "agent", text: "Już sprawdzam." },
    { type: "transcript", speaker: "agent", text: "To był piątek.", relayed: true },
    { type: "closed" },
  ]);
});

it("holds the model's voice back once the caller talks over it", async () => {
  const session = await open();
  const voice = Buffer.alloc(14_400, 0x20);
  // Alternating samples, which the rumble filter keeps.
  const speech = Buffer.alloc(4_800, Buffer.from(Int16Array.of(4_000, -4_000).buffer));
  audio.onAudio(voice);
  for (let i = 0; i < 3; i++) session.appendAudio(speech.toString("base64"));
  audio.onAudio(voice);
  expect(events.map(({ type }) => type)).toEqual(["audio", "speech_started"]);
});

it("keeps the caller's sentence whole through an early answer and a turn cut in two", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await open();
    await deliver(heard("Dziękuję, do", 4_800), said(" Do", 5_600));
    vi.advanceTimersByTime(600);
    await deliver(said(" usłyszenia!", 6_000));
    const turnOver = { type: "turn.done", turn: { role: "user" } };
    await deliver(heard(" widzenia", 5_600), turnOver);
    vi.advanceTimersByTime(400);
    await deliver(heard(", na razie", 6_000), turnOver);
    expect(events).toEqual([]);
    vi.advanceTimersByTime(500);
    expect(events).toEqual([
      { type: "transcript", speaker: "party", text: "Dziękuję, do widzenia, na razie" },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("sends a long result in pieces the service accepts, without splitting a letter", async () => {
  const session = await open();
  const result = `${"zażółć gęślą jaźń ".repeat(40)}🙂`;
  session.toolResult("d1", result, true);
  const pieces = () => sent("delegation.context.append");
  await until(() => pieces().map(textOf).join("") === result);
  expect(pieces().length).toBeGreaterThan(1);
  for (const message of pieces()) {
    expect(Buffer.byteLength(textOf(message))).toBeLessThanOrEqual(500);
  }
});

const textOf = (message: Record<string, unknown>) =>
  (message.content as { text: string }[])[0]!.text;

it.each([
  [401, "Sign in with ChatGPT again"],
  [403, "may not include GPT Live"],
  [429, "no voice time left"],
])("says what to do when ChatGPT refuses the call with %i", async (status, message) => {
  callReply = { status, body: "{}" };
  const refusal = open();
  await expect(refusal).rejects.toBeInstanceOf(VoiceAccountError);
  await expect(refusal).rejects.toThrow(message);
  expect(calls).toBe(1);
  expect(audio.close).toHaveBeenCalled();
  expect(service).toBeUndefined();
});

it("reports a ChatGPT outage as one to wait out", async () => {
  callReply = { status: 503, body: "" };
  await expect(open()).rejects.toBeInstanceOf(VoiceProviderUnavailableError);
  expect(calls).toBe(2);
});

it("starts the call on a second try when the service fails the first at once", async () => {
  failures = 1;
  const session = await open();
  expect(calls).toBe(2);
  await deliver();
  expect(sent("session.context.append")).toHaveLength(1);
  await session.close();
});

it("sends nothing to ChatGPT with a key that is not a ChatGPT sign-in", async () => {
  await expect(open({ apiKey: "sk-test" })).rejects.toThrow("Sign in with ChatGPT again");
  expect(call).toBeUndefined();
});

it.each([
  ["before", async () => undefined],
  [
    "after",
    async () => {
      await until(() => service !== undefined);
      await deliver();
    },
  ],
])("refuses the call when its audio is lost %s the socket opens", async (_when, moment) => {
  const opening = open({ connects: () => void moment().then(() => audio.onLost()) });
  await expect(opening).rejects.toThrow("may block outgoing UDP traffic");
  expect(events).toEqual([]);
});

it("ends the call when its audio breaks off", async () => {
  await open();
  audio.onLost();
  await until(() => events.length > 0);
  expect(events).toEqual([
    { type: "closed", error: expect.stringContaining("audio connection"), renewable: true },
  ]);
  expect(audio.close).toHaveBeenCalled();
});

it("closes both connections, and takes no blame when the service drops the audio first", async () => {
  const session = await open();
  const closed = session.close();
  audio.onLost();
  await closed;
  await until(() => events.length > 0);
  expect(sent("session.close")).toHaveLength(1);
  expect(audio.close).toHaveBeenCalled();
  expect(events).toEqual([{ type: "closed" }]);
});
