import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createLiveVoiceBot } from "./live-voice-bot.mjs";

const apiOrigin = "http://127.0.0.1:3100";
const scope = { botId: "bot-1", spaceId: "space-1", threadId: "thread-1" };
const snapshot = { threadId: scope.threadId, cursor: 3, run: null, activeRuns: [] };
const cookie = "better-auth.session_token=fake";
const { botId, spaceId } = scope;

function event(seq, type, payload, runId = "r1") {
  return { ...scope, seq, type, runId, payload };
}

function messages(callId, runId = "r1", seq = 4) {
  return event(
    seq,
    "thread.message.created",
    { role: "user", messageId: "voice-message", callId, author: { id: "u1" }, runIds: [runId] },
    runId,
  );
}

function reply(text, runId = "r1", seq = 5) {
  return event(
    seq,
    "thread.message.created",
    { role: "bot", blocks: [{ kind: "text", text }] },
    runId,
  );
}

const frame = (value) => `event: message\r\ndata: ${JSON.stringify({ json: value })}\r\n\r\n`;

function events(...values) {
  const text = Buffer.from(values.map(frame).join(""));
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(text.subarray(0, 13));
      controller.enqueue(text.subarray(13));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function stub(handlers) {
  const requests = [];
  const bridge = createLiveVoiceBot({
    apiOrigin,
    cookie,
    botId,
    spaceId,
    request: (url, options) => {
      assert.equal(new URL(url).origin, apiOrigin);
      assert.equal(options.headers.get("cookie"), cookie);
      assert.equal(options.headers.get("x-rakazo-space-id"), spaceId);
      assert.equal(options.headers.get("authorization"), null);
      assert.equal(options.redirect, "error");
      assert.equal(options.method, "POST");
      const input = JSON.parse(options.body).json;
      assert.equal(input.botId, botId);
      const procedure = new URL(url).pathname.split("/").at(-1);
      requests.push(procedure);
      const respond = handlers[procedure];
      if (respond) return Promise.resolve(respond(input, options));
      if (procedure === "head")
        return Promise.resolve(Response.json({ json: { threadId: scope.threadId, cursor: 3 } }));
      if (procedure === "get") return Promise.resolve(Response.json({ json: snapshot }));
      throw new Error(`Unexpected RPC: ${procedure}`);
    },
  });
  return { bridge, requests };
}

test("authorizes the selected scope and returns only the terminal reply grounded in the sent turn", async () => {
  let callId;
  const { bridge, requests } = stub({
    send(input) {
      assert.equal(input.text, "实际任务");
      assert.match(input.clientNonce, /^call:[^:]+:[^:]+$/);
      callId = input.clientNonce.split(":")[1];
      return Response.json({ json: { runId: "r1", taskId: "t1", seq: 12 } });
    },
    subscribe(input, options) {
      assert.equal(options.headers.get("accept"), "text/event-stream");
      assert.equal(input.cursor, 3);
      return events(
        reply("old stale reply", "r1", 3),
        messages("other-call", "r2", 4),
        reply("another person's reply", "r2", 5),
        messages(callId, "r1", 6),
        reply("older tool narration", "r1", 7),
        reply("**真正答案** [资料](https://example.com)", "r1", 8),
        event(9, "run.completed", {}, "r2"),
        { ...reply("foreign thread", "r1", 10), threadId: "other-thread" },
        event(11, "run.completed", {}),
      );
    },
  });
  assert.equal((await bridge.authorize()).threadId, scope.threadId);
  assert.equal(await bridge.run({ text: " 实际任务 " }), "真正答案 资料");
  assert.deepEqual(requests, ["head", "get", "send", "subscribe"]);
});

test("does not submit spoken approvals, and uses the chat notice for an ask raised mid-run", async () => {
  const waiting = { id: "r1", botId, status: "waiting_input" };
  const paused = stub({ get: () => Response.json({ json: { ...snapshot, run: waiting } }) });
  assert.match(await paused.bridge.run({ text: "approve" }), /待确认/);
  assert.deepEqual(paused.requests, ["head", "get"]);

  let callId;
  const working = stub({
    send(input) {
      callId = input.clientNonce.split(":")[1];
      return Response.json({ json: { runId: "r1" } });
    },
    subscribe: () =>
      events(messages(callId), event(5, "run.waiting_input", { message: "raw approval details" })),
  });
  const notice = await working.bridge.run({ text: "actual new request" });
  assert.match(notice, /待确认/);
  assert.doesNotMatch(notice, /approval details/);
  assert.deepEqual(working.requests, ["head", "get", "send", "subscribe"]);
});

test("reports failure without reading a partial reply or upstream diagnostics", async () => {
  let callId;
  const { bridge } = stub({
    send(input) {
      callId = input.clientNonce.split(":")[1];
      return Response.json({ json: { runId: "r1" } });
    },
    subscribe: () =>
      events(
        messages(callId),
        reply("partial"),
        event(6, "run.failed", { error: "upstream private credential" }),
      ),
  });
  await assert.rejects(bridge.run({ text: "request" }), {
    message: "机器人运行失败，请查看 Rakazo 聊天。",
  });
});

test("interrupting a submit releases its reader, waits for the ACK, and follows up on the user's active run", async () => {
  const sendStarted = Promise.withResolvers();
  const ack = Promise.withResolvers();
  let followUpCallId;
  const { bridge, requests } = stub({
    get: () =>
      Response.json({
        json: {
          ...snapshot,
          run: ackSent ? { id: "r1", botId, userId: "u1", status: "running" } : null,
        },
      }),
    send(_input, options) {
      sendStarted.resolve(options.signal);
      return ack.promise;
    },
    followUp(input) {
      followUpCallId = input.clientNonce.split(":")[1];
      return Response.json({ json: { ok: true } });
    },
    subscribe: () =>
      events(
        event(4, "thread.message.created", {
          role: "user",
          messageId: "voice-message",
          callId: followUpCallId,
          author: { id: "u1" },
        }),
        reply("stale generated before steering"),
        event(6, "run.steering.claimed", { messageIds: ["voice-message"], nextMessageSeq: 2 }),
        reply("response after correction", "r1", 7),
        event(8, "run.completed", {}),
      ),
  });
  let ackSent = false;
  const firstSignal = new AbortController();
  const first = bridge.run({ text: "initial", signal: firstSignal.signal });
  const writeSignal = await sendStarted.promise;
  firstSignal.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(writeSignal.aborted, false);
  const next = bridge.run({ text: "changed my mind" });
  await setImmediate();
  assert.deepEqual(requests, ["head", "get", "send"]);

  ackSent = true;
  ack.resolve(Response.json({ json: { runId: "r1" } }));
  assert.equal(await next, "response after correction");
  assert.deepEqual(requests, ["head", "get", "send", "get", "followUp", "subscribe"]);
});

test("a group-channel claim on a busy run cannot release its reply to the private voice caller", async () => {
  let callId;
  const { bridge } = stub({
    get: () =>
      Response.json({
        json: { ...snapshot, run: { id: "r1", botId, userId: "u1", status: "running" } },
      }),
    followUp(input) {
      callId = input.clientNonce.split(":")[1];
      return Response.json({ json: { ok: true } });
    },
    subscribe: () =>
      events(
        event(4, "thread.message.created", {
          messageId: "voice-message",
          role: "user",
          callId,
          author: { id: "u1" },
        }),
        event(5, "run.steering.claimed", {
          steeringIds: ["group-steering"],
          messageIds: ["group-message"],
        }),
        reply("group-only answer", "r1", 6),
        event(7, "run.completed", {}),
      ),
  });
  assert.equal(await bridge.run({ text: "private follow-up" }), "这次回复会留在 Rakazo 聊天里。");
});

test("keeps the reply in chat when a send finds a busy run after an idle snapshot", async () => {
  let callId;
  const { bridge } = stub({
    send(input) {
      callId = input.clientNonce.split(":")[1];
      return Response.json({ json: { runId: "r1", runIds: ["r1"], taskId: "t1", seq: 2 } });
    },
    subscribe: () =>
      events(
        event(4, "thread.message.created", {
          role: "user",
          messageId: "voice-message",
          seq: 2,
          callId,
          author: { id: "u1" },
        }),
        reply("reply to the earlier turn"),
        event(6, "run.completed", {}),
      ),
  });
  assert.equal(await bridge.run({ text: "new request" }), "这次回复会留在 Rakazo 聊天里。");
});

test("a later chat correction from the same caller keeps the shared run reply in chat", async () => {
  let callId;
  const { bridge } = stub({
    send(input) {
      callId = input.clientNonce.split(":")[1];
      return Response.json({ json: { runId: "r1" } });
    },
    subscribe: () =>
      events(
        messages(callId),
        event(5, "thread.message.created", {
          role: "user",
          messageId: "typed-message",
          author: { id: "u1" },
        }),
        event(6, "run.steering.claimed", { messageIds: ["typed-message"] }),
        reply("answer to typed message", "r1", 7),
        event(8, "run.completed", {}),
      ),
  });
  assert.equal(await bridge.run({ text: "original request" }), "这次回复会留在 Rakazo 聊天里。");
});

test("cancels an open event reader promptly when the caller interrupts", async () => {
  const streaming = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const { bridge } = stub({
    send: () => Response.json({ json: { runId: "r1" } }),
    subscribe: () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              streaming.resolve();
            },
            cancel() {
              cancelled.resolve();
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  const controller = new AbortController();
  const answer = bridge.run({ text: "request", signal: controller.signal });
  await streaming.promise;
  controller.abort();
  await assert.rejects(answer, { name: "AbortError" });
  await cancelled.promise;
});

test("never dispatches a cookie to a non-loopback origin or an origin that can redirect", () => {
  for (const origin of [
    "https://outside.example",
    "http://127.0.0.1:3100/rpc",
    "http://127.0.0.1.outside.example",
    "http://admin@127.0.0.1:3100",
  ]) {
    assert.throws(
      () => createLiveVoiceBot({ apiOrigin: origin, cookie, botId, spaceId }),
      /本机 HTTP/,
    );
  }
});
