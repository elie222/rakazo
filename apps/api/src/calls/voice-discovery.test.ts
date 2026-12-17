import * as adapters from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { openInAppRealtime } from "./app-live-voice.js";
import type { VoiceDeps } from "./voice.js";
import { effectiveVoiceStatus, toVoiceStatus } from "./voice.js";
import { discoverVoice, voiceDiscoveryTarget } from "./voice-discovery.js";

const actor = { userId: "user", spaceId: "space" } as Actor;
const provider = "openai-compatible";
const baseUrl = "https://speech.example.test/v1";
const sttBaseUrl = "https://listen.example.test/v1";
const saved = adapters.serializeOpenAiCompatibleVoiceSecret({
  baseUrl,
  sttBaseUrl,
  apiKey: "speech-secret",
  sttApiKey: "transcription-secret",
  ttsModel: "original",
});

function deps(streaming = true) {
  const credential = { id: "voice-1", provider, streaming, secretId: "secret" };
  return {
    prisma: {
      spaceSettingOverride: { findUnique: async () => null },
      userVoicePreference: {
        findFirst: async () => ({ credential, voiceId: "saved", isDefault: true }),
      },
      secret: { findFirst: vi.fn(async () => ({ id: "secret", ciphertext: "encrypted" })) },
    },
    secrets: { load: vi.fn(async () => saved) },
  } as unknown as VoiceDeps;
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("inherits only the key for the matching normalized endpoint and role", () => {
  const key = (list: "speech" | "transcription" | "voices", url: string) =>
    voiceDiscoveryTarget({ list, baseUrl: url }, saved).apiKey;
  expect(key("speech", "https://speech.example.test/")).toBe("speech-secret");
  expect(key("voices", baseUrl)).toBe("speech-secret");
  expect(key("transcription", sttBaseUrl)).toBe("transcription-secret");
  expect(key("speech", sttBaseUrl)).toBeUndefined();
  expect(key("transcription", baseUrl)).toBeUndefined();
  expect(key("voices", "https://other.example.test")).toBeUndefined();
  expect(() => key("transcription", "http://127.0.0.1:8000")).toThrow();
});

it("asks the speech endpoint for confirmed voices of the draft model without exposing the saved key", async () => {
  const requests: { url: string; auth: string | null }[] = [];
  const adapter = new adapters.OpenAiCompatibleVoiceProvider({
    fetch: async (url, init) => {
      requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return new Response(null, { status: 404 });
    },
  });
  vi.spyOn(adapters, "createVoiceProvider").mockReturnValue(adapter);
  const input = { list: "voices" as const, baseUrl, credentialId: "voice-1", ttsModel: "changed" };
  expect(await discoverVoice(deps(), actor, input)).toEqual({ models: [], voices: [] });
  expect(requests).toEqual([
    { url: `${baseUrl}/audio/voices?model=changed`, auth: "Bearer speech-secret" },
  ]);
  await discoverVoice(deps(), actor, { ...input, credentialId: "someone-else" });
  expect(requests[1]?.auth).toBeNull();
});

it("advertises streaming without decrypting and dispatches a personal call with the bot's voice", async () => {
  const d = deps();
  expect(await effectiveVoiceStatus(d, actor)).toMatchObject({ realtime: true, ready: true });
  expect(d.secrets.load).not.toHaveBeenCalled();
  expect(await effectiveVoiceStatus(deps(false), actor)).toMatchObject({ realtime: false });
  expect(toVoiceStatus({ provider: "cartesia", voiceId: "saved", streaming: true }).realtime).toBe(
    false,
  );

  const adapter = new adapters.OpenAiCompatibleVoiceProvider();
  const session = { appendAudio: () => true, speak: async () => {}, close: async () => {} };
  const open = vi.spyOn(adapter, "openStreamingSession").mockResolvedValue(session);
  vi.spyOn(adapters, "createVoiceProvider").mockReturnValue(adapter);
  const request = { instructions: "private", tools: [], onEvent: () => {}, voiceId: "bot" };
  const call = await openInAppRealtime(d, actor, request);
  expect(call.session).toBe(session);
  expect(call.maxDurationSeconds).toBeUndefined();
  expect(open.mock.calls[0]?.[0]).toMatchObject({ voiceId: "bot" });
  expect(open.mock.calls[0]?.[0]).not.toHaveProperty("instructions");
  await expect(
    openInAppRealtime(d, actor, {
      ...request,
      tools: [{ name: "screen", parameters: {}, description: "Share the screen" }],
    }),
  ).rejects.toThrow("Screen control is unavailable");
  expect(open).toHaveBeenCalledTimes(1);
});
