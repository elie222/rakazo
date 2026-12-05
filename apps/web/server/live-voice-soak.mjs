import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createHistogram, monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createVoicePreview } from "./live-voice-preview.mjs";

const { WebSocket } = createRequire(import.meta.url)("ws");
const { values } = parseArgs({
  options: {
    calls: { type: "string", default: "64" },
    seconds: { type: "string", default: "120" },
  },
});
const calls = Number(values.calls);
const seconds = Number(values.seconds);
assert(Number.isInteger(calls) && calls >= 2 && calls <= 128, "--calls must be from 2 to 128");
assert(Number.isInteger(seconds) && seconds >= 10, "--seconds must be at least 10");

const frameMs = 20;
const hangingReplies = [];
const connections = new Set();
const providers = new Map();
const peers = new Map();
const timings = createHistogram();
const opened = new Set();
const closed = new Set();
const results = new Map();
let sent = 0;
let received = 0;
let discardedWhenClosed = 0;
let reconnects = 0;
let pendingFrames = 0;
let peakPendingFrames = 0;
let generation = 0;

const provider = {
  id: "fixture",
  label: "Local stress fixture",
  fields: [{ id: "lane", label: "Lane", type: "text", required: true }],
  connect(_Socket, { lane }, handlers) {
    providers.set(lane, handlers);
    opened.add(lane);
    handlers.ready();
    return {
      pushAudio(frame) {
        const echo = Buffer.alloc(960);
        frame.copy(echo, 0, 0, 4);
        handlers.audio(echo);
      },
      deliverTaskResult(result) {
        const list = results.get(lane) ?? [];
        list.push(result);
        results.set(lane, list);
        peers.get(lane)?.result.resolve();
        return true;
      },
      close() {
        providers.delete(lane);
        closed.add(lane);
      },
    };
  },
};

const server = createVoicePreview({
  providers: [provider],
  env: {},
  createBot({ botId }) {
    return {
      authorize: async () => {},
      async run({ text }) {
        await delay(text === "old" ? 80 : text === "after-close" ? 120 : 40);
        return `${botId}:${text}`;
      },
    };
  },
});
server.on("connection", (socket) => {
  connections.add(socket);
  socket.once("close", () => connections.delete(socket));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();

function wait(promise, label) {
  const timer = AbortSignal.timeout(5_000);
  return new Promise((resolve, reject) => {
    const expire = () => reject(new Error(`${label} timed out`));
    timer.addEventListener("abort", expire, { once: true });
    promise.then(resolve, reject).finally(() => timer.removeEventListener("abort", expire));
  });
}

function task(lane, text) {
  providers.get(lane).task({ id: "lookup", text });
}

async function connect() {
  const lane = `lane-${++generation}`;
  const origin = `http://127.0.0.1:${port}`;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/live-voice/socket`, {
    origin,
    headers: { cookie: "mock-session=test", "x-rakazo-live-app-origin": "http://127.0.0.1:5173" },
  });
  const ready = Promise.withResolvers();
  const peer = {
    lane,
    socket,
    next: 0,
    stamps: new Map(),
    overload: Promise.withResolvers(),
    recovered: Promise.withResolvers(),
    result: Promise.withResolvers(),
    overflowEvents: 0,
  };
  peers.set(lane, peer);
  socket.on("message", (data, binary) => {
    if (!binary) {
      const event = JSON.parse(data);
      if (event.type === "ready") ready.resolve();
      if (event.type === "error") ready.reject(new Error(event.message));
      if (event.type === "audio-overload") {
        peer.overflowEvents += 1;
        peer.overload.resolve();
      }
      return;
    }
    if (data.length !== 960) return;
    if (data[0] === 255) {
      peer.recovered.resolve();
      return;
    }
    const seq = data[0] + data[1] * 100 + data[2] * 10_000 + data[3] * 1_000_000;
    const start = peer.stamps.get(seq);
    assert.notEqual(start, undefined, `Unexpected or duplicate audio for ${lane}`);
    timings.record(Math.max(1, Math.round((performance.now() - start) * 1_000)));
    peer.stamps.delete(seq);
    pendingFrames -= 1;
    received += 1;
  });
  await wait(once(socket, "open"), "socket handshake");
  socket.send(
    JSON.stringify({
      type: "start",
      provider: "fixture",
      config: { lane },
      botId: lane,
      spaceId: "soak",
    }),
  );
  await wait(ready.promise, "voice connection");
  return peer;
}

function sendAudio(peer) {
  const frame = Buffer.alloc(640);
  const seq = peer.next++;
  for (let index = 0, value = seq; index < 4; index++, value = Math.floor(value / 100)) {
    frame[index] = value % 100;
  }
  peer.stamps.set(seq, performance.now());
  peer.socket.send(frame);
  pendingFrames += 1;
  peakPendingFrames = Math.max(peakPendingFrames, pendingFrames);
  sent += 1;
}

async function finish(peer, abrupt = false) {
  const end = once(peer.socket, "close");
  if (abrupt) {
    task(peer.lane, "after-close");
    peer.socket.terminate();
  } else {
    peer.socket.close();
  }
  await wait(end, "socket cleanup");
  discardedWhenClosed += peer.stamps.size;
  pendingFrames -= peer.stamps.size;
  if (abrupt) hangingReplies.push(peer.lane);
  peers.delete(peer.lane);
}

async function slowReceiver() {
  const peer = await connect();
  peer.socket.pause();
  const handlers = providers.get(peer.lane);
  const burst = Buffer.alloc(2_400);
  for (let packet = 0; packet < 5_000; packet++) handlers.audio(burst);
  await delay(120);
  peer.socket.resume();
  await wait(peer.overload.promise, "downlink overflow signal");
  handlers.interrupt();
  handlers.audio(Buffer.alloc(960, 255));
  await wait(peer.recovered.promise, "downlink interrupt recovery");
  assert.equal(peer.overflowEvents, 1);
  await finish(peer);
}

async function revisedTask(peer) {
  task(peer.lane, "old");
  await delay(8);
  task(peer.lane, "new");
  await delay(8);
  task(peer.lane, "old");
  await wait(peer.result.promise, "latest task result");
}

try {
  const slots = await Promise.all(Array.from({ length: calls }, connect));
  globalThis.gc?.();
  const startHeap = process.memoryUsage().heapUsed;
  const start = performance.now();
  const extraCases = [slowReceiver()];
  let tick = 0;
  let lastReport = 0;
  while (performance.now() - start < seconds * 1_000) {
    if (tick === 0) extraCases.push(...slots.map(revisedTask));
    if (tick > 0 && tick % 250 === 0) {
      const slot = reconnects % slots.length;
      const previous = slots[slot];
      slots[slot] = undefined;
      const abrupt = reconnects % 2 === 0;
      reconnects += 1;
      extraCases.push(
        (async () => {
          await finish(previous, abrupt);
          slots[slot] = await connect();
        })(),
      );
    }
    for (const peer of slots) if (peer) sendAudio(peer);
    tick += 1;
    const elapsed = (performance.now() - start) / 1_000;
    if (elapsed - lastReport >= 30) {
      lastReport = elapsed;
      console.log(
        JSON.stringify({ elapsed: Math.round(elapsed), sent, received, reconnects, pendingFrames }),
      );
    }
    await delay(Math.max(0, start + tick * frameMs - performance.now()));
  }
  await Promise.all(extraCases);
  await delay(150);
  for (const peer of slots)
    assert.equal(peer.stamps.size, 0, `Audio still pending on ${peer.lane}`);
  await Promise.all(slots.map((peer) => finish(peer)));
  assert.equal(sent, received + discardedWhenClosed);
  assert.equal(results.size, calls);
  for (const [lane, value] of results)
    assert.deepEqual(value, [{ id: "lookup", text: `${lane}:old` }]);
  for (const lane of hangingReplies)
    assert.notEqual(results.get(lane)?.at(-1)?.text, `${lane}:after-close`);
  await delay(150);
  assert.equal(providers.size, 0);
  assert.equal(closed.size, opened.size);
  globalThis.gc?.();
  console.log(
    JSON.stringify({
      calls,
      seconds,
      sent,
      received,
      discardedWhenClosed,
      reconnects,
      peakPendingFrames,
      relayRttP95Ms: +(timings.percentile(95) / 1_000).toFixed(2),
      eventLoopP95Ms: +(loop.percentile(95) / 1e6).toFixed(2),
      heapDeltaMiB: +((process.memoryUsage().heapUsed - startHeap) / 2 ** 20).toFixed(2),
      closedSessions: closed.size,
    }),
  );
} finally {
  loop.disable();
  for (const socket of connections) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
}
