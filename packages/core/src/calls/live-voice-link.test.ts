import type { LiveVoiceResume } from "@rakazo/contracts/voice-live";
import {
  LIVE_VOICE_UPLOAD_BURST_BYTES,
  LIVE_VOICE_UPLOAD_BYTES_PER_SECOND,
} from "@rakazo/contracts/voice-live";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveVoiceSocket } from "./live-voice-link.js";
import { LiveVoiceLink } from "./live-voice-link.js";

class FakeSocket implements LiveVoiceSocket {
  readyState = 0;
  bufferedAmount?: number = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror = null;
  onclose: (() => void) | null = null;
  closedWith: number | undefined;
  readonly sent: Record<string, unknown>[] = [];

  constructor(readonly resume: LiveVoiceResume) {}

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.readyState = 3;
    this.closedWith = code;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** The network drops the connection. */
  break() {
    this.readyState = 3;
    this.onclose?.();
  }
  receive(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

let sockets: FakeSocket[];
let events: string[];
let link: LiveVoiceLink;
const onAudioSent = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  events = [];
  onAudioSent.mockClear();
  link = new LiveVoiceLink({
    onAudioSent,
    open: (resume) => {
      const socket = new FakeSocket(resume);
      sockets.push(socket);
      return socket;
    },
    onMessage: (message) => events.push(message.type),
    onAway: () => events.push("away"),
    onBack: () => events.push("back"),
    onLost: () => events.push("lost"),
  });
});
afterEach(() => {
  link.end();
  vi.useRealTimers();
});

const newest = () => sockets.at(-1)!;
const ready = { type: "ready", callId: "c", provider: "p", resume: { token: "t", holdMs: 30_000 } };
function start() {
  newest().open();
  newest().receive(ready);
  events = [];
}
/** Time passes while the server keeps answering. */
function passAlive(ms: number, received = 0) {
  for (let at = 0; at < ms; at += 500) {
    vi.advanceTimersByTime(500);
    newest().receive({ type: "alive", received });
  }
}

it("reports playback readiness after a reconnect with the microphone muted", () => {
  start();
  newest().break();
  link.playbackReady();
  const back = newest();
  back.open();
  back.receive({ type: "returned", received: 0 });
  expect(back.sent.at(-1)).toEqual({ type: "playback_ready" });
});

it("takes the call back where it broke off, with the audio the server never got", () => {
  start();
  newest().receive({ type: "audio", payload: "bot", seq: 7 });
  for (const payload of ["a", "b", "c"]) link.sendAudio(payload);
  newest().receive({ type: "alive", received: 2 });
  newest().break();
  link.sendAudio("d");
  expect(onAudioSent).toHaveBeenCalledTimes(3);
  expect(events).toEqual(["audio", "away"]);
  const back = newest();
  expect(back.resume).toBe("return");
  back.open();
  expect(onAudioSent).toHaveBeenCalledTimes(5);
  link.sendAudio("e");
  expect(back.sent).toEqual([
    { type: "return", token: "t", received: 7 },
    { type: "audio", seq: 3, payload: "c" },
    { type: "audio", seq: 4, payload: "d" },
    { type: "alive", received: 7 },
    { type: "audio", seq: 5, payload: "e" },
  ]);
  back.receive({ type: "returned", received: 3 });
  expect(events.at(-1)).toBe("back");
  // Another break in a row sends only what is still missing.
  back.break();
  newest().open();
  expect(newest().sent.map(({ seq }) => seq)).toEqual([undefined, 4, 5, undefined]);
});

it("notices a silent connection in two seconds, and no sooner on a slow one", () => {
  start();
  for (let turn = 0; turn < 5; turn += 1) {
    vi.advanceTimersByTime(1_750);
    newest().receive({ type: "alive", received: 0 });
  }
  expect(events).toEqual([]);
  vi.advanceTimersByTime(2_250);
  expect(events).toEqual(["away"]);
  // The old socket must not end the call when the network brings its close through after all.
  expect(sockets[0]!.closedWith).toBe(4_000);
});

it("does not blame the connection when the device itself stood still", () => {
  start();
  passAlive(1_000);
  vi.setSystemTime(Date.now() + 20_000);
  vi.advanceTimersByTime(250);
  newest().receive({ type: "alive", received: 0 });
  passAlive(1_000);
  expect(events).toEqual([]);
});

it("keeps trying until the server stops waiting, then gives up", () => {
  start();
  newest().break();
  vi.advanceTimersByTime(29_000);
  expect(events).toEqual(["away"]);
  expect(sockets.length).toBeGreaterThan(6);
  vi.advanceTimersByTime(1_500);
  expect(events).toEqual(["away", "lost"]);
  const tried = sockets.length;
  vi.advanceTimersByTime(10_000);
  expect(sockets).toHaveLength(tried);
});

it("stops when the server says that the call is over", () => {
  start();
  newest().break();
  newest().open();
  newest().receive({ type: "closed", error: "gone" });
  const sent = newest().sent.length;
  link.playbackReady();
  expect(newest().sent).toHaveLength(sent);
  newest().break();
  vi.advanceTimersByTime(5_000);
  expect(events).toEqual(["away", "closed"]);
});

it("ends with its connection against a server that cannot hold the call", () => {
  newest().open();
  newest().receive({ type: "ready", callId: "c", provider: "p" });
  link.sendAudio("a");
  vi.advanceTimersByTime(10_000);
  expect(newest().sent).toEqual([{ type: "audio", payload: "a" }]);
  newest().break();
  expect(events).toEqual(["ready", "lost"]);
  expect(sockets).toHaveLength(1);
});

it("uploads on a non-resumable call when the socket omits the buffer size", () => {
  const socket = newest();
  delete socket.bufferedAmount;
  socket.open();
  socket.receive({ type: "ready", callId: "c", provider: "p" });
  expect(link.sendAudio("first")).toBe(true);
  socket.bufferedAmount = 1_000_000;
  expect(link.sendAudio("second")).toBe(false);
  expect(socket.sent).toEqual([{ type: "audio", payload: "first" }]);
});

/** A tenth of a second of audio, told apart by its number. */
const speech = (number: number) => `${number}`.padEnd(6_400, "/");
const spoken = (socket: FakeSocket) =>
  socket.sent.filter(({ type }) => type === "audio").map(({ payload }) => parseInt(`${payload}`));
const upTo = (last: number, first = 1) =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);
const say = (first: number, last: number) => {
  for (const number of upTo(last, first)) link.sendAudio(speech(number));
};

it.each([ready, { type: "ready", callId: "c", provider: "p" }])(
  "sends what was said before the call was ready first, then goes on live, at the server's pace",
  (answer) => {
    say(1, 50);
    newest().open();
    say(51, 100);
    const socket = newest();
    expect(socket.sent).toEqual([]);
    // Counts audio as the server does in live-voice-device.ts.
    let budget = LIVE_VOICE_UPLOAD_BURST_BYTES;
    let refused = 0;
    let counted = 0;
    const count = () => {
      for (const message of socket.sent.slice(counted)) {
        const bytes = JSON.stringify(message).length;
        if (bytes > budget) refused += 1;
        else budget -= bytes;
      }
      counted = socket.sent.length;
    };
    socket.receive(answer);
    count();
    for (const number of upTo(300, 101)) {
      vi.advanceTimersByTime(100);
      budget = Math.min(
        LIVE_VOICE_UPLOAD_BURST_BYTES,
        budget + LIVE_VOICE_UPLOAD_BYTES_PER_SECOND / 10,
      );
      link.sendAudio(speech(number));
      count();
      if ("resume" in answer && number % 5 === 0)
        socket.receive({ type: "alive", received: spoken(socket).length });
    }
    vi.advanceTimersByTime(250);
    expect(spoken(socket)).toEqual(upTo(300));
    expect(refused).toBe(0);
  },
);

it("takes a call back that broke off in the middle of what was said early", () => {
  say(1, 100);
  start();
  newest().receive({ type: "alive", received: 10 });
  newest().break();
  say(101, 101);
  newest().open();
  expect(spoken(newest())).toEqual(upTo(101, 11));
});

it("sends nothing said early once the caller hangs up", () => {
  say(1, 100);
  start();
  const { sent } = newest();
  const before = sent.length;
  link.end();
  vi.advanceTimersByTime(2_000);
  expect(sent.slice(before)).toEqual([{ type: "end" }]);
});

it("gives up a call that does not get ready within half a minute of speech", () => {
  say(1, 300);
  expect(events).toEqual([]);
  expect(link.sendAudio(speech(301))).toBe(false);
  expect(events).toEqual(["lost"]);
});
