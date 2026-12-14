import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { gptRealtimeSessionUpdate } from "../../../voice/gpt-realtime.js";
import { openOpenAiStyleRealtimeSession } from "../../../voice/realtime-ws.js";

export const OPENAI_REALTIME_MODEL = "gpt-realtime-2.1";
const REALTIME_URL = "wss://api.openai.com/v1/realtime";

/** Opens an OpenAI Realtime session (G.711 μ-law 8 kHz for phone lines, or PCM16 24 kHz in-app). */
export function openOpenAIRealtimeSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  /** Tests point this at a local server. */
  options: { url?: string } = {},
): Promise<RealtimeVoiceSession> {
  const model = request.model || OPENAI_REALTIME_MODEL;
  const url = new URL(options.url ?? REALTIME_URL);
  url.searchParams.set("model", model);
  return openOpenAiStyleRealtimeSession(
    {
      providerName: "OpenAI",
      url,
      apiKey: request.apiKey,
      onEvent: request.onEvent,
      signal: request.signal,
      sessionUpdate: {
        ...gptRealtimeSessionUpdate(request),
        model,
      },
    },
    context,
  );
}
