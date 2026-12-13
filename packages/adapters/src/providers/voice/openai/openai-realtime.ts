import type {
  AdapterContext,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import WebSocket from "ws";
import {
  VoiceProviderUnavailableError,
  voiceLanguageHint,
  voiceRequestError,
} from "../../../voice/voice-http.js";

export const OPENAI_REALTIME_MODEL = "gpt-realtime-2.1";
const REALTIME_URL = "wss://api.openai.com/v1/realtime";
const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";
const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_VOICE = "marin";
/** Voices the realtime models speak; the speech endpoint has a few more. */
const REALTIME_VOICES = new Set([
  "alloy",
  "ash",
  "ballad",
  "cedar",
  "coral",
  "echo",
  "marin",
  "sage",
  "shimmer",
  "verse",
]);

interface ServerEvent {
  type?: string;
  delta?: string;
  transcript?: string;
  error?: { type?: string; code?: string; message?: string };
  response?: {
    output?: { type?: string; call_id?: string; name?: string; arguments?: string }[];
  };
}

/** Opens an OpenAI Realtime session that speaks and hears G.711 μ-law, for a phone line. */
export function openOpenAIRealtimeSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  /** Tests point this at a local server. */
  options: { url?: string } = {},
): Promise<RealtimeVoiceSession> {
  const model = request.model || OPENAI_REALTIME_MODEL;
  const url = new URL(options.url ?? REALTIME_URL);
  url.searchParams.set("model", model);
  const log = getLogger();
  const signals = [request.signal, context.signal].filter((s): s is AbortSignal => !!s);
  if (signals.some((s) => s.aborted)) {
    return Promise.reject(new VoiceProviderUnavailableError("The call was cancelled."));
  }

  const ws = new WebSocket(url, {
    headers: { authorization: `Bearer ${request.apiKey}` },
    maxPayload: MAX_MESSAGE_BYTES,
    handshakeTimeout: OPEN_TIMEOUT_MS,
    followRedirects: false,
    perMessageDeflate: false,
  });
  let opened = false;
  let closedOnPurpose = false;
  let closeReported = false;
  let lastError: string | undefined;

  const send = (event: Record<string, unknown>) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  };
  const emit = (event: RealtimeVoiceEvent) => request.onEvent(event);
  const onAbort = () => {
    closedOnPurpose = true;
    ws.close(1000);
  };
  for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });

  const language = voiceLanguageHint(request.language);
  const voice =
    request.voiceId && REALTIME_VOICES.has(request.voiceId) ? request.voiceId : DEFAULT_VOICE;

  const session: RealtimeVoiceSession = {
    appendAudio: (audio) => send({ type: "input_audio_buffer.append", audio }),
    instruct: (text) => {
      send({
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
      });
      send({ type: "response.create" });
    },
    toolResult: (callId, output, respond) => {
      send({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: callId, output },
      });
      if (respond) send({ type: "response.create" });
    },
    close: async () => {
      closedOnPurpose = true;
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      ws.close(1000);
      const timer = setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS);
      await closed;
      clearTimeout(timer);
    },
  };

  return new Promise<RealtimeVoiceSession>((resolve, reject) => {
    const openTimer = setTimeout(() => {
      lastError = "The voice service did not start the call in time.";
      ws.terminate();
    }, OPEN_TIMEOUT_MS);

    ws.on("unexpected-response", (req, res) => {
      lastError = `handshake ${res.statusCode ?? 0}`;
      clearTimeout(openTimer);
      reject(voiceRequestError(res.statusCode ?? 0, "OpenAI", "starting a call", null));
      res.resume();
      req.destroy();
    });

    ws.on("open", () => {
      send({
        type: "session.update",
        session: {
          type: "realtime",
          model,
          instructions: request.instructions,
          output_modalities: ["audio"],
          audio: {
            input: {
              format: { type: "audio/pcmu" },
              transcription: {
                model: TRANSCRIPTION_MODEL,
                ...(language?.length === 2 ? { language } : {}),
              },
              turn_detection: {
                type: "semantic_vad",
                create_response: true,
                interrupt_response: true,
              },
            },
            output: { format: { type: "audio/pcmu" }, voice },
          },
          tools: request.tools.map((tool) => ({ type: "function", ...tool })),
          tool_choice: "auto",
        },
      });
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let event: ServerEvent;
      try {
        event = JSON.parse(data.toString()) as ServerEvent;
      } catch {
        log.warn("OpenAI realtime sent an unreadable event");
        return;
      }
      switch (event.type) {
        case "session.updated":
          if (!opened) {
            opened = true;
            clearTimeout(openTimer);
            resolve(session);
          }
          return;
        case "response.output_audio.delta":
        case "response.audio.delta":
          if (event.delta) emit({ type: "audio", payload: event.delta });
          return;
        case "input_audio_buffer.speech_started":
          emit({ type: "speech_started" });
          return;
        case "response.output_audio_transcript.done":
        case "response.audio_transcript.done": {
          const text = event.transcript?.trim();
          if (text) emit({ type: "transcript", speaker: "agent", text });
          return;
        }
        case "conversation.item.input_audio_transcription.completed": {
          const text = event.transcript?.trim();
          if (text) emit({ type: "transcript", speaker: "party", text });
          return;
        }
        case "response.done":
          for (const item of event.response?.output ?? []) {
            if (item.type !== "function_call" || !item.call_id || !item.name) continue;
            emit({
              type: "tool_call",
              callId: item.call_id,
              name: item.name,
              arguments: item.arguments ?? "{}",
            });
          }
          return;
        case "error": {
          const { type, code, message } = event.error ?? {};
          log.warn("OpenAI realtime error", { errorType: type, errorCode: code });
          if (!opened) {
            lastError = message || code || "The voice service refused the call.";
            ws.close(1000);
          }
          return;
        }
      }
    });

    ws.on("error", (error) => {
      log.warn("OpenAI realtime socket error", { error });
      lastError ??= error.message;
    });

    ws.on("close", (code) => {
      clearTimeout(openTimer);
      for (const signal of signals) signal.removeEventListener("abort", onAbort);
      if (!opened) {
        reject(
          new VoiceProviderUnavailableError(undefined, {
            cause: new Error(lastError ?? `closed ${code}`),
          }),
        );
        return;
      }
      if (closeReported) return;
      closeReported = true;
      emit(
        closedOnPurpose
          ? { type: "closed" }
          : { type: "closed", error: lastError ?? `The voice service hung up (${code}).` },
      );
    });
  });
}
