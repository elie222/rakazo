import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { deferred } from "@rakazo/core/test-async";
import { WebSocket } from "ws";
import { createLiveVoiceBot } from "./live-voice-bot.mjs";
import { createHostedVoicePreview, HOSTED_VOICE_SOCKET_PATH } from "./live-voice-preview.mjs";

const WEBSITE = "https://voice.example.test";
const API = "http://rakazo-api.example.test:3100";
const TARGET = { spaceId: "fake-space", botId: "fake-bot" };
const COOKIE = "fake-session=fake-value";

async function start(t, { createBot, connect = () => assert.fail("Called provider before auth") }) {
  const app = createHostedVoicePreview({
    origin: WEBSITE,
    apiOrigin: API,
    createBot,
    providers: [
      {
        id: "test",
        label: "Test service",
        fields: [{ id: "apiKey", label: "API Key", type: "password", required: true }],
        defaultConfig(env) {
          assert.deepEqual(env, {});
          return { apiKey: env.TEST_API_KEY };
        },
        connect,
      },
    ],
  });
  const server = createServer((request, response) => {
    app.middleware(request, response, () => response.writeHead(404).end());
  });
  server.on("upgrade", app.handleUpgrade);
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}

function open(t, port, { origin = WEBSITE, host = "voice.example.test", cookie = COOKIE } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${HOSTED_VOICE_SOCKET_PATH}`, {
    origin,
    headers: {
      host,
      cookie,
      "x-rakazo-live-app-origin": "http://127.0.0.1:5173",
    },
  });
  t.after(() => {
    ws.on("error", () => {});
    ws.terminate();
  });
  return ws;
}

function sendStart(ws, target = TARGET, config = { apiKey: "fake-key" }) {
  ws.send(JSON.stringify({ type: "start", provider: "test", config, ...target }));
}

async function nextMessage(ws) {
  const [payload] = await once(ws, "message");
  return JSON.parse(payload);
}

test("serves the hosted catalog only for the configured same-origin site", async (t) => {
  const port = await start(t, {});
  const url = `http://127.0.0.1:${port}/live-voice/providers`;
  const request = async (headers) => {
    const [response] = await once(
      get(url, { headers: { host: "voice.example.test", ...headers } }),
      "response",
    );
    return response;
  };
  const allowed = await request({ "sec-fetch-site": "same-origin" });
  assert.equal(allowed.statusCode, 200);
  assert.equal(allowed.headers["cache-control"], "no-store");
  const catalog = await new Response(Readable.toWeb(allowed)).json();
  assert.deepEqual(catalog.providers[0].fields, [
    { id: "apiKey", label: "API Key", type: "password", required: true },
  ]);
  const wrongSite = await request({ origin: WEBSITE, "sec-fetch-site": "cross-site" });
  assert.equal(wrongSite.statusCode, 403);
  wrongSite.resume();
  const wrongHost = await request({ host: "other.example.test", origin: WEBSITE });
  assert.equal(wrongHost.statusCode, 403);
  wrongHost.resume();
});

test("refuses a WebSocket upgrade from a foreign origin even if its headers claim a local app", async (t) => {
  const port = await start(t, {});
  const ws = open(t, port, { origin: "https://foreign.example.test" });
  const [, response] = await once(ws, "unexpected-response");
  assert.equal(response.statusCode, 403);
  response.resume();
});

test("refuses a WebSocket upgrade without a cookie", async (t) => {
  const port = await start(t, {});
  const ws = open(t, port, { cookie: "" });
  const [, response] = await once(ws, "unexpected-response");
  assert.equal(response.statusCode, 403);
  response.resume();
});

test("hosted calls require a Bot target before using a provider", async (t) => {
  const port = await start(t, {});
  const ws = open(t, port);
  await once(ws, "open");
  const event = nextMessage(ws);
  sendStart(ws, {});
  assert.equal((await event).type, "error");
});

test("hosted provider connections wait for authorization on the selected Bot", async (t) => {
  const authorizationStarted = deferred();
  const authorization = deferred();
  let providerConnections = 0;
  const port = await start(t, {
    createBot(config) {
      assert.deepEqual(config, { apiOrigin: API, cookie: COOKIE, hosted: true, ...TARGET });
      return {
        authorize() {
          authorizationStarted.resolve();
          return authorization.promise;
        },
      };
    },
    connect(_WebSocket, config, handlers) {
      providerConnections += 1;
      assert.deepEqual(config, { apiKey: "fake-key" });
      handlers.ready();
      return { close() {} };
    },
  });
  const ws = open(t, port);
  await once(ws, "open");
  const event = nextMessage(ws);
  sendStart(ws);
  await authorizationStarted.promise;
  assert.equal(providerConnections, 0);
  authorization.resolve();
  assert.deepEqual(await event, { type: "ready" });
  assert.equal(providerConnections, 1);
});

test("hosted bot authorization keeps the cookie on the configured API origin", async () => {
  const bot = createLiveVoiceBot({
    apiOrigin: API,
    cookie: COOKIE,
    hosted: true,
    ...TARGET,
    async request(url, options) {
      assert.equal(url, `${API}/rpc/threads/head`);
      assert.equal(options.headers.get("cookie"), COOKIE);
      assert.equal(options.redirect, "error");
      return Response.json({ json: { threadId: "fake-thread", cursor: 0 } });
    },
  });
  assert.equal((await bot.authorize()).threadId, "fake-thread");
});
