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
  VoiceVerifyResult,
} from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import { oauthCredentialAccountId } from "../../../runtime/pi/models/model-auth-resolution.js";
import { CHATGPT_OAUTH_PROVIDER } from "../../../runtime/pi/models/pi-oauth.js";
import { CHATGPT_LIVE_VOICES } from "../../../voice/openai-voices.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";
import { CHATGPT_LIVE_MODELS, openChatGptLiveSession } from "./chatgpt-live.js";

export class ChatGptVoiceProvider implements VoiceProvider {
  describe(): AdapterDescriptor<VoiceCapabilities> {
    return {
      id: CHATGPT_OAUTH_PROVIDER,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { catalog: true, synthesize: false, transcribe: false, realtime: true },
    };
  }

  async verify(apiKey: string, _context: AdapterContext): Promise<VoiceVerifyResult> {
    const accountId = oauthCredentialAccountId({
      type: "oauth",
      access: apiKey,
      refresh: "",
      expires: 0,
    });
    if (!accountId) {
      return {
        ok: false,
        code: "VOICE_KEY_REJECTED",
        message:
          "ChatGPT didn't accept the sign-in. Sign in with ChatGPT again in Models settings.",
      };
    }
    return { ok: true };
  }

  async listVoices(): Promise<VoiceInfo[]> {
    return CHATGPT_LIVE_VOICES;
  }

  async synthesize(
    _request: VoiceSynthesizeRequest,
    _context: AdapterContext,
  ): Promise<SpeechClip> {
    throw new ClientError(
      "BAD_REQUEST",
      "ChatGPT voice is only available for live calls in the app.",
    );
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
    name: "ChatGPT",
    description: "GPT Live calls on your ChatGPT sign-in. Live calls only.",
    transcribe: false,
    modelConnection: true,
    modelConnectionOnly: true,
    realtime: true,
    realtimeOnly: true,
    realtimeModels: CHATGPT_LIVE_MODELS,
  },
  create: () => new ChatGptVoiceProvider(),
};
