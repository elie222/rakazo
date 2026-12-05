import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { connectQwenLive } from "./qwen-live.mjs";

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
    this.sent.push(JSON.parse(message));
  }

  receive(event) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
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

function startSession(region = "cn-beijing", options) {
  let socket;
  const events = [];
  const connection = connectQwenLive(
    function createSocket(url, options) {
      socket = new FakeSocket(url, options);
      return socket;
    },
    { apiKey: "test-key", workspaceId: "test-workspace", region },
    {
      ready: () => events.push({ type: "ready" }),
      audio: (audio) => events.push({ type: "audio", audio }),
      transcript: (transcript) => events.push({ type: "transcript", ...transcript }),
      interrupt: () => events.push({ type: "interrupt" }),
      error: (message) => events.push({ type: "error", message }),
      closed: () => events.push({ type: "closed" }),
      task: (task) => events.push({ type: "task", ...task }),
    },
    options,
  );
  socket.open();
  socket.receive({ type: "session.created", session: { id: "test-session" } });
  return { connection, socket, events };
}

test("does not forward native delegations in a voice-only session", () => {
  const { connection, socket, events } = startSession();
  acknowledgeSession(socket);
  socket.receive({
    type: "session.delegation.created",
    delegation_id: "task",
    summary: "查询库存",
  });
  assert.equal(connection.deliverTaskResult, undefined);
  assert.deepEqual(events, [{ type: "ready" }]);
  assert.equal(socket.sent.length, 1);
});

test("forwards spoken delegation revisions and returns the real result as commentary", () => {
  const { connection, socket, events } = startSession("cn-beijing", { botTasks: true });
  acknowledgeSession(socket);
  assert.match(socket.sent[0].session.instructions, /委托给当前机器人/);
  const event = {
    type: "session.delegation.created",
    delegation_id: "task",
    summary: "查询库存",
    context: {
      messages: [
        { role: "user", content: "帮我查雨伞库存" },
        { role: "assistant", content: "我查一下" },
      ],
    },
  };
  socket.receive(event);
  socket.receive({
    ...event,
    supplements: [
      { summary: "改查库存", context: { messages: [{ role: "user", content: "改查黑色雨伞" }] } },
    ],
  });
  assert.equal(connection.deliverTaskResult({ id: "unknown", text: "忽略" }), false);
  connection.pushAudio(Buffer.alloc(640));
  assert.equal(connection.deliverTaskResult({ id: "task", text: "还有七把。" }), true);
  assert.equal(connection.deliverTaskResult({ id: "task", text: "重复结果" }), false);
  const [, audio, result] = socket.sent;
  assert.equal(audio.type, "session.input_audio.append");
  const { event_id, ...request } = result;
  assert.ok(event_id);
  assert.deepEqual(request, {
    type: "session.commentary.append",
    delegation_id: "task",
    content: "还有七把。",
  });
  socket.receive({ type: "session.commentary.appended", client_event_id: event_id });
  assert.deepEqual(events, [
    { type: "ready" },
    { type: "task", id: "task", text: "帮我查雨伞库存" },
    { type: "task", id: "task", text: "改查黑色雨伞" },
  ]);
  socket.receive({ ...event, delegation_id: "discarded" });
  assert.equal(connection.discardTask("discarded"), true);
  assert.equal(connection.deliverTaskResult({ id: "discarded", text: "旧结果" }), false);
  assert.equal(socket.sent.length, 3);
});

test("keeps a deliberate return to earlier wording and drops a delayed older delegation event", () => {
  const { socket, events } = startSession("cn-beijing", { botTasks: true });
  acknowledgeSession(socket);
  const event = (offset, text) => ({
    type: "session.delegation.created",
    event_id: `event-${offset}`,
    delegation_id: "task",
    offset_ms: offset,
    context: { messages: [{ role: "user", content: text }] },
  });
  const first = event(1_000, "查周一");
  socket.receive(first);
  socket.receive(event(2_000, "查周二"));
  socket.receive(first);
  assert.deepEqual(
    events.filter(({ type }) => type === "task").map(({ text }) => text),
    ["查周一", "查周二"],
  );
  socket.receive(event(3_000, "查周一"));
  assert.deepEqual(
    events.filter(({ type }) => type === "task").map(({ text }) => text),
    ["查周一", "查周二", "查周一"],
  );
});

function acknowledgeSession(socket) {
  socket.receive({
    type: "session.updated",
    session: { id: "test-session", model: "qwen-audio-4.0-realtime-preview" },
  });
}

function receiveAudio(socket, audio, startMs) {
  socket.receive({
    type: "session.output_audio.delta",
    delta: audio.toString("base64"),
    start_ms: startMs,
    end_ms: startMs + 20,
  });
}

function receiveUserTranscript(socket, text, startMs, endMs) {
  socket.receive({
    type: "session.input_transcript.delta",
    delta: text,
    start_ms: startMs,
    end_ms: endMs,
  });
}

test("connects to the workspace endpoint and requests a duplex speech session", () => {
  const { socket, events } = startSession("ap-southeast-1");
  assert.equal(
    socket.url.href,
    "wss://test-workspace.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live",
  );
  assert.equal(socket.options.headers.Authorization, "Bearer test-key");
  assert.equal(socket.sent.length, 1);
  const [request] = socket.sent;
  assert.equal(request.type, "session.update");
  assert.match(request.event_id, /^.{1,128}$/u);
  const { instructions, ...configuration } = request.session;
  assert.ok(instructions.length > 0);
  assert.deepEqual(configuration, {
    model: "qwen-audio-4.0-realtime-preview",
    modalities: ["text", "audio"],
    turn_detection: { type: "duplex" },
    delegation: { type: "client" },
  });
  assert.deepEqual(events, []);
});

test("waits for session readiness and streams microphone frames during playback", () => {
  const { connection, socket, events } = startSession();
  const microphoneAudio = Buffer.alloc(640, 12);
  const firstReplyFrame = Buffer.alloc(960, 21);
  const nextReplyFrame = Buffer.alloc(960, 22);

  connection.pushAudio(microphoneAudio);
  receiveAudio(socket, firstReplyFrame, 0);
  assert.deepEqual(events, []);
  assert.equal(socket.sent.length, 1);

  acknowledgeSession(socket);
  acknowledgeSession(socket);
  connection.pushAudio(Buffer.alloc(638));
  receiveAudio(socket, firstReplyFrame, 1000);
  connection.pushAudio(microphoneAudio);
  receiveAudio(socket, nextReplyFrame, 1020);

  assert.deepEqual(events, [
    { type: "ready" },
    { type: "audio", audio: firstReplyFrame },
    { type: "audio", audio: nextReplyFrame },
  ]);
  assert.equal(socket.sent.length, 2);
  const [, audioRequest] = socket.sent;
  assert.equal(audioRequest.type, "session.input_audio.append");
  assert.deepEqual(Buffer.from(audioRequest.audio, "base64"), microphoneAudio);
});

test("clears buffered overlapping speech on a correction and accepts the new audio", () => {
  const { socket, events } = startSession();
  const priorReplyFrame = Buffer.alloc(960, 31);
  const staleReplyFrame = Buffer.alloc(960, 32);
  const newReplyFrame = Buffer.alloc(960, 33);
  acknowledgeSession(socket);
  receiveAudio(socket, priorReplyFrame, 1020);
  receiveUserTranscript(socket, "等", 1030, 1070);
  receiveUserTranscript(socket, "一下，改成周三", 1080, 1300);
  receiveAudio(socket, staleReplyFrame, 1020);
  receiveAudio(socket, newReplyFrame, 1320);

  assert.deepEqual(events, [
    { type: "ready" },
    { type: "audio", audio: priorReplyFrame },
    { type: "transcript", speaker: "user", text: "等", startMs: 1030, endMs: 1070 },
    { type: "interrupt" },
    { type: "transcript", speaker: "user", text: "一下，改成周三", startMs: 1080, endMs: 1300 },
    { type: "audio", audio: newReplyFrame },
  ]);
});

test("keeps playing when the caller acknowledges the reply with 嗯", () => {
  const { socket, events } = startSession();
  const firstReplyFrame = Buffer.alloc(960, 41);
  const nextReplyFrame = Buffer.alloc(960, 42);
  acknowledgeSession(socket);
  receiveAudio(socket, firstReplyFrame, 1000);
  receiveUserTranscript(socket, "嗯", 1010, 1015);
  receiveAudio(socket, nextReplyFrame, 1020);

  assert.deepEqual(events, [
    { type: "ready" },
    { type: "audio", audio: firstReplyFrame },
    { type: "transcript", speaker: "user", text: "嗯", startMs: 1010, endMs: 1015 },
    { type: "audio", audio: nextReplyFrame },
  ]);
});

test("sends one close request, stops streaming, and closes the socket after acknowledgment", () => {
  const { connection, socket, events } = startSession();
  acknowledgeSession(socket);
  connection.close();
  connection.close();
  connection.pushAudio(Buffer.alloc(640));
  receiveAudio(socket, Buffer.alloc(960), 1000);
  assert.deepEqual(
    socket.sent.map(({ type }) => type),
    ["session.update", "session.close"],
  );
  assert.equal(socket.closeCalls, 0);

  socket.receive({ type: "session.closed", reason: "close_requested" });
  connection.close();
  assert.equal(socket.closeCalls, 1);
  assert.equal(socket.terminateCalls, 0);
  assert.deepEqual(events, [{ type: "ready" }]);
});
