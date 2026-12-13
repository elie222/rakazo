import type {
  AdapterContext,
  RealtimeAudioFormat,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import WebSocket from "ws";
import { VoiceProviderUnavailableError, voiceRequestError } from "./voice-http.js";

const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

interface ServerEvent {
  type?: string;
  delta?: string;
  transcript?: string;
  error?: { type?: string; code?: string; message?: string };
  response?: {
    output?: { type?: string; call_id?: string; name?: string; arguments?: string }[];
  };
}

interface OpenAiStyleRealtimeConfig {
  providerName: string;
  url: URL;
  apiKey: string;
  sessionUpdate: Record<string, unknown>;
  onEvent: (event: RealtimeVoiceEvent) => void;
  signal?: AbortSignal;
}

/** Wire format descriptor for OpenAI/xAI Realtime `session.update` audio blocks. */
export function realtimeAudioFormatSpec(
  format: RealtimeAudioFormat = "pcmu_8k",
): { type: "audio/pcmu" } | { type: "audio/pcm"; rate: 24000 } {
  return format === "pcm16_24k" ? { type: "audio/pcm", rate: 24000 } : { type: "audio/pcmu" };
}

/**
 * Opens an OpenAI-protocol realtime WebSocket session (used by OpenAI and xAI).
 * Resolves once the server acknowledges `session.update` with `session.updated`.
 */
export function openOpenAiStyleRealtimeSession(
  config: OpenAiStyleRealtimeConfig,
  context: AdapterContext,
): Promise<RealtimeVoiceSession> {
  const log = getLogger();
  const signals = [config.signal, context.signal].filter((s): s is AbortSignal => !!s);
  if (signals.some((s) => s.aborted)) {
    return Promise.reject(new VoiceProviderUnavailableError("The call was cancelled."));
  }

  const ws = new WebSocket(config.url, {
    headers: { authorization: `Bearer ${config.apiKey}` },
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
  const emit = (event: RealtimeVoiceEvent) => config.onEvent(event);
  const onAbort = () => {
    closedOnPurpose = true;
    ws.close(1000);
  };
  for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });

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
      reject(voiceRequestError(res.statusCode ?? 0, config.providerName, "starting a call", null));
      res.resume();
      req.destroy();
    });

    ws.on("open", () => {
      send({ type: "session.update", session: config.sessionUpdate });
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let event: ServerEvent;
      try {
        event = JSON.parse(data.toString()) as ServerEvent;
      } catch {
        log.warn(`${config.providerName} realtime sent an unreadable event`);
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
          log.warn(`${config.providerName} realtime error`, { errorType: type, errorCode: code });
          if (!opened) {
            lastError = message || code || "The voice service refused the call.";
            ws.close(1000);
          }
          return;
        }
      }
    });

    ws.on("error", (error) => {
      log.warn(`${config.providerName} realtime socket error`, { error });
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
