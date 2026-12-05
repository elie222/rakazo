import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { createVoicePreview } from "./live-voice-preview.mjs";

const { WebSocket } = createRequire(import.meta.url)("ws");

async function startPreview(t, providers, options) {
  const server = createVoicePreview({
    providers,
    env: { TEST_API_KEY: "configured-test-key" },
    ...options,
  });
  const connections = new Set();
  server.on("connection", (connection) => {
    connections.add(connection);
    connection.once("close", () => connections.delete(connection));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(
    () =>
      new Promise((resolve) => {
        for (const connection of connections) connection.destroy();
        server.close(resolve);
      }),
  );
  return origin;
}

function provider(id, state) {
  return {
    id,
    label: `Test ${id}`,
    mode: id === "second" ? "cascade" : "native",
    fields: [
      { id: "apiKey", label: "API Key", type: "password", required: true },
      {
        id: "region",
        label: "Region",
        type: "select",
        options: [{ value: "local", label: "Local" }],
      },
    ],
    defaultConfig(env) {
      return { apiKey: env.TEST_API_KEY, region: "local" };
    },
    connect(_WebSocket, config, handlers) {
      state.connections.push({ id, config });
      state.handlers = handlers;
      state.connected.resolve();
      return {
        pushAudio(bytes) {
          state.input.push(bytes);
          state.receivedAudio.resolve();
        },
        close() {
          state.closed += 1;
          state.sessionClosed.resolve();
        },
      };
    },
  };
}

function socketAt(origin, browserOrigin = origin, headers) {
  return new WebSocket(`${origin.replace("http:", "ws:")}/api/live-voice/socket`, {
    origin: browserOrigin,
    headers,
  });
}

test("only requires a second provider's credentials for realtime recognition", async (t) => {
  const origin = await startPreview(t);
  const catalog = await fetch(`${origin}/api/live-voice/providers`).then((body) => body.json());
  const cascade = catalog.providers.find(({ id }) => id === "siliconflow");
  const recognition = cascade.fields.find(({ id }) => id === "recognition");
  const asrKey = cascade.fields.find(({ id }) => id === "recognitionApiKey");
  assert.equal(recognition.default, "recording");
  assert.deepEqual(asrKey.visibleWhen, { field: "recognition", equals: "qwen" });
  assert.deepEqual(cascade.audioRecipients[0].when, asrKey.visibleWhen);

  const batch = socketAt(origin);
  t.after(() => batch.terminate());
  await once(batch, "open");
  const ready = nextControl(batch);
  batch.send(
    JSON.stringify({
      type: "start",
      provider: cascade.id,
      config: { apiKey: "siliconflow-test-key", recognition: "recording" },
    }),
  );
  assert.deepEqual(await ready, { type: "ready" });

  const realtime = socketAt(origin);
  t.after(() => realtime.terminate());
  await once(realtime, "open");
  const error = nextControl(realtime);
  realtime.send(
    JSON.stringify({
      type: "start",
      provider: cascade.id,
      config: {
        apiKey: "siliconflow-test-key",
        recognition: "qwen",
        recognitionWorkspaceId: "example-workspace",
      },
    }),
  );
  assert.deepEqual(await error, { type: "error", message: "请填写「百炼 API Key」。" });
});

test("binds the logged-in bot and returns its asynchronous result without pausing audio", async (t) => {
  const authorized = Promise.withResolvers();
  const asked = Promise.withResolvers();
  const result = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const audio = Promise.withResolvers();
  let handlers;
  const origin = await startPreview(
    t,
    [
      {
        id: "test",
        label: "Test caller",
        fields: [],
        connect(_WebSocket, config, callbacks, options) {
          assert.deepEqual(config, {});
          assert.deepEqual(options, { botTasks: true });
          handlers = callbacks;
          callbacks.ready();
          return {
            close() {},
            pushAudio(frame) {
              audio.resolve(frame);
            },
            deliverTaskResult(value) {
              delivered.resolve(value);
            },
          };
        },
      },
    ],
    {
      apiOrigin: "http://127.0.0.1:3100",
      createBot(binding) {
        assert.deepEqual(binding, {
          apiOrigin: "http://127.0.0.1:3100",
          cookie: "rakazo-cookie=fake",
          botId: "bot-1",
          spaceId: "space-1",
        });
        return {
          authorize: () => authorized.promise,
          run({ text }) {
            asked.resolve(text);
            return result.promise;
          },
        };
      },
    },
  );
  const socket = socketAt(origin, origin, {
    Cookie: "rakazo-cookie=fake",
    "x-rakazo-live-app-origin": "http://127.0.0.1:5173",
  });
  t.after(() => socket.terminate());
  await once(socket, "open");
  const ready = nextControl(socket);
  socket.send(
    JSON.stringify({
      type: "start",
      provider: "test",
      config: {},
      botId: "bot-1",
      spaceId: "space-1",
    }),
  );
  authorized.resolve();
  assert.deepEqual(await ready, { type: "ready" });
  const working = nextControl(socket);
  handlers.task({ id: "ask-1", text: "查周四下午的日历" });
  assert.equal(await asked.promise, "查周四下午的日历");
  assert.deepEqual(await working, { type: "task", status: "working" });

  socket.send(Buffer.alloc(640));
  assert.equal((await audio.promise).length, 640);
  const done = nextControl(socket);
  result.resolve("周四下午两点有会");
  assert.deepEqual(await delivered.promise, { id: "ask-1", text: "周四下午两点有会" });
  assert.deepEqual(await done, { type: "task", status: "done" });
});

test("does not open a voice provider for a bot target without an authenticated Web launch", async (t) => {
  const origin = await startPreview(t, [
    {
      id: "test",
      label: "Test caller",
      fields: [],
      connect() {
        assert.fail("Unauthenticated requests must not start the voice provider");
      },
    },
  ]);
  const socket = socketAt(origin);
  t.after(() => socket.terminate());
  await once(socket, "open");
  const error = nextControl(socket);
  socket.send(
    JSON.stringify({
      type: "start",
      provider: "test",
      config: {},
      botId: "bot-1",
      spaceId: "space-1",
    }),
  );
  assert.deepEqual(await error, {
    type: "error",
    message: "请从已登录的 Rakazo 助手聊天打开通话，才能把任务交给助手。",
  });
});

function nextControl(socket) {
  return once(socket, "message").then(([body, binary]) => {
    assert.equal(binary, false);
    return JSON.parse(body.toString());
  });
}

test("reports a downlink overflow once and resumes at the next interruption boundary", async (t) => {
  let provider;
  const origin = await startPreview(t, [
    {
      id: "test",
      label: "Test caller",
      fields: [],
      connect(_WebSocket, _config, handlers) {
        provider = handlers;
        handlers.ready();
        return { pushAudio() {}, close() {} };
      },
    },
  ]);
  const socket = socketAt(origin);
  t.after(() => socket.terminate());
  await once(socket, "open");
  const ready = nextControl(socket);
  socket.send(JSON.stringify({ type: "start", provider: "test", config: {} }));
  await ready;

  const prefix = Buffer.alloc(960, 1);
  const suffix = Buffer.alloc(960, 2);
  const transmissions = [];
  socket.on("message", (value, binary) => {
    transmissions.push(binary ? { audioBytes: value.length, marker: value[0] } : JSON.parse(value));
  });
  provider.audio(prefix);
  provider.audio(Buffer.alloc(70 * 1024));
  provider.audio(Buffer.alloc(70 * 1024));
  provider.audio(suffix);
  provider.interrupt();
  provider.audio(suffix);
  // Keep the mock frames and a socket barrier on the same connection.
  const processed = once(socket, "pong");
  socket.ping();
  await processed;
  assert.deepEqual(transmissions, [
    { audioBytes: 960, marker: 1 },
    { type: "audio-overload" },
    { type: "interrupt" },
    { audioBytes: 960, marker: 2 },
  ]);
});

test("publishes provider fields and capabilities without returning configured credentials", async (t) => {
  const origin = await startPreview(t, [provider("first"), provider("second")]);
  const catalog = await (await fetch(`${origin}/api/live-voice/providers`)).json();
  assert.deepEqual(
    catalog.providers.map(({ id, mode }) => [id, mode]),
    [
      ["first", "native"],
      ["second", "cascade"],
    ],
  );
  assert.equal(catalog.providers[1].fields[0].required, false);
  assert.equal(catalog.providers[1].fields[1].default, "local");
  assert.doesNotMatch(JSON.stringify(catalog), /configured-test-key/u);
});

test("dispatches only to the selected provider and relays ready audio, captions and a cut", async (t) => {
  const state = {
    connections: [],
    input: [],
    handlers: undefined,
    closed: 0,
    connected: Promise.withResolvers(),
    receivedAudio: Promise.withResolvers(),
    sessionClosed: Promise.withResolvers(),
  };
  const origin = await startPreview(t, [provider("first", state), provider("second", state)]);
  const socket = socketAt(origin);
  t.after(() => socket.terminate());
  await once(socket, "open");
  socket.send(
    JSON.stringify({
      type: "start",
      provider: "second",
      config: { apiKey: "browser-key", other: "discard-me" },
    }),
  );
  await state.connected.promise;
  assert.deepEqual(state.connections, [
    { id: "second", config: { apiKey: "browser-key", region: "local" } },
  ]);

  const processed = once(socket, "pong");
  socket.send(Buffer.alloc(640));
  socket.ping();
  await processed;
  assert.equal(state.input.length, 0);
  const ready = nextControl(socket);
  state.handlers.ready();
  assert.deepEqual(await ready, { type: "ready" });

  const microphone = Buffer.alloc(640, 7);
  const playback = Buffer.alloc(960, 9);
  const downstream = once(socket, "message");
  state.handlers.audio(playback);
  socket.send(microphone);
  assert.deepEqual(await downstream, [playback, true]);

  const cut = nextControl(socket);
  state.handlers.interrupt();
  assert.deepEqual(await cut, { type: "interrupt" });
  const caption = nextControl(socket);
  state.handlers.transcript({ speaker: "user", text: "改成下午", final: true });
  assert.deepEqual(await caption, {
    type: "transcript",
    speaker: "user",
    text: "改成下午",
    final: true,
  });
  await state.receivedAudio.promise;
  assert.deepEqual(state.input, [microphone]);

  const closed = once(socket, "close");
  socket.close();
  await closed;
  await state.sessionClosed.promise;
  assert.equal(state.closed, 1);
});

test("rejects unknown providers and cross-origin requests", async (t) => {
  const origin = await startPreview(t, [provider("first")]);
  const response = await fetch(`${origin}/api/live-voice/providers`, {
    headers: { Origin: "https://external.example" },
  });
  assert.equal(response.status, 403);
  await assert.rejects(once(socketAt(origin, "https://external.example"), "open"), /403/u);

  const socket = socketAt(origin);
  t.after(() => socket.terminate());
  await once(socket, "open");
  const message = nextControl(socket);
  socket.send(JSON.stringify({ type: "start", provider: "unknown", config: {} }));
  assert.equal((await message).type, "error");
});
