import type {
  AdapterContext,
  RealtimeAudioFormat,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import WebSocket from "ws";
import { VoiceProviderUnavailableError, voiceRequestError } from "../../../voice/voice-http.js";
import { pcm16ToUlaw, resamplePcm16, ulawToPcm16 } from "./google-audio.js";

export const GOOGLE_REALTIME_MODEL = "models/gemini-2.5-flash-native-audio-preview-12-2025";
const REALTIME_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_VOICE = "Aoede";
const GEMINI_INPUT_RATE = 16_000;
const GEMINI_OUTPUT_RATE = 24_000;

interface GeminiLiveServerMessage {
  setupComplete?: Record<string, unknown>;
  serverContent?: {
    interrupted?: boolean;
    turnComplete?: boolean;
    generationComplete?: boolean;
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    modelTurn?: {
      parts?: {
        inlineData?: { mimeType?: string; data?: string };
        text?: string;
      }[];
    };
  };
  toolCall?: {
    functionCalls?: {
      id?: string;
      name?: string;
      args?: Record<string, unknown>;
    }[];
  };
  error?: { code?: number; message?: string; status?: string };
}

function encodeInboundForGemini(payload: string, format: RealtimeAudioFormat): string {
  const bytes = Buffer.from(payload, "base64");
  const pcm16k =
    format === "pcm16_24k"
      ? resamplePcm16(bytes, GEMINI_OUTPUT_RATE, GEMINI_INPUT_RATE)
      : resamplePcm16(ulawToPcm16(bytes), 8_000, GEMINI_INPUT_RATE);
  return Buffer.from(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength).toString("base64");
}

function encodeOutboundFromGemini(payload: string, format: RealtimeAudioFormat): string {
  if (format === "pcm16_24k") return payload;
  const bytes = Buffer.from(payload, "base64");
  const ulaw = pcm16ToUlaw(resamplePcm16(bytes, GEMINI_OUTPUT_RATE, 8_000));
  return Buffer.from(ulaw.buffer, ulaw.byteOffset, ulaw.byteLength).toString("base64");
}

function normalizeModelName(model: string): string {
  return model.startsWith("models/") ? model : `models/${model}`;
}

/** Opens a Google Gemini Live (`BidiGenerateContent`) bidirectional audio session. */
export function openGoogleRealtimeSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  /** Tests point this at a local server. */
  options: { url?: string } = {},
): Promise<RealtimeVoiceSession> {
  const model = normalizeModelName(request.model || GOOGLE_REALTIME_MODEL);
  const url = new URL(options.url ?? REALTIME_URL);
  const format: RealtimeAudioFormat = request.audioFormat ?? "pcmu_8k";
  const log = getLogger();
  const signals = [request.signal, context.signal].filter((s): s is AbortSignal => !!s);
  if (signals.some((s) => s.aborted)) {
    return Promise.reject(new VoiceProviderUnavailableError("The call was cancelled."));
  }

  const ws = new WebSocket(url, {
    headers: { "x-goog-api-key": request.apiKey },
    maxPayload: MAX_MESSAGE_BYTES,
    handshakeTimeout: OPEN_TIMEOUT_MS,
    followRedirects: false,
    perMessageDeflate: false,
  });
  let opened = false;
  let closedOnPurpose = false;
  let closeReported = false;
  let lastError: string | undefined;
  let partyTranscript = "";
  let agentTranscript = "";

  const send = (payload: Record<string, unknown>) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };
  const emit = (event: RealtimeVoiceEvent) => request.onEvent(event);
  const flushTranscript = (speaker: "party" | "agent") => {
    const text = (speaker === "party" ? partyTranscript : agentTranscript).trim();
    if (speaker === "party") partyTranscript = "";
    else agentTranscript = "";
    if (text) emit({ type: "transcript", speaker, text });
  };
  const onAbort = () => {
    closedOnPurpose = true;
    ws.close(1000);
  };
  for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });

  const voiceName = request.voiceId?.trim() || DEFAULT_VOICE;
  const toolNameByCallId = new Map<string, string>();

  const session: RealtimeVoiceSession = {
    appendAudio: (payload) => {
      send({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}`,
              data: encodeInboundForGemini(payload, format),
            },
          ],
        },
      });
    },
    instruct: (text) => {
      send({
        clientContent: {
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        },
      });
    },
    toolResult: (callId, output) => {
      const name = toolNameByCallId.get(callId) ?? "";
      toolNameByCallId.delete(callId);
      send({
        toolResponse: {
          functionResponses: [
            {
              id: callId,
              name,
              response: { output },
            },
          ],
        },
      });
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
      reject(voiceRequestError(res.statusCode ?? 0, "Google Gemini", "starting a call", null));
      res.resume();
      req.destroy();
    });

    ws.on("open", () => {
      const setup: Record<string, unknown> = {
        model,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
        },
        systemInstruction: {
          parts: [{ text: request.instructions }],
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      };
      if (request.tools.length > 0) {
        setup.tools = [
          {
            functionDeclarations: request.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            })),
          },
        ];
      }
      send({ setup });
    });

    ws.on("message", (data) => {
      let msg: GeminiLiveServerMessage;
      try {
        msg = JSON.parse(data.toString()) as GeminiLiveServerMessage;
      } catch {
        log.warn("Google Gemini realtime sent an unreadable event");
        return;
      }

      if (msg.setupComplete !== undefined) {
        if (!opened) {
          opened = true;
          clearTimeout(openTimer);
          resolve(session);
        }
        return;
      }

      if (msg.error) {
        log.warn("Google Gemini realtime error", {
          code: msg.error.code,
          status: msg.error.status,
        });
        if (!opened) {
          lastError =
            msg.error.message || msg.error.status || "The voice service refused the call.";
          ws.close(1000);
        }
        return;
      }

      if (msg.toolCall?.functionCalls) {
        flushTranscript("party");
        for (const call of msg.toolCall.functionCalls) {
          if (!call.id || !call.name) continue;
          toolNameByCallId.set(call.id, call.name);
          emit({
            type: "tool_call",
            callId: call.id,
            name: call.name,
            arguments: JSON.stringify(call.args ?? {}),
          });
        }
      }

      const content = msg.serverContent;
      if (!content) return;

      if (content.interrupted) {
        flushTranscript("agent");
        emit({ type: "speech_started" });
      }
      if (content.inputTranscription?.text) {
        partyTranscript += content.inputTranscription.text;
      }
      if (content.outputTranscription?.text) {
        flushTranscript("party");
        agentTranscript += content.outputTranscription.text;
      }
      for (const part of content.modelTurn?.parts ?? []) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
          flushTranscript("party");
          emit({
            type: "audio",
            payload: encodeOutboundFromGemini(part.inlineData.data, format),
          });
        }
      }
      if (content.turnComplete || content.generationComplete) {
        flushTranscript("party");
        flushTranscript("agent");
      }
    });

    ws.on("error", (error) => {
      log.warn("Google Gemini realtime socket error", { error });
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
      flushTranscript("party");
      flushTranscript("agent");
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
