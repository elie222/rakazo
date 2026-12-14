import type { RealtimeVoiceSessionRequest } from "@rakazo/adapter-kit";
import { realtimeAudioFormatSpec } from "./realtime-ws.js";
import { voiceLanguageHint } from "./voice-http.js";

const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";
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

export function gptRealtimeSessionUpdate(request: RealtimeVoiceSessionRequest) {
  const language = voiceLanguageHint(request.language);
  const voice =
    request.voiceId && REALTIME_VOICES.has(request.voiceId) ? request.voiceId : DEFAULT_VOICE;
  const format = realtimeAudioFormatSpec(request.audioFormat);

  return {
    type: "realtime",
    instructions: request.instructions,
    output_modalities: ["audio"],
    audio: {
      input: {
        format,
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
      output: { format, voice },
    },
    tools: request.tools.map((tool) => ({ type: "function", ...tool })),
    tool_choice: "auto",
  };
}
