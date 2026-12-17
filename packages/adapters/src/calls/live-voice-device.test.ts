import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { LiveVoiceDevice } from "./live-voice-device.js";

const tone = (length: number, hz: number) => {
  const wave = (_: unknown, i: number) => 8_000 * Math.sin((2 * Math.PI * hz * i) / 24_000);
  return Buffer.from(Int16Array.from({ length: length * 24 }, wave).buffer).toString("base64");
};
const ms = (length: number) => tone(length, 0);
const speech = (length: number) => tone(length, 800);

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly got: Record<string, unknown>[] = [];
  written?: () => void;
  send(data: string, onWrite?: () => void) {
    this.got.push(JSON.parse(data));
    if (onWrite) this.written = onWrite;
  }
  close(code = 1005) {
    this.readyState = 3;
    this.emit("close", code);
  }
  terminate() {
    this.close(1006);
  }
  say(message: Record<string, unknown>) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
  /** What the device got besides signs of life, and how much speech in milliseconds. */
  heard() {
    return this.got.flatMap(({ type, text, payload }) => {
      if (type === "audio") return [Buffer.from(payload as string, "base64").length / 48];
      return type === "transcript" ? [text] : [];
    });
  }
}

let events: unknown[];
let heard: string[];
let socket: FakeSocket;
let device: LiveVoiceDevice;
beforeEach(() => {
  vi.useFakeTimers();
  events = [];
  heard = [];
  open(true);
});
afterEach(() => {
  device.close({});
  vi.useRealTimers();
});

function open(resumable: boolean, options?: { streaming: boolean }) {
  device?.close({});
  socket = new FakeSocket();
  device = new LiveVoiceDevice(socket as unknown as WebSocket, resumable, {
    audio: (payload) => heard.push(payload),
    away: () => events.push("away"),
    back: (missed) => events.push(missed),
    hungUp: () => events.push("hung up"),
  });
  device.start("call", "fake", options);
}
function comeBack(received: number, ...recorded: string[]) {
  socket = new FakeSocket();
  device.takeBack(socket as unknown as WebSocket, received);
  recorded.forEach((payload, index) => {
    socket.say({ type: "audio", seq: index + 1, payload });
  });
  socket.say({ type: "alive", received });
}
const say = (text: string, length: number, awaited = false) => {
  device.send({ type: "audio", payload: speech(length) });
  device.send({ type: "transcript", speaker: "bot", text }, awaited);
};

it("waits for synthesized audio on a busy socket and numbers it for replay", async () => {
  socket.bufferedAmount = 1024 * 1024;
  const done = vi.fn();
  const writing = device.writeAudio(ms(80)).then(done);
  await Promise.resolve();
  expect(socket.heard()).toEqual([80]);
  expect(done).not.toHaveBeenCalled();
  socket.written?.();
  await writing;
  socket.terminate();
  await device.writeAudio(ms(40));
  comeBack(1);
  expect(socket.heard()).toEqual([40]);
});

it("plays what a silent caller missed, once, and hears recorded audio once", () => {
  socket.say({ type: "audio", seq: 1, payload: ms(80) });
  say("Heard.", 500);
  socket.terminate();
  say("Missed.", 700);
  comeBack(2, ms(80), ms(90));
  expect(socket.heard()).toEqual([700, "Missed."]);
  expect(heard).toEqual([ms(80), ms(90)]);
  expect(events).toEqual(["away", { catchUpMs: 0, missedMs: 700, replayMs: 700 }]);
});

it("takes the rumble of wind and traffic for silence", () => {
  socket.terminate();
  say("Missed.", 700);
  comeBack(0, tone(400, 50));
  expect(events.at(-1)).toMatchObject({ catchUpMs: 0, replayMs: 700 });
});

it("plays nothing to a caller who may have talked, and marks what they asked for", () => {
  socket.terminate();
  say("Anything else?", 1_000);
  comeBack(0, speech(400));
  expect(socket.heard()).toEqual(["Anything else?"]);
  const missed = { catchUpMs: 2_400, replayMs: 0 };
  expect(events.at(-1)).toEqual({ ...missed, missedMs: 1_000, unheard: "Anything else?" });

  open(true);
  socket.terminate();
  say("Nice.", 1_000);
  say("It is sunny.", 1_000, true);
  comeBack(0, speech(400));
  expect(socket.heard()).toEqual(["Nice.", "It is sunny."]);
  expect(events.at(-1)).toEqual({
    ...missed,
    missedMs: 2_000,
    unheard: "Nice. It is sunny.",
    awaited: "It is sunny.",
  });
});

it("says again a result that broke off before its line was finished", () => {
  socket.terminate();
  device.send({ type: "audio", payload: speech(1_000) }, true);
  comeBack(0, speech(400));
  expect(events.at(-1)).toMatchObject({ replayMs: 0, unheard: "", awaited: "" });
});

it("replays a long synthesized reply in order without dropping frames or repeating confirmed audio", async () => {
  open(true, { streaming: true });
  socket.terminate();
  device.send({ type: "transcript", speaker: "bot", text: "The answer." }, true);
  for (let i = 0; i < 9; i++) await device.writeAudio(ms(1_000));
  comeBack(1);
  expect(socket.heard()).toEqual([1_000]);
  const next = device.writeAudio(ms(80));
  for (let i = 0; i < 10; i++) {
    socket.written?.();
    await Promise.resolve();
  }
  await next;
  expect(socket.heard()).toEqual([...Array(9).fill(1_000), 80]);
  expect(events.at(-1)).toMatchObject({ replayMs: 9_000 });
  comeBack(11);
  expect(socket.heard()).toEqual([]);
});

it("stops replaying synthesized speech when the caller interrupts", async () => {
  open(true, { streaming: true });
  socket.terminate();
  await device.writeAudio(ms(100));
  await device.writeAudio(ms(200));
  comeBack(0);
  device.send({ type: "speech_started" });
  socket.written?.();
  await Promise.resolve();
  expect(socket.heard()).toEqual([100]);
  expect(socket.got.at(-1)).toMatchObject({ type: "speech_started", seq: 3 });
});

it("does not play a long stretch of old speech", () => {
  socket.terminate();
  for (let second = 0; second < 9; second += 1) say(`${second}`, 1_000);
  comeBack(0);
  expect(socket.heard()).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8"]);
  expect(events.at(-1)).toMatchObject({ replayMs: 0, unheard: "0 1 2 3 4 5 6 7 8" });
});

it("hears all of a long recording, also when the old connection delivers a part of it late", () => {
  const words = Array.from({ length: 250 }, () => speech(100));
  const old = socket;
  vi.advanceTimersByTime(25_000);
  words.slice(0, 20).forEach((payload, index) => {
    old.say({ type: "audio", seq: index + 1, payload });
  });
  comeBack(0, ...words);
  expect(heard).toHaveLength(250);
});

it("takes two seconds of silence for a loss, and a late message for a return", () => {
  for (let turn = 0; turn < 4; turn += 1) {
    vi.advanceTimersByTime(1_750);
    socket.say({ type: "alive", received: 0 });
  }
  expect(events).toEqual([]);
  vi.advanceTimersByTime(2_250);
  expect(events).toEqual(["away"]);
  say("Still here.", 600);
  socket.say({ type: "alive", received: 0 });
  // Nothing was lost on a connection that goes on.
  expect(events.at(-1)).toMatchObject({ replayMs: 0 });
  expect(socket.heard()).toEqual([600, "Still here."]);
});

it("waits 30 seconds for the device, counted from each loss", () => {
  socket.terminate();
  vi.advanceTimersByTime(29_000);
  comeBack(0);
  socket.terminate();
  vi.advanceTimersByTime(29_000);
  expect(events).not.toContain("hung up");
  vi.advanceTimersByTime(1_500);
  expect(events).toContain("hung up");
});

it("ends at once when the device hangs up or cannot come back", () => {
  socket.close(1001);
  expect(events).toEqual(["hung up"]);
  open(false);
  events = [];
  socket.terminate();
  expect(events).toEqual(["hung up"]);
  expect(socket.got).toEqual([{ type: "ready", callId: "call", provider: "fake" }]);
});

it("waits for the rest of a sentence the connection cut in two", () => {
  let whole = false;
  const wait = () => {
    whole = false;
    device.whenHeardOut(() => {
      whole = true;
    });
  };
  socket.say({ type: "audio", seq: 1, payload: speech(80) });
  wait();
  expect(whole).toBe(true);
  vi.advanceTimersByTime(300);
  wait();
  vi.advanceTimersByTime(3_000);
  // The old connection delivers a part of it just before the new one is there.
  socket.say({ type: "audio", seq: 2, payload: speech(1_000) });
  comeBack(0, speech(80), speech(1_000), speech(500));
  const duringReplay = vi.fn();
  device.whenHeardOut(duringReplay);
  expect(duringReplay).not.toHaveBeenCalled();
  for (let halfSeconds = 0; halfSeconds < 6; halfSeconds += 1) {
    vi.advanceTimersByTime(500);
    socket.say({ type: "alive", received: 0 });
  }
  expect(whole).toBe(false);
  expect(duringReplay).not.toHaveBeenCalled();
  vi.advanceTimersByTime(600);
  socket.say({ type: "alive", received: 0 });
  expect(whole).toBe(true);
  expect(duringReplay).toHaveBeenCalledTimes(1);
});
