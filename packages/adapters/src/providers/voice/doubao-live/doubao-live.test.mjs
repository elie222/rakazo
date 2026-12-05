import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { doubaoLiveProvider } from "./doubao-live.mjs";

class FakeSocket extends EventEmitter {
  readyState = 0;
  bufferedAmount = 0;
  sent = [];
  closeCalls = 0;
  terminateCalls = 0;

  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  send(message) {
    assert.equal(typeof message, "string");
    this.sent.push(JSON.parse(message));
  }

  receive(type, payload = {}) {
    this.emit("message", Buffer.from(JSON.stringify({ type, ...payload })));
  }

  close() {
    this.closeCalls += 1;
    this.readyState = 3;
    this.emit("close");
  }

  terminate() {
    this.terminateCalls += 1;
    this.readyState = 3;
    this.emit("close");
  }
}

function startSession(options) {
  let socket;
  const events = [];
  const connection = doubaoLiveProvider.connect(
    function createSocket(url, options) {
      socket = new FakeSocket(url, options);
      return socket;
    },
    { apiKey: "test-key" },
    {
      ready: () => events.push("ready"),
      audio: (audio) => events.push({ audio }),
      transcript: (transcript) => events.push(transcript),
      interrupt: () => events.push("interrupt"),
      error: (error) => events.push({ error }),
      closed: () => events.push("closed"),
      task: (task) => events.push({ task }),
    },
    options,
  );
  socket.open();
  return { connection, socket, events };
}

function requestTask(id, text) {
  return { call_id: id, name: "ask_bot", arguments: JSON.stringify({ text }) };
}

test("omits bot tools and ignores tool events in a voice-only session", () => {
  const { connection, socket, events } = startSession();
  socket.receive("session.created");
  socket.receive("response.function_call_arguments.done", {
    items: [requestTask("one", "查询库存")],
  });
  assert.equal(socket.sent[0].session.tools, undefined);
  assert.equal(connection.deliverTaskResult, undefined);
  assert.deepEqual(events, ["ready"]);
  assert.equal(socket.sent.length, 1);
});

test("forwards the user's latest request and returns the matching tool output", () => {
  const { connection, socket, events } = startSession({ botTasks: true });
  socket.receive("session.created");
  assert.deepEqual(
    socket.sent[0].session.tools.map(({ name }) => name),
    ["ask_bot"],
  );
  const first = requestTask("current", "查雨伞库存");
  socket.receive("response.function_call_arguments.done", { items: [first] });
  socket.receive("response.function_call_arguments.done", {
    items: [first, requestTask("current", "改查黑色雨伞")],
  });
  connection.pushAudio(Buffer.alloc(640));
  assert.equal(connection.deliverTaskResult({ id: "current", text: "还有七把。" }), true);
  assert.equal(connection.deliverTaskResult({ id: "current", text: "重复结果" }), false);
  assert.equal(connection.deliverTaskResult({ id: "unknown", text: "不相关结果" }), false);
  assert.deepEqual(events, [
    "ready",
    { task: { id: "current", text: "查雨伞库存" } },
    { task: { id: "current", text: "改查黑色雨伞" } },
  ]);
  const [, input, result] = socket.sent;
  assert.equal(input.type, "input_audio_buffer.append");
  const { event_id, ...request } = result;
  assert.ok(event_id);
  assert.deepEqual(request, {
    type: "conversation.item.create",
    items: [
      { call_id: "current", role: "tool", content: [{ type: "input_text", text: "还有七把。" }] },
    ],
  });
});

test("settles a superseded parallel sibling without sending a stale result on its own", () => {
  const { connection, socket, events } = startSession({ botTasks: true });
  socket.receive("session.created");
  socket.receive("response.function_call_arguments.done", {
    items: [requestTask("old", "问日期")],
  });
  assert.equal(connection.discardTask("old"), true);
  assert.equal(socket.sent.length, 1);
  socket.receive("response.function_call_arguments.done", {
    items: [requestTask("sibling", "查蓝色库存"), requestTask("latest", "改查黑色库存")],
  });
  assert.equal(connection.discardTask("sibling"), true);
  assert.equal(connection.deliverTaskResult({ id: "sibling", text: "有三把。" }), false);
  assert.equal(socket.sent.length, 1);
  assert.equal(connection.deliverTaskResult({ id: "latest", text: "还有七把。" }), true);
  assert.deepEqual(events, [
    "ready",
    { task: { id: "old", text: "问日期" } },
    { task: { id: "sibling", text: "查蓝色库存" } },
    { task: { id: "latest", text: "改查黑色库存" } },
  ]);
  assert.equal(socket.sent.length, 2);
  assert.deepEqual(socket.sent[1].items, [
    {
      call_id: "sibling",
      role: "tool",
      content: [{ type: "input_text", text: "此任务已被更新，请忽略。" }],
    },
    { call_id: "latest", role: "tool", content: [{ type: "input_text", text: "还有七把。" }] },
  ]);
});

test("opens the official JSON duplex endpoint with a Speech API Key and explicit PCM formats", () => {
  assert.equal(doubaoLiveProvider.id, "doubao");
  assert.deepEqual(doubaoLiveProvider.fields, [
    { id: "apiKey", label: "API Key", type: "password", required: true },
  ]);
  assert.deepEqual(doubaoLiveProvider.defaultConfig({ DOUBAO_API_KEY: "server-key" }), {
    apiKey: "server-key",
  });

  const { socket, events } = startSession();
  assert.equal(socket.url, "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue");
  assert.deepEqual(socket.options.headers, { "X-Api-Key": "test-key" });
  assert.equal(socket.sent.length, 1);
  const [request] = socket.sent;
  assert.equal(request.type, "session.create");
  assert.ok(request.event_id);
  const { instructions, ...configuration } = request.session;
  assert.ok(instructions);
  assert.deepEqual(configuration, {
    model: "1.2.6.1",
    audio: {
      input: { format: { type: "pcm", rate: 16000 } },
      output: { format: { type: "pcm_s16le", rate: 24000 }, voice: "zh_female_vv_jupiter_bigtts" },
    },
  });
  assert.deepEqual(events, []);
});

test("streams microphone PCM after session.created while independently forwarding speaker PCM", () => {
  const { connection, socket, events } = startSession();
  const microphone = Buffer.alloc(640, 20);
  const firstReply = Buffer.alloc(960, 21);
  const secondReply = Buffer.alloc(960, 22);
  connection.pushAudio(microphone);
  socket.receive("response.output_audio.delta", { delta: firstReply.toString("base64") });
  assert.equal(socket.sent.length, 1);
  assert.deepEqual(events, []);

  socket.receive("session.created", { session: { id: "test-session" } });
  socket.receive("session.created", { session: { id: "test-session" } });
  socket.receive("response.output_audio.started");
  socket.receive("response.output_audio.delta", { delta: firstReply.toString("base64") });
  connection.pushAudio(Buffer.alloc(638));
  connection.pushAudio(microphone);
  socket.receive("response.output_audio.delta", { delta: secondReply.toString("base64") });

  assert.deepEqual(events, ["ready", { audio: firstReply }, { audio: secondReply }]);
  assert.equal(socket.sent.length, 2);
  const [, audio] = socket.sent;
  assert.equal(audio.type, "input_audio_buffer.append");
  assert.deepEqual(Buffer.from(audio.audio, "base64"), microphone);
});

test("maps both transcript streams and appends only the unseen part of final text", () => {
  const { socket, events } = startSession();
  socket.receive("session.created");
  socket.receive("conversation.item.input_audio_transcription.delta", { delta: "今天" });
  socket.receive("response.output_text.delta", { delta: "你好" });
  socket.receive("conversation.item.input_audio_transcription.delta", { delta: "下午" });
  socket.receive("conversation.item.input_audio_transcription.completed", {
    transcript: "今天下午",
  });
  socket.receive("response.output_text.done", { text: "你好。" });
  socket.receive("conversation.item.input_audio_transcription.completed", { transcript: "明天呢" });

  assert.deepEqual(events, [
    "ready",
    { speaker: "user", text: "今天" },
    { speaker: "assistant", text: "你好" },
    { speaker: "user", text: "下午" },
    { speaker: "user", text: "", final: true },
    { speaker: "assistant", text: "。", final: true },
    { speaker: "user", text: "明天呢", final: true },
  ]);
});

test("preserves overlapping speech and clears audio on a provider cancellation", () => {
  const { socket, events } = startSession();
  const firstReply = Buffer.alloc(960, 31);
  const canceledReply = Buffer.alloc(960, 32);
  const newReply = Buffer.alloc(960, 33);
  socket.receive("session.created");
  socket.receive("response.output_audio.started", { response_id: "first" });
  socket.receive("response.output_audio.delta", {
    response_id: "first",
    delta: firstReply.toString("base64"),
  });
  socket.receive("conversation.item.input_audio_transcription.started");
  socket.receive("conversation.item.input_audio_transcription.delta", { delta: "嗯" });
  socket.receive("response.canceled", { response_id: "first" });
  socket.receive("response.output_audio.delta", {
    response_id: "first",
    delta: canceledReply.toString("base64"),
  });
  socket.receive("response.output_audio.delta", { delta: canceledReply.toString("base64") });
  socket.receive("response.output_audio.started");
  socket.receive("response.canceled", { response_id: "first" });
  socket.receive("response.output_audio.delta", {
    response_id: "first",
    delta: canceledReply.toString("base64"),
  });
  socket.receive("response.output_audio.delta", {
    response_id: "second",
    delta: newReply.toString("base64"),
  });

  assert.deepEqual(events, [
    "ready",
    { audio: firstReply },
    { speaker: "user", text: "嗯" },
    "interrupt",
    { speaker: "assistant", text: "", final: true },
    { audio: newReply },
  ]);
});

test("closes after acknowledgment and stops accepting frames immediately", () => {
  const { connection, socket, events } = startSession();
  socket.receive("session.created");
  connection.close();
  connection.close();
  connection.pushAudio(Buffer.alloc(640));
  socket.receive("response.output_audio.delta", { delta: Buffer.alloc(960).toString("base64") });
  assert.deepEqual(
    socket.sent.map(({ type }) => type),
    ["session.create", "session.close"],
  );
  assert.equal(socket.closeCalls, 0);
  socket.receive("session.closed");
  assert.equal(socket.closeCalls, 1);
  assert.equal(socket.terminateCalls, 0);
  assert.deepEqual(events, ["ready"]);
});

test("keeps upstream error messages and credentials out of user-visible errors", () => {
  const { socket, events } = startSession();
  socket.receive("error", { error: { message: "upstream message with test-key" } });
  socket.receive("session.closed");
  assert.deepEqual(events, [
    { error: "豆包未能继续通话。请确认 API Key 已开通 Seeduplex 实时语音。" },
  ]);
  assert.equal(socket.closeCalls, 1);
});
test("rejects late tool events for canceled replies and accepts the next reply", () => {
  const { connection, socket, events } = startSession({ botTasks: true });
  socket.receive("session.created");
  for (const id of ["first", "second"]) {
    socket.receive("response.output_audio.started", { response_id: id });
    socket.receive("response.canceled", { response_id: id });
  }
  for (const id of ["first", "second", undefined, "next"]) {
    socket.receive("response.function_call_arguments.done", {
      response_id: id,
      items: [requestTask(id ?? "anonymous", "request")],
    });
  }
  assert.deepEqual(
    events.filter((event) => event.task),
    [{ task: { id: "next", text: "request" } }],
  );
  assert.equal(connection.deliverTaskResult({ id: "next", text: "ok" }), true);
});
