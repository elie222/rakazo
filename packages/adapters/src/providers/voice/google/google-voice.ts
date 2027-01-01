import type {
  AdapterContext,
  AdapterDescriptor,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
  SpeechClip,
  VoiceCapabilities,
  VoiceInfo,
  VoiceModelInfo,
  VoiceProvider,
  VoiceSynthesizeRequest,
  VoiceTranscribeRequest,
  VoiceUsage,
  VoiceVerifyResult,
} from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import { parsePcmContentType, pcmToWav } from "../../../voice/pcm-wav.js";
import {
  MAX_VOICE_AUDIO_JSON_BYTES,
  readVoiceJson,
  VoiceProviderRefusedError,
  VoiceProviderUnavailableError,
  verifyVoiceHttpGet,
  voiceLanguageHint,
  voiceRequestError,
} from "../../../voice/voice-http.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";
import { DUPLEX_MODEL } from "./google-duplex.js";
import { GOOGLE_REALTIME_MODEL, openGoogleRealtimeSession } from "./google-realtime.js";
import { googleTranscribePrompt } from "./google-voice.prompt.js";

const GOOGLE_VOICE_PROVIDER_ID = "google";
const API = "https://generativelanguage.googleapis.com/v1beta";
const TTS_MODEL = "gemini-3.1-flash-tts-preview";
const STT_MODEL = "gemini-3.5-flash-lite";
const PROVIDER = "Google Gemini";
const MODEL_LIST_PAGES = 5;
const TTS_MODEL_NAME = /(?:^|[-_/])tts(?:$|[-_/])/i;

const GOOGLE_VOICES: VoiceInfo[] = [
  { id: "Aoede", label: "Aoede", description: "Breezy" },
  { id: "Charon", label: "Charon", description: "Informative" },
  { id: "Fenrir", label: "Fenrir", description: "Excitable" },
  { id: "Kore", label: "Kore", description: "Firm" },
  { id: "Leda", label: "Leda", description: "Youthful" },
  { id: "Orus", label: "Orus", description: "Firm" },
  { id: "Puck", label: "Puck", description: "Upbeat" },
  { id: "Zephyr", label: "Zephyr", description: "Bright" },
];

interface GenerateContentResponse {
  responseId?: string;
  usageMetadata?: {
    promptTokensDetails?: { modality?: string; tokenCount?: number }[];
  };
  promptFeedback?: { blockReason?: string };
  candidates?: {
    finishReason?: string;
    content?: {
      parts?: {
        text?: string;
        inlineData?: { mimeType?: string; data?: string };
      }[];
    };
  }[];
}

// https://ai.google.dev/gemini-api/docs/audio#technical-specifications
const AUDIO_TOKENS_PER_SECOND = 32;

function transcriptionUsage(
  body: GenerateContentResponse | null,
  model: string,
): VoiceUsage | undefined {
  const details = body?.usageMetadata?.promptTokensDetails;
  if (!Array.isArray(details)) return undefined;
  // The prompt also includes instructions. Only the audio count measures the clip.
  const audio = details.filter((entry) => entry?.modality === "AUDIO");
  const tokens = audio[0]?.tokenCount;
  if (
    audio.length !== 1 ||
    typeof tokens !== "number" ||
    !Number.isSafeInteger(tokens) ||
    tokens <= 0
  )
    return undefined;
  return {
    model,
    unit: "seconds",
    units: tokens / AUDIO_TOKENS_PER_SECOND,
    inputAudioTokens: tokens,
  };
}

async function readGeneration(res: Response, operation: string, maxBytes?: number) {
  const body = await readVoiceJson(res, { requireValid: res.ok, maxBytes });
  if (res.ok) return body as GenerateContentResponse;
  // A quota rejection may link to billing even when the limit is temporary.
  if (res.status === 429) {
    const status = (body as { error?: { status?: unknown } } | null)?.error?.status;
    throw new VoiceProviderRefusedError(
      "Voice rate limit reached.",
      res.status,
      status === "RESOURCE_EXHAUSTED" ? status : undefined,
    );
  }
  throw voiceRequestError(res.status, PROVIDER, operation, body);
}

function isRiffWave(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  );
}

export class GoogleVoiceProvider implements VoiceProvider {
  describe(): AdapterDescriptor<VoiceCapabilities> {
    return {
      id: GOOGLE_VOICE_PROVIDER_ID,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { catalog: true, synthesize: true, transcribe: true, realtime: true },
    };
  }

  async verify(apiKey: string, context: AdapterContext): Promise<VoiceVerifyResult> {
    return verifyVoiceHttpGet({
      url: `${API}/models`,
      headers: { "x-goog-api-key": apiKey },
      signal: context.signal,
      provider: PROVIDER,
    });
  }

  async listModels(apiKey: string, context: AdapterContext): Promise<VoiceModelInfo[]> {
    const signal = deadlineSignal(20_000, context.signal);
    const seen = new Set<string>();
    const models: VoiceModelInfo[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MODEL_LIST_PAGES; page++) {
      const params = new URLSearchParams({ pageSize: "1000" });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await fetch(`${API}/models?${params}`, {
        headers: { "x-goog-api-key": apiKey },
        signal,
      });
      const body = await readVoiceJson(res, { requireValid: res.ok });
      if (!res.ok) throw voiceRequestError(res.status, PROVIDER, "listing models", body);
      const listed = (body as { models?: unknown } | null)?.models;
      if (Array.isArray(listed)) {
        for (const entry of listed) {
          if (!entry || typeof entry !== "object") continue;
          const { name, displayName, supportedGenerationMethods } = entry as Record<
            string,
            unknown
          >;
          if (typeof name !== "string" || !name.trim()) continue;
          if (
            Array.isArray(supportedGenerationMethods) &&
            !supportedGenerationMethods.includes("generateContent")
          ) {
            continue;
          }
          const trimmed = name.trim();
          const id = trimmed.startsWith("models/") ? trimmed.slice("models/".length) : trimmed;
          if (!id || !TTS_MODEL_NAME.test(id) || seen.has(id)) continue;
          seen.add(id);
          models.push({
            id,
            label: typeof displayName === "string" && displayName.trim() ? displayName.trim() : id,
          });
        }
      }
      const next = (body as { nextPageToken?: unknown } | null)?.nextPageToken;
      if (typeof next !== "string" || !next) break;
      pageToken = next;
    }
    return models.sort((a, b) => a.label.localeCompare(b.label));
  }

  async listVoices(_apiKey: string, _context: AdapterContext): Promise<VoiceInfo[]> {
    return GOOGLE_VOICES;
  }

  async synthesize(request: VoiceSynthesizeRequest, context: AdapterContext): Promise<SpeechClip> {
    const model = request.model || TTS_MODEL;
    const signal = deadlineSignal(60_000, request.signal ?? context.signal);
    const res = await fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: {
        "x-goog-api-key": request.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: request.text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: request.voiceId || "Aoede" },
            },
          },
        },
      }),
      signal,
    });
    const body = await readGeneration(res, "speaking", MAX_VOICE_AUDIO_JSON_BYTES);
    const inline = body?.candidates?.[0]?.content?.parts?.find(
      (part) => part.inlineData?.data,
    )?.inlineData;
    if (!inline?.data) {
      const blocked =
        body?.promptFeedback?.blockReason || body?.candidates?.[0]?.finishReason === "SAFETY";
      throw new VoiceProviderUnavailableError(undefined, {
        providerStatus: res.status,
        failureReason: blocked ? "blocked" : "missing_audio",
      });
    }
    const raw = typeof inline.data === "string" ? Buffer.from(inline.data, "base64") : undefined;
    if (!raw?.length) {
      throw new VoiceProviderUnavailableError(undefined, {
        providerStatus: res.status,
        failureReason: "invalid_audio",
      });
    }
    // Gemini 3.8+ TTS returns complete RIFF/WAVE files (including trailing C2PA metadata chunks);
    // wrapping them in another WAV header plays those metadata bytes as static.
    if (isRiffWave(raw)) {
      return {
        bytes: raw,
        mimeType: "audio/wav",
      };
    }
    const pcmFormat = parsePcmContentType(inline.mimeType ?? null) ?? {
      sampleRate: 24_000,
      channels: 1,
    };
    return {
      bytes: pcmToWav(raw, pcmFormat),
      mimeType: "audio/wav",
    };
  }

  async transcribe(
    request: VoiceTranscribeRequest,
    context: AdapterContext,
  ): Promise<{ text: string; usage?: VoiceUsage; providerRequestId?: string }> {
    const model = request.model || STT_MODEL;
    const language = voiceLanguageHint(request.language);
    const prompt = googleTranscribePrompt(language);
    const res = await fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: {
        "x-goog-api-key": request.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: request.mimeType || "audio/webm",
                  data: Buffer.from(request.audio).toString("base64"),
                },
              },
            ],
          },
        ],
      }),
      signal: deadlineSignal(60_000, request.signal ?? context.signal),
    });
    const body = await readGeneration(res, "transcribing");
    const text =
      body?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? "")
        .join("")
        .trim() ?? "";
    const usage = transcriptionUsage(body, model);
    return {
      text,
      ...(usage ? { usage } : {}),
      ...(typeof body?.responseId === "string" && body.responseId
        ? { providerRequestId: body.responseId }
        : {}),
    };
  }

  openRealtimeSession(
    request: RealtimeVoiceSessionRequest,
    context: AdapterContext,
  ): Promise<RealtimeVoiceSession> {
    return openGoogleRealtimeSession(request, context);
  }
}

export const googleVoice: VoiceProviderDefinition = {
  customRealtime: true,
  validateConnection({ realtimeModel }) {
    if (realtimeModel && !googleVoice.catalog.realtimeModels?.some((m) => m.id === realtimeModel))
      throw new Error("Unknown Gemini Live model");
  },
  liveRate: {
    model: GOOGLE_REALTIME_MODEL,
    microsPerUnit: 400,
    source: "https://ai.google.dev/gemini-api/docs/pricing",
    version: "2026-12-17",
  },
  catalog: {
    name: "Google Gemini",
    description: "Gemini Live voice, TTS, and transcription. Reuse a Google connection or key.",
    transcribe: true,
    speechModel: true,
    speechModels: true,
    defaultSpeechModel: TTS_MODEL,
    modelConnection: true,
    realtime: true,
    realtimeModels: [
      { id: GOOGLE_REALTIME_MODEL.slice("models/".length), label: "Gemini 2.5 Flash Native Audio" },
      { id: "gemini-4-live", label: "Gemini 4 Live" },
      { id: "gemini-3.8-live", label: "Gemini 3.8 Live" },
      { id: "gemini-live-1", label: "Gemini Live 1" },
      { id: DUPLEX_MODEL, label: "Gemini Live Duplex 1" },
    ],
  },
  create: () => new GoogleVoiceProvider(),
};
