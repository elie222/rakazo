import { randomUUID } from "node:crypto";
import { LIVE_CALL_INSTRUCTIONS } from "../../../voice/live-call.prompt.ts";

// https://docs.volcengine.com/docs/doubao-voice/end-to-end-real-time-voice-full-duplex-version?lang=zh
const ENDPOINT = "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue";
const AUDIO_FRAME_BYTES = 640;
const MAX_PENDING_AUDIO = 48 * 1024;
const OPEN = 1;
const BOT_TOOL = {
  type: "function",
  name: "ask_bot",
  description: "把用户要求查询、分析或执行的任务交给当前机器人，收到实际结果后才能说已完成。",
  parameters: {
    type: "object",
    properties: { text: { type: "string", description: "用户刚刚提出的完整原话。" } },
    required: ["text"],
    additionalProperties: false,
  },
};
const BOT_CALL_INSTRUCTIONS =
  "用自然、简洁的中文对话。用户插话或改口时，听完整句，按最新要求继续。用 ask_bot 把需要查询、分析或执行的任务交给当前机器人。每次只调用一个任务，保留用户原话。等收到工具结果后如实口述，切勿猜测结果或在结果返回前声称完成。闲聊可以直接回应。";

function decodeEvent(message) {
  try {
    const event = JSON.parse(message.toString());
    return typeof event?.type === "string" ? event : null;
  } catch {
    return null;
  }
}

function connectDoubaoLive(WebSocket, { apiKey }, handlers, { botTasks = false } = {}) {
  const socket = new WebSocket(ENDPOINT, {
    headers: { "X-Api-Key": apiKey },
    handshakeTimeout: 12_000,
    maxPayload: 256 * 1024,
  });
  let status = "connecting";
  let closeTimer;
  let audioResponseId;
  const canceledResponses = new Set();
  let canceledResponseKnown = false;
  let awaitingReply = false;
  const streamedText = { user: "", assistant: "" };
  const callsById = new Map();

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
    closeTimer = setTimeout(() => socket.terminate(), 1_500);
    closeTimer.unref();
    send("session.close");
  }

  function fail(message) {
    if (status === "closing" || status === "closed") return;
    close();
    handlers.error(message);
  }

  function appendTranscript(speaker, text) {
    if (typeof text !== "string" || !text) return;
    streamedText[speaker] += text;
    handlers.transcript({ speaker, text });
  }

  function finishTranscript(speaker, text) {
    const previous = streamedText[speaker];
    streamedText[speaker] = "";
    const suffix =
      typeof text === "string" && text.startsWith(previous) ? text.slice(previous.length) : "";
    handlers.transcript({ speaker, text: suffix, final: true });
  }

  function sendCompletedBatch(batch) {
    if (batch.finished) return;
    const calls = [...batch.calls.values()];
    if (calls.some((call) => call.result === undefined)) return;
    batch.finished = true;
    if (calls.every((call) => call.result === null)) return;
    // Seeduplex resumes generation after all items in a parallel tool event are returned.
    send("conversation.item.create", {
      items: calls.map(({ id, result }) => ({
        call_id: id,
        role: "tool",
        content: [{ type: "input_text", text: result ?? "此任务已被更新，请忽略。" }],
      })),
    });
  }

  function receiveTasks(items) {
    if (!botTasks || !Array.isArray(items)) return;
    const batch = { calls: new Map(), finished: false };
    const touchedBatches = new Set();
    const tasks = new Map();
    for (const item of items) {
      const id = item?.call_id;
      if (item?.name !== BOT_TOOL.name || typeof id !== "string" || !id) continue;
      const request = decodeToolArguments(item.arguments);
      const previous = callsById.get(id);
      if (previous?.text === request) continue;
      const currentBatch = previous && !previous.batch.finished ? previous.batch : batch;
      const call = { id, text: request, batch: currentBatch };
      currentBatch.calls.set(id, call);
      callsById.set(id, call);
      touchedBatches.add(currentBatch);
      if (request) tasks.set(id, { id, text: request });
      else {
        tasks.delete(id);
        call.result = "没有收到可交给机器人的请求，请让用户重述。";
      }
    }
    for (const currentBatch of touchedBatches) sendCompletedBatch(currentBatch);
    for (const task of tasks.values()) handlers.task(task);
  }

  function settleTask(id, result) {
    if (status !== "ready" || socket.readyState !== OPEN) return false;
    const call = callsById.get(id);
    if (!call || call.result !== undefined) return false;
    call.result = result;
    sendCompletedBatch(call.batch);
    return true;
  }

  socket.on("open", () => {
    send("session.create", {
      session: {
        model: "1.2.6.1",
        instructions: botTasks ? BOT_CALL_INSTRUCTIONS : LIVE_CALL_INSTRUCTIONS,
        ...(botTasks ? { tools: [BOT_TOOL] } : {}),
        audio: {
          input: { format: { type: "pcm", rate: 16_000 } },
          output: {
            format: { type: "pcm_s16le", rate: 24_000 },
            voice: "zh_female_vv_jupiter_bigtts",
          },
        },
      },
    });
  });

  socket.on("message", (message) => {
    const event = decodeEvent(message);
    if (!event) return;
    if (event.type === "session.closed") {
      clearTimeout(closeTimer);
      socket.close();
      return;
    }
    if (event.type === "error") {
      fail("豆包未能继续通话。请确认 API Key 已开通 Seeduplex 实时语音。");
      return;
    }
    if (event.type === "session.created" && status === "connecting") {
      status = "ready";
      handlers.ready();
      return;
    }
    if (status !== "ready") return;

    const responseId =
      typeof event.response_id === "string" ? event.response_id || undefined : undefined;
    if (responseId && canceledResponses.has(responseId)) return;
    switch (event.type) {
      case "response.function_call_arguments.done":
        if (!awaitingReply || (responseId && canceledResponseKnown)) receiveTasks(event.items);
        break;
      case "conversation.item.input_audio_transcription.delta":
        appendTranscript("user", event.delta);
        break;
      case "conversation.item.input_audio_transcription.completed":
        finishTranscript("user", event.transcript);
        break;
      case "conversation.item.input_audio_transcription.failed":
        finishTranscript("user");
        break;
      case "response.output_text.delta":
        appendTranscript("assistant", event.delta);
        break;
      case "response.output_text.done":
        finishTranscript("assistant", event.text);
        break;
      case "response.output_audio.started":
        audioResponseId = responseId;
        awaitingReply = false;
        break;
      case "response.output_audio.delta": {
        if (awaitingReply && (!responseId || !canceledResponseKnown)) break;
        if (typeof event.delta !== "string") break;
        const audio = Buffer.from(event.delta, "base64");
        if (audio.length === 0 || audio.length % 2 !== 0) break;
        audioResponseId = responseId ?? audioResponseId;
        awaitingReply = false;
        handlers.audio(audio);
        break;
      }
      case "response.canceled": {
        const canceledId = responseId ?? audioResponseId;
        if (canceledId) canceledResponses.add(canceledId);
        if (awaitingReply) break;
        if (responseId && audioResponseId && responseId !== audioResponseId) break;
        canceledResponseKnown = Boolean(canceledId);
        awaitingReply = true;
        handlers.interrupt();
        finishTranscript("assistant");
        break;
      }
    }
  });

  socket.on("unexpected-response", (_request, response) => {
    response.resume();
    fail(`豆包拒绝了连接（HTTP ${response.statusCode}）。请检查 API Key 和模型权限。`);
  });
  socket.on("error", () => fail("无法连接豆包。请检查网络后重试。"));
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
      ) {
        return;
      }
      send("input_audio_buffer.append", { audio: audio.toString("base64") });
    },
    close,
    ...(botTasks
      ? {
          deliverTaskResult: ({ id, text }) => typeof text === "string" && settleTask(id, text),
          discardTask: (id) => settleTask(id, null),
        }
      : {}),
  };
}

function decodeToolArguments(argumentJSON) {
  if (typeof argumentJSON !== "string") return "";
  try {
    const { text } = JSON.parse(argumentJSON) ?? {};
    return typeof text === "string" ? text.trim() : "";
  } catch {
    return "";
  }
}

/** @type {import("../../../voice/live-voice-provider.mjs").LiveVoiceProvider} */
export const doubaoLiveProvider = {
  id: "doubao",
  label: "豆包 Seeduplex",
  mode: "native",
  fields: [{ id: "apiKey", label: "API Key", type: "password", required: true }],
  defaultConfig: (env) => ({ apiKey: env.DOUBAO_API_KEY }),
  connect: connectDoubaoLive,
};
