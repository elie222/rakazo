import { randomUUID } from "node:crypto";

const OPEN = 1;
const MAX_PENDING_AUDIO = 48 * 1024;
const SERVICE_ERROR = "百炼实时识别连接失败。请检查 API Key、地域和业务空间权限。";

// https://help.aliyun.com/zh/model-studio/qwen-asr-realtime-interaction-process
/** @param {import("../../../voice/live-voice-provider.mjs").LiveRecognitionHandlers} handlers */
export function connectQwenRealtimeAsr(WebSocket, { apiKey, region, workspaceId }, handlers) {
  const url = new URL(`wss://${workspaceId}.${region}.maas.aliyuncs.com/api-ws/v1/realtime`);
  url.searchParams.set("model", "qwen3-asr-flash-realtime");
  const socket = new WebSocket(url, {
    handshakeTimeout: 12_000,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxPayload: 256 * 1024,
  });
  let state = "connecting";
  let closeTimer;

  function fail(message) {
    if (state === "closing" || state === "closed") return;
    state = "closed";
    socket.terminate();
    handlers.error(message);
  }

  function send(type, payload = {}) {
    if (socket.readyState !== OPEN) return;
    socket.send(JSON.stringify({ type, event_id: randomUUID(), ...payload }), (error) => {
      if (error) fail(SERVICE_ERROR);
    });
  }

  socket.on("message", (raw) => {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!event || typeof event.type !== "string") return;
    if (state === "closing") {
      if (event.type === "session.finished") socket.close();
      return;
    }
    if (state === "closed") return;
    if (event.type === "error") {
      fail(SERVICE_ERROR);
      return;
    }
    if (event.type === "session.created" && state === "connecting") {
      state = "configuring";
      send("session.update", {
        session: {
          input_audio_format: "pcm",
          sample_rate: 16_000,
          turn_detection: { type: "server_vad", threshold: 0.2, silence_duration_ms: 400 },
        },
      });
      return;
    }
    if (event.type === "session.updated" && state === "configuring") {
      state = "ready";
      handlers.ready();
      return;
    }
    if (state !== "ready" || typeof event.item_id !== "string" || !event.item_id) return;
    switch (event.type) {
      case "input_audio_buffer.speech_started":
        handlers.speechStarted(event.item_id);
        break;
      case "conversation.item.input_audio_transcription.text": {
        const confirmed = typeof event.text === "string" ? event.text : "";
        const draft = typeof event.stash === "string" ? event.stash : "";
        handlers.partial(event.item_id, confirmed + draft);
        break;
      }
      case "conversation.item.input_audio_transcription.completed":
        handlers.transcript(
          event.item_id,
          typeof event.transcript === "string" ? event.transcript : "",
        );
        break;
      case "conversation.item.input_audio_transcription.failed":
        handlers.failed(event.item_id);
        break;
    }
  });
  socket.on("error", () => fail(SERVICE_ERROR));
  socket.on("close", () => {
    clearTimeout(closeTimer);
    const unexpected = state !== "closed" && state !== "closing";
    state = "closed";
    if (unexpected) handlers.closed();
  });

  return {
    pushAudio(frame) {
      if (state !== "ready" || socket.readyState !== OPEN) return;
      if (socket.bufferedAmount > MAX_PENDING_AUDIO) {
        fail("实时识别连接积压，请重新开始通话。");
        return;
      }
      send("input_audio_buffer.append", { audio: frame.toString("base64") });
    },
    close() {
      if (state === "closed" || state === "closing") return;
      const ready = state === "ready" && socket.readyState === OPEN;
      state = "closing";
      if (!ready) {
        socket.terminate();
        return;
      }
      closeTimer = setTimeout(() => socket.terminate(), 1_500);
      closeTimer.unref();
      send("session.finish");
    },
  };
}
