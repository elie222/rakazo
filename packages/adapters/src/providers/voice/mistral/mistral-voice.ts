import type {
  AdapterContext,
  AdapterDescriptor,
  SpeechClip,
  VoiceCapabilities,
  VoiceInfo,
  VoiceListOptions,
  VoiceProvider,
  VoiceSynthesizeRequest,
  VoiceTranscribeRequest,
  VoiceUsage,
  VoiceVerifyResult,
} from "@rakazo/adapter-kit";
import { deadlineSignal, MAX_VOICE_AUDIO_BYTES, ResponseTooLargeError } from "@rakazo/core";
import {
  readVoiceJson,
  speechUploadName,
  verifyVoiceHttpGet,
  voiceLanguageHint,
  voiceRequestError,
} from "../../../voice/voice-http.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";

const API = "https://api.mistral.ai";
const PROVIDER = "Mistral";
const TTS_MODEL = "voxtral-mini-tts-3-0";
const STT_MODEL = "voxtral-mini-transcribe-3";
const VOICE_PAGE_SIZE = 100;
/** Bounds the catalog walk so a very large voice library cannot spin forever. */
const VOICE_MAX_PAGES = 10;

/**
 * The `audio_data` JSON of the largest clip the shared audio cap allows, plus its wrapper:
 * a 2,000-character utterance at a high MP3 bitrate far exceeds the 1 MiB JSON cap.
 */
const MAX_SPEECH_BASE64_CHARS = 4 * Math.ceil(MAX_VOICE_AUDIO_BYTES / 3);
const MAX_SPEECH_JSON_BYTES = MAX_SPEECH_BASE64_CHARS + 64;

/** https://docs.mistral.ai/studio/audio/specs-and-limits/languages */
const STT_LANGUAGES = new Set([
  "ar",
  "bn",
  "bg",
  "my",
  "yue",
  "ca",
  "zh",
  "cs",
  "da",
  "nl",
  "en",
  "et",
  "tl",
  "fi",
  "fr",
  "de",
  "el",
  "gu",
  "hi",
  "hu",
  "is",
  "id",
  "it",
  "ja",
  "kn",
  "km",
  "ko",
  "lv",
  "lt",
  "lb",
  "mk",
  "ms",
  "ml",
  "mt",
  "mr",
  "no",
  "or",
  "fa",
  "pl",
  "pt",
  "pa",
  "ro",
  "ru",
  "sr",
  "sk",
  "sl",
  "es",
  "sv",
  "ta",
  "te",
  "th",
  "tr",
  "uk",
  "vi",
]);

// BCP-47 and Mistral use different codes for the same language in STT and voice catalogs.
const STT_LANGUAGE_ALIASES: Record<string, string> = { fil: "tl", nb: "no", nn: "no" };
const VOICE_LANGUAGE_ALIASES: Record<string, string> = { nb: "no", nn: "no", tl: "fil" };

function normalizeLanguage(language: string | undefined, aliases: Record<string, string>) {
  const hint = voiceLanguageHint(language);
  return hint ? (aliases[hint] ?? hint) : undefined;
}

export class MistralVoiceProvider implements VoiceProvider {
  describe(): AdapterDescriptor<VoiceCapabilities> {
    return {
      id: "mistral",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { catalog: true, synthesize: true, transcribe: true, languages: true },
    };
  }

  async verify(apiKey: string, context: AdapterContext): Promise<VoiceVerifyResult> {
    return verifyVoiceHttpGet({
      url: `${API}/v1/models`,
      headers: bearer(apiKey),
      signal: context.signal,
      provider: PROVIDER,
    });
  }

  async listVoices(
    apiKey: string,
    context: AdapterContext,
    options: VoiceListOptions = {},
  ): Promise<VoiceInfo[]> {
    const signal = deadlineSignal(20_000, context.signal);
    const language = normalizeLanguage(options.language, VOICE_LANGUAGE_ALIASES);
    const voices: VoiceInfo[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < VOICE_MAX_PAGES; page++) {
      const params = new URLSearchParams({
        page_size: String(VOICE_PAGE_SIZE),
        type: "all",
      });
      if (pageToken) params.set("page_token", pageToken);
      if (language) params.set("language", language);
      const res = await fetch(`${API}/v2/audio/voices?${params}`, {
        headers: bearer(apiKey),
        signal,
      });
      const body = await readVoiceJson(res, { requireValid: res.ok });
      if (!res.ok) throw voiceRequestError(res.status, PROVIDER, "listing voices", body);
      const record = (body ?? {}) as { data?: unknown; next_page_token?: unknown };
      const entries = Array.isArray(record.data) ? record.data : [];
      for (const entry of entries) {
        const voice = voiceInfo(entry);
        if (!voice || seen.has(voice.id)) continue;
        seen.add(voice.id);
        voices.push(voice);
      }
      const next = typeof record.next_page_token === "string" ? record.next_page_token : "";
      if (!next || next === pageToken) break;
      pageToken = next;
    }
    return voices;
  }

  async synthesize(request: VoiceSynthesizeRequest, context: AdapterContext): Promise<SpeechClip> {
    const signal = deadlineSignal(60_000, request.signal ?? context.signal);
    const res = await fetch(`${API}/v1/audio/speech`, {
      method: "POST",
      headers: { ...bearer(request.apiKey), "content-type": "application/json" },
      body: JSON.stringify({
        // Keep one model until voice availability can be filtered for each model generation.
        model: TTS_MODEL,
        voice_id: request.voiceId,
        input: request.text,
        response_format: "mp3",
      }),
      signal,
    });
    const body = await readVoiceJson(res, {
      requireValid: res.ok,
      maxBytes: res.ok ? MAX_SPEECH_JSON_BYTES : undefined,
    });
    if (!res.ok) throw voiceRequestError(res.status, PROVIDER, "speaking", body);
    const bytes = decodeSpeechAudio((body as { audio_data?: unknown } | null)?.audio_data);
    const providerRequestId = mistralRequestId(res);
    return {
      ...(providerRequestId ? { providerRequestId } : {}),
      bytes,
      mimeType: "audio/mpeg",
    };
  }

  async transcribe(
    request: VoiceTranscribeRequest,
    context: AdapterContext,
  ): Promise<{ text: string; usage?: VoiceUsage; providerRequestId?: string }> {
    const signal = deadlineSignal(60_000, request.signal ?? context.signal);
    const model = STT_MODEL;
    const form = new FormData();
    form.set("model", model);
    const language = normalizeLanguage(request.language, STT_LANGUAGE_ALIASES);
    // An unsupported hint causes a 422; omitting it lets Mistral detect the recording language.
    if (language && STT_LANGUAGES.has(language)) form.set("language", language);
    form.set(
      "file",
      new Blob([new Uint8Array(request.audio)], { type: request.mimeType || "audio/webm" }),
      speechUploadName(request.mimeType),
    );
    const res = await fetch(`${API}/v1/audio/transcriptions`, {
      method: "POST",
      headers: bearer(request.apiKey),
      body: form,
      signal,
    });
    const body = await readVoiceJson(res, { requireValid: res.ok });
    if (!res.ok) throw voiceRequestError(res.status, PROVIDER, "transcribing", body);
    const result = body as {
      text?: unknown;
      usage?: { prompt_audio_seconds?: unknown };
    } | null;
    const seconds = result?.usage?.prompt_audio_seconds;
    const providerRequestId = mistralRequestId(res);
    return {
      text: String(result?.text ?? "").trim(),
      ...(providerRequestId ? { providerRequestId } : {}),
      ...(typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
        ? { usage: { model, unit: "seconds" as const, units: seconds } }
        : {}),
    };
  }
}

function decodeSpeechAudio(audioData: unknown): Uint8Array {
  if (typeof audioData !== "string" || !audioData) {
    throw new Error("Mistral did not return audio.");
  }
  if (audioData.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(audioData)) {
    throw new Error("Mistral returned invalid audio.");
  }
  if (audioData.length > MAX_SPEECH_BASE64_CHARS) {
    throw new ResponseTooLargeError("Voice response is too large.");
  }
  const bytes = Uint8Array.from(Buffer.from(audioData, "base64"));
  if (!bytes.length) throw new Error("Mistral did not return audio.");
  if (bytes.length > MAX_VOICE_AUDIO_BYTES) {
    throw new ResponseTooLargeError("Voice response is too large.");
  }
  return bytes;
}

function mistralRequestId(res: Response): string | undefined {
  for (const header of ["mistral-correlation-id", "x-kong-request-id", "x-request-id"]) {
    const value = res.headers.get(header);
    if (value) return value;
  }
  return undefined;
}

function bearer(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}` };
}

function voiceInfo(entry: unknown): VoiceInfo | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const voice = entry as Record<string, unknown>;
  const id = [voice.slug, voice.id].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (!id) return undefined;
  const name = typeof voice.name === "string" ? voice.name.trim() : "";
  const languages = Array.isArray(voice.languages)
    ? voice.languages.filter((item): item is string => typeof item === "string" && item !== "")
    : [];
  const gender = typeof voice.gender === "string" && voice.gender ? voice.gender : undefined;
  const description = [...languages, gender].filter(Boolean).join(" · ") || undefined;
  return { id, label: name || id, ...(description ? { description } : {}) };
}

export const mistralVoice: VoiceProviderDefinition = {
  synthesisModel: TTS_MODEL,
  transcriptionModel: STT_MODEL,
  transcriptionUsageUnit: () => "seconds",
  catalog: {
    name: "Mistral",
    description: "Voxtral 3 speech and transcription. Reuse a Mistral connection or key.",
    transcribe: true,
    modelConnection: true,
    freeformVoice: true,
    languages: true,
  },
  create: () => new MistralVoiceProvider(),
};
