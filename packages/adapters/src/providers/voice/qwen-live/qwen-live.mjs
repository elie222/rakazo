import { randomUUID } from "node:crypto";
import { LIVE_CALL_INSTRUCTIONS } from "../../../voice/live-call.prompt.ts";

const AUDIO_FRAME_BYTES = 640;
const OPEN = 1;
const MAX_PENDING_AUDIO = 48 * 1024;
const CORRECTION =
  /^(?:等(?:一下|等)|先停(?:一下)?|停(?:一下|一停)?|不[对對]|(?:我)?改(?:一下|成)|hold\s+on\b|wait\b|stop\b)/iu;
const BOT_CALL_INSTRUCTIONS =
  "用自然、简洁的中文对话。用户插话或改口时，听完整句，按最新要求继续。把用户要求查询、分析或执行的任务委托给当前机器人，并在委托上下文中保留用户的原话。等收到委托结果后如实口述，切勿猜测结果或在结果返回前声称完成。闲聊可以直接回应。";

/** @type {import('../../../voice/live-voice-provider.mjs').LiveVoiceProvider} */
export const qwenLiveProvider = {
  id: "qwen",
  label: "千问 Qwen-Audio-Live",
  mode: "native",
  fields: [
    {
      id: "region",
      label: "地域",
      type: "select",
      required: true,
      default: "cn-beijing",
      options: [
        { value: "cn-beijing", label: "北京" },
        { value: "ap-southeast-1", label: "新加坡" },
      ],
    },
    { id: "workspaceId", label: "百炼业务空间 ID", type: "text", required: true },
    { id: "apiKey", label: "API Key", type: "password", required: true },
  ],
  defaultConfig(env) {
    return {
      region: env.DASHSCOPE_REGION,
      workspaceId: env.DASHSCOPE_WORKSPACE_ID,
      apiKey: env.DASHSCOPE_API_KEY,
    };
  },
  validate({ workspaceId }) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(workspaceId)) {
      throw new Error("请检查百炼业务空间 ID 的格式。");
    }
  },
  connect: connectQwenLive,
};

function decodeEvent(message) {
  try {
    const value = JSON.parse(message.toString());
    return typeof value?.type === "string" ? value : null;
  } catch {
    return null;
  }
}

function latestUserWords(context) {
  const messages = context?.messages;
  if (!Array.isArray(messages)) return "";
  return (
    messages
      .findLast(
        (message) =>
          message?.role === "user" && typeof message.content === "string" && message.content.trim(),
      )
      ?.content.trim() ?? ""
  );
}

export function connectQwenLive(
  WebSocket,
  { apiKey, workspaceId, region },
  handlers,
  { botTasks = false } = {},
) {
  const url = new URL(`wss://${workspaceId}.${region}.maas.aliyuncs.com/api-ws/v1/live`);
  url.searchParams.set("model", "qwen-audio-3.1-live");
  const socket = new WebSocket(url, {
    handshakeTimeout: 12_000,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxPayload: 256 * 1024,
  });
  let status = "connecting";
  let closeTimer;
  let audioEnd = -1;
  let interruptedAt = -1;
  let speechStart = -1;
  let speechEnd = -1;
  let speechPrefix = "";
  let latestTaskOffset = -1;
  const pendingTasks = new Set();

  function send(type, payload = {}) {
    if (socket.readyState === OPEN) {
      socket.send(JSON.stringify({ type, event_id: randomUUID(), ...payload }));
    }
  }

  function close() {
    if (status === "closing" || status === "closed") return;
    status = "closing";
    if (socket.readyState !== OPEN) {
      socket.terminate();
      return;
    }
    send("session.close");
    closeTimer = setTimeout(() => socket.terminate(), 1_500);
    closeTimer.unref();
  }

  function fail(message) {
    if (status === "closed" || status === "closing") return;
    handlers.error(message);
    close();
  }

  function receiveTask(event) {
    if (!botTasks || status !== "ready") return;
    const id = event.delegation_id;
    if (typeof id !== "string" || !id) return;
    const offset = Number.isFinite(event.offset_ms) ? event.offset_ms : undefined;
    if (offset !== undefined && offset < latestTaskOffset) return;
    const supplement = Array.isArray(event.supplements) ? event.supplements.at(-1) : undefined;
    const summary = typeof event.summary === "string" ? event.summary.trim() : "";
    const revision = typeof supplement?.summary === "string" ? supplement.summary.trim() : "";
    const text =
      latestUserWords(supplement?.context) ||
      (revision !== summary && revision) ||
      latestUserWords(event.context) ||
      summary;
    if (!text) return;
    if (offset !== undefined) latestTaskOffset = offset;
    pendingTasks.add(id);
    handlers.task({ id, text });
  }

  function deliverTaskResult({ id, text }) {
    if (
      typeof text !== "string" ||
      status !== "ready" ||
      socket.readyState !== OPEN ||
      !pendingTasks.delete(id)
    )
      return false;
    send("session.commentary.append", { delegation_id: id, content: text });
    return true;
  }

  socket.on("open", () => {
    send("session.update", {
      session: {
        model: "qwen-audio-4.0-realtime-preview",
        modalities: ["text", "audio"],
        turn_detection: { type: "duplex" },
        delegation: { type: "client" },
        instructions: botTasks ? BOT_CALL_INSTRUCTIONS : LIVE_CALL_INSTRUCTIONS,
      },
    });
  });
  socket.on("message", (message) => {
    const event = decodeEvent(message);
    if (!event) return;
    if (event.type === "session.closed") {
      socket.close();
      return;
    }
    if (status === "closing" || status === "closed") return;
    switch (event.type) {
      case "session.updated":
        if (status === "connecting") {
          status = "ready";
          handlers.ready();
        }
        break;
      case "session.output_audio.delta": {
        if (status !== "ready" || typeof event.delta !== "string") break;
        if (Number.isFinite(event.end_ms) && event.end_ms <= interruptedAt) break;
        const audio = Buffer.from(event.delta, "base64");
        if (audio.length === 0 || audio.length % 2 !== 0) break;
        if (Number.isFinite(event.end_ms)) audioEnd = Math.max(audioEnd, event.end_ms);
        handlers.audio(audio);
        break;
      }
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        if (typeof event.delta !== "string" || !event.delta.trim()) break;
        const user = event.type === "session.input_transcript.delta";
        // Qwen handles natural interruptions. Clear buffered playback on an explicit
        // correction that overlaps audio on the same provider timeline as well.
        if (user && Number.isFinite(event.start_ms) && Number.isFinite(event.end_ms)) {
          if (speechStart < 0 || event.start_ms - speechEnd > 500) {
            speechStart = event.start_ms;
            speechPrefix = "";
          }
          speechEnd = event.end_ms;
          speechPrefix = (speechPrefix + event.delta).trimStart().slice(0, 32);
          if (
            CORRECTION.test(speechPrefix) &&
            speechStart > interruptedAt &&
            speechStart <= audioEnd + 120
          ) {
            interruptedAt = Math.max(audioEnd, speechStart);
            handlers.interrupt();
          }
        }
        handlers.transcript({
          speaker: user ? "user" : "assistant",
          text: event.delta,
          startMs: event.start_ms,
          endMs: event.end_ms,
        });
        break;
      }
      case "session.delegation.created":
        receiveTask(event);
        break;
      case "error": {
        const code = event.error?.code ?? event.code;
        const label =
          typeof code === "string" && /^[a-z0-9_.-]{1,64}$/i.test(code) ? `（${code}）` : "";
        fail(`千问未能继续通话${label}。请确认 API Key、业务空间、地域和全双工模型权限。`);
        break;
      }
    }
  });
  socket.on("unexpected-response", (_request, response) => {
    response.resume();
    const status = response.statusCode;
    fail(`千问拒绝了连接（HTTP ${status}）。请检查 API Key、业务空间和模型权限。`);
  });
  socket.on("error", () => fail("无法连接千问。请检查网络和百炼业务空间配置。"));
  socket.on("close", () => {
    clearTimeout(closeTimer);
    const requested = status === "closing";
    status = "closed";
    if (!requested) handlers.closed();
  });

  return {
    pushAudio(audio) {
      if (
        status !== "ready" ||
        audio.length !== AUDIO_FRAME_BYTES ||
        socket.bufferedAmount > MAX_PENDING_AUDIO
      )
        return;
      send("session.input_audio.append", { audio: audio.toString("base64") });
    },
    close,
    ...(botTasks ? { deliverTaskResult, discardTask: (id) => pendingTasks.delete(id) } : {}),
  };
}
