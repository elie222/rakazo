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
import { CHATGPT_OAUTH_PROVIDER } from "../../../runtime/pi/models/pi-oauth.js";
import {
  CHATGPT_LIVE_VOICES,
  OPENAI_LIVE_VOICES,
  OPENAI_REALTIME_VOICES,
  OPENAI_VOICES,
  openAISpeechVoice,
} from "../../../voice/openai-voices.js";
import {
  readVoiceAudio,
  readVoiceJson,
  requireOk,
  speechUploadName,
  verifyVoiceHttpGet,
  voiceLanguageHint,
  voiceRequestError,
} from "../../../voice/voice-http.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";
import {
  CHATGPT_LIVE_CHOICE,
  openChatGptLiveSession,
  verifyChatGptLiveToken,
} from "./chatgpt-live.js";
import { OPENAI_LIVE_CHOICE, openOpenAILiveSession } from "./openai-live.js";
import { OPENAI_REALTIME_MODEL, openOpenAIRealtimeSession } from "./openai-realtime.js";

const API = "https://api.openai.com/v1";
const TTS_MODEL = "gpt-4o-mini-tts";
const STT_MODEL = "gpt-4o-mini-transcribe";

export class OpenAIVoiceProvider implements VoiceProvider {
  private readonly realtimeModel?: string;

  constructor(options: { realtimeModel?: string } = {}) {
    this.realtimeModel = options.realtimeModel;
  }

  describe(): AdapterDescriptor<VoiceCapabilities> {
    return {
      id: "openai",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { catalog: true, synthesize: true, transcribe: true, realtime: true },
    };
  }

  async verify(apiKey: string, context: AdapterContext): Promise<VoiceVerifyResult> {
    if (this.realtimeModel === CHATGPT_LIVE_CHOICE) {
      return verifyChatGptLiveToken(apiKey);
    }
    return verifyVoiceHttpGet({
      url: `${API}/models`,
      headers: { authorization: `Bearer ${apiKey}` },
      signal: context.signal,
      provider: "OpenAI",
    });
  }

  async listVoices(
    _apiKey: string,
    _context: AdapterContext,
    options?: Parameters<VoiceProvider["listVoices"]>[2],
  ): Promise<VoiceInfo[]> {
    if (options?.realtimeModel === CHATGPT_LIVE_CHOICE) return CHATGPT_LIVE_VOICES;
    if (options?.realtimeModel === OPENAI_LIVE_CHOICE) return OPENAI_LIVE_VOICES;
    return options?.realtime ? OPENAI_REALTIME_VOICES : OPENAI_VOICES;
  }

  async synthesize(request: VoiceSynthesizeRequest, context: AdapterContext): Promise<SpeechClip> {
    const signal = deadlineSignal(60_000, request.signal ?? context.signal);
    const voice = openAISpeechVoice(request.voiceId);
    const res = await fetch(`${API}/audio/speech`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${request.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: request.model || TTS_MODEL,
        voice,
        input: request.text,
        response_format: "mp3",
      }),
      signal,
    });
    await requireOk(res, "OpenAI", "speaking");
    return {
      ...(res.headers.get("x-request-id")
        ? { providerRequestId: res.headers.get("x-request-id")! }
        : {}),
      bytes: await readVoiceAudio(res, signal),
      mimeType: "audio/mpeg",
      ...(voice === request.voiceId ? {} : { voiceId: voice }),
    };
  }

  async transcribe(
    request: VoiceTranscribeRequest,
    context: AdapterContext,
  ): Promise<{ text: string; usage?: VoiceUsage; providerRequestId?: string }> {
    const form = new FormData();
    const model = request.model || STT_MODEL;
    form.set("model", model);
    if (model === "whisper-1") form.set("response_format", "verbose_json");
    const language = voiceLanguageHint(request.language);
    if (language?.length === 2) form.set("language", language);
    form.set(
      "file",
      new Blob([new Uint8Array(request.audio)], { type: request.mimeType || "audio/webm" }),
      speechUploadName(request.mimeType),
    );
    const res = await fetch(`${API}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${request.apiKey}` },
      body: form,
      signal: deadlineSignal(60_000, request.signal ?? context.signal),
    });
    const body = await readVoiceJson(res, { requireValid: res.ok });
    if (!res.ok) throw voiceRequestError(res.status, "OpenAI", "transcribing", body);
    const result = body as {
      text?: unknown;
      duration?: number;
      usage?: {
        type?: string;
        total_tokens?: number;
        seconds?: number;
        input_tokens?: number;
        output_tokens?: number;
        input_token_details?: { audio_tokens?: number; text_tokens?: number };
      };
    } | null;
    const usage = result?.usage;
    const units =
      usage?.type === "tokens" ? usage.total_tokens : (usage?.seconds ?? result?.duration);
    return {
      ...(res.headers.get("x-request-id")
        ? { providerRequestId: res.headers.get("x-request-id")! }
        : {}),
      text: String(result?.text ?? "").trim(),
      ...(typeof units === "number" && Number.isFinite(units) && units >= 0
        ? {
            usage: {
              model,
              unit: usage?.type === "tokens" ? ("tokens" as const) : ("seconds" as const),
              units,
              ...(usage?.input_tokens !== undefined ? { inputTokens: usage.input_tokens } : {}),
              ...(usage?.output_tokens !== undefined ? { outputTokens: usage.output_tokens } : {}),
              ...(usage?.input_token_details?.audio_tokens !== undefined
                ? { inputAudioTokens: usage.input_token_details.audio_tokens }
                : {}),
              ...(usage?.input_token_details?.text_tokens !== undefined
                ? { inputTextTokens: usage.input_token_details.text_tokens }
                : {}),
            },
          }
        : {}),
    };
  }

  openRealtimeSession(
    request: RealtimeVoiceSessionRequest,
    context: AdapterContext,
  ): Promise<RealtimeVoiceSession> {
    if (request.model === CHATGPT_LIVE_CHOICE) return openChatGptLiveSession(request, context);
    return request.model === OPENAI_LIVE_CHOICE
      ? openOpenAILiveSession(request, context)
      : openOpenAIRealtimeSession(request, context);
  }
}

export const openaiVoice: VoiceProviderDefinition = {
  liveRate: {
    model: OPENAI_REALTIME_MODEL,
    microsPerUnit: 1650,
    source: "https://developers.openai.com/api/docs/pricing",
    version: "2026-12-17",
  },
  transcriptionUsageUnit: (model) => (model === "whisper-1" ? "seconds" : undefined),
  catalog: {
    name: "OpenAI",
    description:
      "Live voice, TTS, and Whisper-class transcription. Reuse an OpenAI connection or key.",
    transcribe: true,
    modelConnection: true,
    realtime: true,
    realtimeModels: [
      { id: "gpt-realtime", label: "GPT Realtime" },
      { id: OPENAI_LIVE_CHOICE, label: "GPT Live" },
      {
        id: CHATGPT_LIVE_CHOICE,
        label: "GPT Live (ChatGPT)",
        modelProvider: CHATGPT_OAUTH_PROVIDER,
      },
    ],
  },
  create: (options) => new OpenAIVoiceProvider(options),
};
