import type { VoiceInfo } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { deadlineSignal, MAX_VOICE_AUDIO_BYTES } from "@rakazo/core";
import {
  MAX_VOICE_JSON_BYTES,
  readVoiceJson,
  voiceRequestError,
  voiceUnreachable,
} from "../../../voice/voice-http.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";

const models = [
  { id: "speech-2.8-hd", label: "Speech 2.8 HD" },
  { id: "speech-2.8-turbo", label: "Speech 2.8 Turbo" },
];
const regions = {
  minimax: { host: "api.minimax.io", label: "Global" },
  "minimax-cn": { host: "api.minimax.cn", label: "Mainland China" },
};

// MiniMax also reports failures inside successful HTTP responses.
const statuses = new Map([
  [1002, 429],
  [1004, 401],
  [1008, 402],
  [2049, 401],
]);

export function minimaxVoice(id: keyof typeof regions): VoiceProviderDefinition {
  const { host, label } = regions[id];
  const name = `MiniMax (${label})`;
  async function post(
    path: "get_voice" | "t2a_v2",
    apiKey: string,
    params: object,
    signal: AbortSignal,
  ) {
    const speech = path === "t2a_v2";
    const res = await fetch(`https://${host}/v1/${path}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: deadlineSignal(speech ? 60_000 : 20_000, signal),
    });
    const body = (await readVoiceJson(res, {
      requireValid: res.ok,
      maxBytes: MAX_VOICE_JSON_BYTES + (speech && res.ok ? 2 * MAX_VOICE_AUDIO_BYTES : 0),
    })) as {
      base_resp?: { status_code?: number };
      system_voice?: unknown;
      data?: { audio?: unknown };
    } | null;
    const code = body?.base_resp?.status_code;
    if (!res.ok || !body || code !== 0) {
      const status = res.ok ? (code === undefined ? 502 : (statuses.get(code) ?? 400)) : res.status;
      throw voiceRequestError(status, name, speech ? "speaking" : "listing voices", null);
    }
    return body;
  }

  async function systemVoices(apiKey: string, signal: AbortSignal) {
    const { system_voice } = await post("get_voice", apiKey, { voice_type: "system" }, signal);
    if (!Array.isArray(system_voice)) throw new Error("Invalid voice list.");
    const voices = new Map<string, VoiceInfo>();
    for (const item of system_voice) {
      if (
        typeof item?.voice_id === "string" &&
        item.voice_id.trim() &&
        typeof item.voice_name === "string" &&
        item.voice_name.trim()
      ) {
        voices.set(item.voice_id, { id: item.voice_id, label: item.voice_name });
      }
    }
    return [...voices.values()];
  }

  return {
    catalog: {
      name,
      region: { group: "MiniMax", label },
      description: "Speech synthesis with system voices.",
      transcribe: false,
      speechModel: true,
      speechModels: true,
      defaultSpeechModel: models[0]!.id,
    },
    create: () => ({
      describe: () => ({
        id,
        contractVersion: "1",
        adapterVersion: "0.1.0",
        capabilities: { catalog: true, synthesize: true, transcribe: false },
      }),
      async verify(apiKey, context) {
        try {
          await systemVoices(apiKey, context.signal);
          return { ok: true };
        } catch (error) {
          return error instanceof VoiceAccountError
            ? { ok: false, message: error.message, code: error.code }
            : { ok: false, message: voiceUnreachable(name) };
        }
      },
      async listModels() {
        return models;
      },
      listVoices: (apiKey, context) => systemVoices(apiKey, context.signal),
      async synthesize(request, context) {
        const { data } = await post(
          "t2a_v2",
          request.apiKey,
          {
            model: request.model || models[0]!.id,
            text: request.text,
            stream: false,
            output_format: "hex",
            voice_setting: { voice_id: request.voiceId },
            audio_setting: { format: "mp3" },
          },
          request.signal ?? context.signal,
        );
        const audio = data?.audio;
        if (
          typeof audio !== "string" ||
          !audio.length ||
          audio.length > 2 * MAX_VOICE_AUDIO_BYTES ||
          audio.length % 2 ||
          /[^a-f0-9]/i.test(audio)
        )
          throw new Error("Invalid MiniMax audio.");
        return { bytes: Buffer.from(audio, "hex"), mimeType: "audio/mpeg" };
      },
    }),
  };
}
