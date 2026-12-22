import type {
  AdapterContext,
  AdapterDescriptor,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
  SpeechClip,
  VoiceCapabilities,
  VoiceInfo,
  VoiceProvider,
  VoiceVerifyResult,
} from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import { subscriptionNames } from "../../../models/model-provider-registry.js";
import { CHATGPT_OAUTH_PROVIDER } from "../../../runtime/pi/models/pi-oauth.js";
import { CHATGPT_LIVE_VOICES } from "../../../voice/openai-voices.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";
import {
  CHATGPT_LIVE_MODELS,
  chatGptAccountId,
  openChatGptLiveSession,
  signInRefused,
} from "./chatgpt-live.js";

/** Live calls on a ChatGPT plan. The plan covers no speech or transcription endpoint. */
export class ChatGptVoiceProvider implements VoiceProvider {
  describe(): AdapterDescriptor<VoiceCapabilities> {
    return {
      id: "chatgpt",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { catalog: true, synthesize: false, transcribe: false, realtime: true },
    };
  }

  /** The service has no check short of a call, so this only rules out other kinds of credential. */
  async verify(accessToken: string): Promise<VoiceVerifyResult> {
    return chatGptAccountId(accessToken)
      ? { ok: true }
      : { ok: false, message: signInRefused().message };
  }

  async listVoices(): Promise<VoiceInfo[]> {
    return CHATGPT_LIVE_VOICES;
  }

  async synthesize(): Promise<SpeechClip> {
    throw new ClientError("BAD_REQUEST", "ChatGPT can't read text aloud.");
  }

  openRealtimeSession(
    request: RealtimeVoiceSessionRequest,
    context: AdapterContext,
  ): Promise<RealtimeVoiceSession> {
    return openChatGptLiveSession(request, context);
  }
}

export const chatgptVoice: VoiceProviderDefinition = {
  catalog: {
    name: subscriptionNames.codex.message,
    nameId: subscriptionNames.codex.id,
    alternativeTo: "openai",
    description: "Live calls with GPT Live on a ChatGPT plan, without an API key.",
    transcribe: false,
    realtime: true,
    liveOnly: true,
    modelConnection: true,
    modelProvider: CHATGPT_OAUTH_PROVIDER,
    realtimeModels: CHATGPT_LIVE_MODELS.map(({ id, label }) => ({ id, label })),
  },
  create: () => new ChatGptVoiceProvider(),
};
