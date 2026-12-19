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
const MAX_SPEECH_JSON_BYTES = Math.ceil((MAX_VOICE_AUDIO_BYTES * 4) / 3) + 64;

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
    const language = voiceLanguageHint(options.language);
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
        model: request.model?.trim() || TTS_MODEL,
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
    const audioData = (body as { audio_data?: unknown } | null)?.audio_data;
    // Mistral returns the clip base64-encoded in JSON instead of as raw audio bytes.
    const bytes =
      typeof audioData === "string" && audioData
        ? Uint8Array.from(Buffer.from(audioData, "base64"))
        : undefined;
    if (!bytes?.length) throw new Error("Mistral did not return audio.");
    if (bytes.length > MAX_VOICE_AUDIO_BYTES) {
      throw new ResponseTooLargeError("Voice response is too large.");
    }
    const providerRequestId = res.headers.get("x-request-id") ?? undefined;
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
    const model = request.model?.trim() || STT_MODEL;
    const form = new FormData();
    form.set("model", model);
    const language = voiceLanguageHint(request.language);
    if (language) form.set("language", language);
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
    const providerRequestId = res.headers.get("x-request-id") ?? undefined;
    return {
      text: String(result?.text ?? "").trim(),
      ...(providerRequestId ? { providerRequestId } : {}),
      ...(typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
        ? { usage: { model, unit: "seconds" as const, units: seconds } }
        : {}),
    };
  }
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
  transcriptionUsageUnit: () => "seconds",
  catalog: {
    name: "Mistral",
    description: "Voxtral speech and transcription. Reuse a Mistral connection or key.",
    transcribe: true,
    speechModel: true,
    defaultSpeechModel: TTS_MODEL,
    modelConnection: true,
    freeformVoice: true,
    languages: true,
  },
  create: () => new MistralVoiceProvider(),
};
