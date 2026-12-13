import type {
  AdapterContext,
  AdapterDescriptor,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
  SpeechClip,
  VoiceCapabilities,
  VoiceInfo,
  VoiceProvider,
  VoiceSynthesizeRequest,
  VoiceTranscribeRequest,
  VoiceUsage,
  VoiceVerifyResult,
} from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import { parsePcmContentType, pcmToWav } from "../../../voice/pcm-wav.js";
import {
  readVoiceJson,
  requireOk,
  verifyVoiceHttpGet,
  voiceLanguageHint,
  voiceRequestError,
} from "../../../voice/voice-http.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";
import { openGoogleRealtimeSession } from "./google-realtime.js";

const GOOGLE_VOICE_PROVIDER_ID = "google";
const API = "https://generativelanguage.googleapis.com/v1beta";
const TTS_MODEL = "gemini-2.5-flash-preview-tts";
const STT_MODEL = "gemini-2.5-flash";
const PROVIDER = "Google Gemini";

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
  candidates?: {
    content?: {
      parts?: {
        text?: string;
        inlineData?: { mimeType?: string; data?: string };
      }[];
    };
  }[];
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
    const body = (await readVoiceJson(res, { requireValid: res.ok })) as GenerateContentResponse;
    await requireOk(res, PROVIDER, "speaking");
    const inline = body?.candidates?.[0]?.content?.parts?.find(
      (part) => part.inlineData?.data,
    )?.inlineData;
    if (!inline?.data) {
      throw voiceRequestError(502, PROVIDER, "speaking", body);
    }
    const raw = Uint8Array.from(Buffer.from(inline.data, "base64"));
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
    const prompt = language
      ? `Transcribe the audio verbatim in ${language}. Return only the transcript.`
      : "Transcribe the audio verbatim. Return only the transcript.";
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
    const body = (await readVoiceJson(res, { requireValid: res.ok })) as GenerateContentResponse;
    if (!res.ok) throw voiceRequestError(res.status, PROVIDER, "transcribing", body);
    const text =
      body?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? "")
        .join("")
        .trim() ?? "";
    return { text };
  }

  openRealtimeSession(
    request: RealtimeVoiceSessionRequest,
    context: AdapterContext,
  ): Promise<RealtimeVoiceSession> {
    return openGoogleRealtimeSession(request, context);
  }
}

export const googleVoice: VoiceProviderDefinition = {
  catalog: {
    name: "Google Gemini",
    description: "Gemini Live voice, TTS, and transcription. Reuse a Google connection or key.",
    transcribe: true,
    modelConnection: true,
    realtime: true,
  },
  create: () => new GoogleVoiceProvider(),
};
