import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { connectQwenRealtimeAsr } from "./qwen-realtime-asr.mjs";

function connect() {
  let socket;
  const events = [];
  class FakeSocket extends EventEmitter {
    readyState = 1;
    bufferedAmount = 0;
    sent = [];

    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      socket = this;
    }

    send(payload) {
      this.sent.push(JSON.parse(payload));
    }

    receive(event) {
      this.emit("message", JSON.stringify(event));
    }

    close() {
      this.readyState = 3;
      this.emit("close");
    }

    terminate() {
      this.close();
    }
  }

  const session = connectQwenRealtimeAsr(
    FakeSocket,
    { apiKey: "test-key", workspaceId: "test-workspace", region: "cn-beijing" },
    {
      ready: () => events.push(["ready"]),
      speechStarted: (id) => events.push(["started", id]),
      partial: (id, text) => events.push(["partial", id, text]),
      transcript: (id, text) => events.push(["final", id, text]),
      failed: (id) => events.push(["failed", id]),
      error: (message) => events.push(["error", message]),
      closed: () => events.push(["closed"]),
    },
  );
  return { socket, session, events };
}

test("sends live PCM and maps partial captions before the final transcript", () => {
  const { socket, session, events } = connect();
  const pcm = Buffer.alloc(640, 19);
  session.pushAudio(pcm);
  assert.equal(socket.sent.length, 0);
  assert.equal(
    socket.url.href,
    "wss://test-workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime",
  );
  assert.deepEqual(socket.options.headers, { Authorization: "Bearer test-key" });

  socket.receive({ type: "session.created" });
  assert.equal(socket.sent[0].type, "session.update");
  assert.deepEqual(socket.sent[0].session, {
    input_audio_format: "pcm",
    sample_rate: 16000,
    turn_detection: { type: "server_vad", threshold: 0.2, silence_duration_ms: 400 },
  });
  socket.receive({ type: "session.updated" });
  session.pushAudio(pcm);
  assert.equal(socket.sent[1].type, "input_audio_buffer.append");
  assert.deepEqual(Buffer.from(socket.sent[1].audio, "base64"), pcm);

  socket.receive({ type: "input_audio_buffer.speech_started", item_id: "turn-1" });
  socket.receive({
    type: "conversation.item.input_audio_transcription.text",
    item_id: "turn-1",
    text: "查",
    stash: "订单",
  });
  assert.deepEqual(events, [["ready"], ["started", "turn-1"], ["partial", "turn-1", "查订单"]]);
  socket.receive({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "turn-1",
    transcript: "查今天的订单",
  });
  socket.receive({ type: "input_audio_buffer.speech_started", item_id: "turn-2" });
  socket.receive({
    type: "conversation.item.input_audio_transcription.failed",
    item_id: "turn-2",
  });
  assert.deepEqual(events, [
    ["ready"],
    ["started", "turn-1"],
    ["partial", "turn-1", "查订单"],
    ["final", "turn-1", "查今天的订单"],
    ["started", "turn-2"],
    ["failed", "turn-2"],
  ]);
  session.close();
  assert.equal(socket.sent.at(-1).type, "session.finish");
  socket.receive({ type: "session.finished" });
  assert.equal(socket.readyState, 3);
  assert.equal(events.length, 6);
});

test("ends a stalled stream once without forwarding the buffer or a misleading disconnect", () => {
  const { socket, session, events } = connect();
  socket.receive({ type: "session.created" });
  socket.receive({ type: "session.updated" });
  socket.bufferedAmount = 64 * 1024;
  session.pushAudio(Buffer.alloc(640));
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.readyState, 3);
  assert.deepEqual(events, [["ready"], ["error", "实时识别连接积压，请重新开始通话。"]]);
});
