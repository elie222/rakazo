import { abortableDelay, deadlineSignal } from "@rakazo/core/async";
import { isSpeechBackchannel, normalizeBargeInText } from "@rakazo/core/speech-backchannel";
import { LIVE_CALL_INSTRUCTIONS } from "../../../voice/live-call.prompt.ts";
import { pcmToWav } from "../../../voice/pcm-wav.ts";
import { SILICONFLOW_LIVE_TASK_INSTRUCTIONS } from "./siliconflow-live.prompt.ts";
import { SILICONFLOW_LIVE_BOT_TOOL } from "./siliconflow-live.tool-definition.ts";

const API_BASE = "https://api.siliconflow.cn/v1";
const DEFAULT_CHAT_MODEL = "Qwen/Qwen3-8B";
const TRANSCRIPTION_MODEL = "FunAudioLLM/SenseVoiceSmall";
const SPEECH_MODEL = "FunAudioLLM/CosyVoice2-0.5B";
const INPUT_RATE = 16_000;
const OUTPUT_RATE = 24_000;
const OUTPUT_BYTES_PER_MS = (OUTPUT_RATE * 2) / 1_000;
const FRAME_BYTES = 640;
const SPEECH_LEVEL = 500;
const SPEECH_START_FRAMES = 5;
const PRE_ROLL_FRAMES = 12;
const SILENCE_FRAMES = 24;
const MAX_UTTERANCE_FRAMES = 1_000;
const MAX_CHAT_MESSAGES = 16;
const RECENT_SPEECH_ITEMS = 32;
const MAX_EVENT_CHARS = 256 * 1024;
const PLAYBACK_PACKET_BYTES = 2_400;
const PLAYBACK_AHEAD_MS = 90;
const TURN_TIMEOUT_MS = 50_000;
const OPENING_CLAUSE_BREAK = /(?<=.{10})(?<!\p{N})[，：]/u;

class VoiceRequestError extends Error {}

function hasSpeech(frame) {
  let energy = 0;
  for (let offset = 0; offset < frame.length; offset += 2) {
    const sample = frame.readInt16LE(offset);
    energy += sample * sample;
  }
  return energy >= (frame.length / 2) * SPEECH_LEVEL * SPEECH_LEVEL;
}

function isSpokenInterruption(text) {
  const normalized = normalizeBargeInText(text);
  return normalized !== "" && !isSpeechBackchannel(normalized);
}

async function* chatText(body, signal, onCalls) {
  let buffered = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    signal.throwIfAborted();
    buffered += chunk;
    const frames = buffered.split(/\r?\n\r?\n/);
    buffered = frames.pop();
    if (buffered.length > MAX_EVENT_CHARS) throw new VoiceRequestError("千问返回的数据超出限制。");
    for (const frame of frames) {
      if (frame.length > MAX_EVENT_CHARS) throw new VoiceRequestError("千问返回的数据超出限制。");
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      if (data === "[DONE]") return;
      const event = JSON.parse(data);
      if (event?.error) throw new VoiceRequestError("千问无法生成回复。请检查模型权限或稍后重试。");
      const delta = event?.choices?.[0]?.delta;
      if (Array.isArray(delta?.tool_calls)) onCalls?.(delta.tool_calls);
      const text = delta?.content;
      if (typeof text === "string") yield text;
    }
  }
}

function collectCalls(calls, deltas) {
  for (const [offset, delta] of deltas.entries()) {
    if (!delta || typeof delta !== "object") continue;
    const index = delta.index ?? offset;
    if (!Number.isInteger(index) || index < 0 || index > 7) continue;
    const previous = calls.get(index);
    if (previous === null) continue;
    const id = typeof delta.id === "string" ? delta.id.slice(0, 256) : (previous?.id ?? "");
    const name =
      (previous?.name ?? "") +
      (typeof delta.function?.name === "string" ? delta.function.name : "");
    const args =
      (previous?.arguments ?? "") +
      (typeof delta.function?.arguments === "string" ? delta.function.arguments : "");
    calls.set(
      index,
      name.length > 32 || args.length > 8_000 ? null : { id, name, arguments: args },
    );
  }
}

function requestedTask(calls) {
  let id;
  const parts = new Set();
  for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
    if (!call?.id || call.name !== "ask_bot") continue;
    try {
      const text = JSON.parse(call.arguments)?.text;
      if (typeof text === "string" && text.trim()) {
        id ??= call.id;
        parts.add(text.trim());
      }
    } catch {
      // Incomplete tool arguments cannot start a bot run.
    }
  }
  // The broker treats newer requests as corrections. Give it one turn with all the work.
  if (id) return { id, text: [...parts].join("\n").slice(0, 4_000) };
}

async function* speechPhrases(chunks) {
  let pending = "";
  let opening = true;
  for await (const text of chunks) {
    pending += text;
    for (;;) {
      let boundary = pending.search(/[。！？!?；;\n]|\.(?=\s|$)/u);
      if (opening && boundary < 0) boundary = pending.search(OPENING_CLAUSE_BREAK);
      if (boundary < 0 && pending.length < 90) break;
      const end = boundary < 0 ? 90 : boundary + 1;
      const phrase = pending.slice(0, end).trim();
      pending = pending.slice(end);
      if (phrase) {
        opening = false;
        yield phrase;
      }
    }
  }
  if (pending.trim()) yield pending.trim();
}

async function* pcmPackets(body, signal) {
  let remainder;
  for await (const chunk of body) {
    signal.throwIfAborted();
    if (!chunk.length) continue;
    const data = remainder === undefined ? Buffer.from(chunk) : Buffer.concat([remainder, chunk]);
    const evenLength = data.length - (data.length % 2);
    remainder = evenLength === data.length ? undefined : Buffer.from(data.subarray(evenLength));
    for (let offset = 0; offset < evenLength; offset += PLAYBACK_PACKET_BYTES) {
      yield data.subarray(offset, Math.min(evenLength, offset + PLAYBACK_PACKET_BYTES));
    }
  }
}

/** @param {import("../../../voice/live-voice-provider.mjs").LiveVoiceHandlers} handlers */
export function connectSiliconFlowLive(
  _WebSocket,
  { apiKey, model = DEFAULT_CHAT_MODEL },
  handlers,
  { botTasks = false, connectRecognition } = {},
  request = fetch,
) {
  const history = [];
  const preRoll = [];
  const recentSpeechItems = new Set();
  let utterance;
  let voicedFrames = 0;
  let quietFrames = 0;
  let waitingForPause = false;
  let utteranceFrames = 0;
  let active;
  let closed = false;
  let playbackUntil = 0;
  let pendingTask;
  let pendingResult;
  let recognition;
  let recognitionReady = false;
  let streamedSpeechId;
  let speechOverReply = false;
  let draftText = "";

  function remember(message) {
    history.push(message);
    if (history.length > MAX_CHAT_MESSAGES) history.shift();
  }

  function replying() {
    return active !== undefined || playbackUntil > performance.now();
  }

  function interrupt() {
    if (!replying()) return;
    const previous = active;
    active = undefined;
    previous?.abort();
    playbackUntil = 0;
    handlers.interrupt();
  }

  async function post(path, body, signal, stage) {
    const headers = { Authorization: `Bearer ${apiKey}` };
    if (typeof body === "string") headers["Content-Type"] = "application/json";
    const response = await request(API_BASE + path, {
      method: "POST",
      redirect: "error",
      headers,
      body,
      signal,
    });
    signal.throwIfAborted();
    if (!response.ok || !response.body) {
      if (response.body) await response.body.cancel();
      throw new VoiceRequestError(
        `硅基流动${stage}失败（HTTP ${response.status}）。请检查密钥、模型权限和额度。`,
      );
    }
    return response;
  }

  async function say(phrase, signal, onStart) {
    const response = await post(
      "/audio/speech",
      JSON.stringify({
        model: SPEECH_MODEL,
        voice: `${SPEECH_MODEL}:alex`,
        input: phrase,
        response_format: "pcm",
        sample_rate: OUTPUT_RATE,
        stream: true,
      }),
      signal,
      "语音合成",
    );
    let started = false;
    for await (const packet of pcmPackets(response.body, signal)) {
      // Cap queued audio even when synthesis returns faster than real-time playback.
      const wait = playbackUntil - performance.now() - PLAYBACK_AHEAD_MS;
      if (wait > 0) await abortableDelay(wait, signal);
      signal.throwIfAborted();
      if (!started) onStart();
      started = true;
      signal.throwIfAborted();
      playbackUntil =
        Math.max(playbackUntil, performance.now()) + packet.length / OUTPUT_BYTES_PER_MS;
      handlers.audio(packet);
    }
    if (!started) throw new VoiceRequestError("硅基流动没有返回可播放的语音。");
  }

  async function answer(signal, { followOn = [], delegate = false } = {}) {
    const instructions = botTasks ? SILICONFLOW_LIVE_TASK_INSTRUCTIONS : LIVE_CALL_INSTRUCTIONS;
    const chat = await post(
      "/chat/completions",
      JSON.stringify({
        model: model || DEFAULT_CHAT_MODEL,
        messages: [{ role: "system", content: instructions }, ...history, ...followOn],
        stream: true,
        enable_thinking: false,
        max_tokens: 192,
        ...(delegate ? { tools: [SILICONFLOW_LIVE_BOT_TOOL], tool_choice: "auto" } : {}),
      }),
      signal,
      "千问回复",
    );
    const answer = { role: "assistant", content: "" };
    const startMs = performance.now();
    const calls = new Map();
    const onCalls = delegate ? (deltas) => collectCalls(calls, deltas) : undefined;
    for await (const phrase of speechPhrases(chatText(chat.body, signal, onCalls))) {
      await say(phrase, signal, () => {
        if (!answer.content) remember(answer);
        answer.content += answer.content ? ` ${phrase}` : phrase;
        handlers.transcript({ speaker: "assistant", text: `${phrase} `, startMs });
      });
    }
    signal.throwIfAborted();
    if (answer.content)
      handlers.transcript({ speaker: "assistant", text: "", startMs, final: true });
    const task = delegate ? requestedTask(calls) : undefined;
    if (task) {
      pendingResult = undefined;
      pendingTask = task;
      handlers.task?.(task);
    } else if (!answer.content) {
      throw new VoiceRequestError("千问没有返回可朗读的回复。");
    }
  }

  async function runTurn(frames, signal) {
    const wav = pcmToWav(Buffer.concat(frames), { sampleRate: INPUT_RATE, channels: 1 });
    const form = new FormData();
    form.set("model", TRANSCRIPTION_MODEL);
    form.set("file", new Blob([wav], { type: "audio/wav" }), "turn.wav");
    const transcription = await post("/audio/transcriptions", form, signal, "语音识别");
    const result = await transcription.json();
    await replyToTranscript(result?.text, signal);
  }

  function captionText(transcript) {
    return typeof transcript === "string" ? transcript.trim().slice(0, 4_000) : "";
  }

  function discardDraft() {
    if (!draftText) return;
    draftText = "";
    handlers.transcript({ speaker: "user", text: "", replace: true, final: true });
  }

  async function replyToTranscript(transcript, signal, replace = false) {
    signal.throwIfAborted();
    const text = captionText(transcript);
    if (text) remember({ role: "user", content: text });
    if (text || replace) {
      handlers.transcript({ speaker: "user", text, ...(replace ? { replace } : {}), final: true });
    }
    if (!text) return;
    signal.throwIfAborted();
    await answer(signal, { delegate: botTasks });
  }

  function run(operation) {
    const turn = new AbortController();
    active = turn;
    const signal = deadlineSignal(TURN_TIMEOUT_MS, turn.signal);
    void operation(signal)
      .catch((error) => {
        if (active !== turn || closed) return;
        handlers.error(
          error instanceof VoiceRequestError
            ? error.message
            : "连接硅基流动语音服务失败或超时。请检查网络和连接配置。",
        );
      })
      .finally(() => {
        if (active === turn) {
          active = undefined;
          flushTaskResult();
        }
      });
  }

  function flushTaskResult() {
    if (
      closed ||
      active ||
      utterance ||
      waitingForPause ||
      streamedSpeechId ||
      !pendingResult ||
      !pendingTask
    )
      return;
    const { id, text: result } = pendingResult;
    if (id !== pendingTask.id) return;
    const task = pendingTask;
    pendingResult = undefined;
    pendingTask = undefined;
    run((signal) =>
      answer(signal, {
        followOn: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id,
                type: "function",
                function: { name: "ask_bot", arguments: JSON.stringify({ text: task.text }) },
              },
            ],
          },
          { role: "tool", tool_call_id: id, content: result },
        ],
      }),
    );
  }

  function close() {
    if (closed) return;
    closed = true;
    active?.abort();
    active = undefined;
    preRoll.length = 0;
    utterance = undefined;
    streamedSpeechId = undefined;
    recentSpeechItems.clear();
    history.length = 0;
    pendingTask = undefined;
    pendingResult = undefined;
    recognition?.close();
  }

  if (connectRecognition) {
    recognition = connectRecognition({
      ready() {
        if (closed || recognitionReady) return;
        recognitionReady = true;
        handlers.ready();
      },
      speechStarted(id) {
        if (closed || !recognitionReady || !id || recentSpeechItems.has(id)) return;
        recentSpeechItems.add(id);
        if (recentSpeechItems.size > RECENT_SPEECH_ITEMS) {
          recentSpeechItems.delete(recentSpeechItems.values().next().value);
        }
        discardDraft();
        streamedSpeechId = id;
        speechOverReply = replying();
      },
      partial(id, text) {
        if (closed || !id || id !== streamedSpeechId) return;
        const caption = captionText(text);
        if (caption === draftText) return;
        draftText = caption;
        if (speechOverReply && isSpokenInterruption(caption)) interrupt();
        handlers.transcript({ speaker: "user", text: caption, replace: true });
      },
      transcript(id, text) {
        if (closed || !id || id !== streamedSpeechId) return;
        streamedSpeechId = undefined;
        const caption = captionText(text);
        if (!caption || (speechOverReply && !isSpokenInterruption(caption))) {
          discardDraft();
          flushTaskResult();
          return;
        }
        draftText = "";
        interrupt();
        run((signal) => replyToTranscript(caption, signal, true));
      },
      failed(id) {
        if (closed || !id || id !== streamedSpeechId) return;
        streamedSpeechId = undefined;
        discardDraft();
        flushTaskResult();
      },
      error(message) {
        if (closed) return;
        close();
        handlers.error(message);
      },
      closed() {
        if (closed) return;
        close();
        handlers.closed();
      },
    });
    if (closed) recognition.close();
  } else {
    handlers.ready();
  }

  return {
    pushAudio(frame) {
      if (closed || frame.length !== FRAME_BYTES) return;
      if (recognition) {
        if (recognitionReady) recognition.pushAudio(frame);
        return;
      }
      const voiced = hasSpeech(frame);
      quietFrames = voiced ? 0 : quietFrames + 1;
      if (waitingForPause) {
        if (quietFrames >= SILENCE_FRAMES) {
          waitingForPause = false;
          const text = "这段话超过了 20 秒，请分成短句再说一次。";
          run((signal) =>
            say(text, signal, () =>
              handlers.transcript({ speaker: "assistant", text, final: true }),
            ),
          );
        }
        return;
      }
      if (!utterance) {
        preRoll.push(frame);
        if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift();
        voicedFrames = voiced ? voicedFrames + 1 : 0;
        if (voicedFrames < SPEECH_START_FRAMES) return;
        utterance = preRoll.splice(0);
        utteranceFrames = voicedFrames;
        interrupt();
        return;
      }

      utterance.push(frame);
      utteranceFrames++;
      if (voiced && utteranceFrames > MAX_UTTERANCE_FRAMES) {
        waitingForPause = true;
        utterance = undefined;
        voicedFrames = 0;
        return;
      }
      if (quietFrames < SILENCE_FRAMES) return;
      const finished = utterance;
      utterance = undefined;
      voicedFrames = 0;
      run((signal) => runTurn(finished, signal));
    },
    ...(botTasks
      ? {
          deliverTaskResult(result) {
            if (closed || pendingTask?.id !== result.id) return false;
            pendingResult = result;
            flushTaskResult();
            return true;
          },
          discardTask(id) {
            if (pendingTask?.id !== id) return;
            pendingTask = undefined;
            pendingResult = undefined;
          },
        }
      : {}),
    close,
  };
}

/** @type {import("../../../voice/live-voice-provider.mjs").LiveVoiceProvider} */
export const siliconflowLiveProvider = {
  id: "siliconflow",
  label: "硅基流动 · 千问（可插话）",
  mode: "cascade",
  fields: [
    { id: "apiKey", label: "API Key", type: "password", required: true },
    { id: "model", label: "千问模型 ID", type: "text", default: DEFAULT_CHAT_MODEL },
  ],
  defaultConfig: (env) => ({ apiKey: env.SILICONFLOW_API_KEY }),
  connect: connectSiliconFlowLive,
};
