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
  vi.unstubAllEnvs();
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

it("only discovers private models and voices on hosts approved by the operator", async () => {
  const d = deps();
  d.env = { mcpAllowPrivateEndpoint: true };
  vi.stubEnv("RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS", " Speech.Local. , 10.0.0.5");
  const probe = vi.spyOn(adapters, "probeOpenAiCompatibleModels").mockResolvedValue(["local"]);
  const fetch = vi.fn(async () => Response.json({ voices: ["river"] }));
  const adapter = new adapters.OpenAiCompatibleVoiceProvider({ allowPrivateEndpoint: true, fetch });
  vi.spyOn(adapters, "createVoiceProvider").mockReturnValue(adapter);
  for (const list of ["speech", "transcription", "voices"] as const) {
    for (const host of ["10.0.0.6", "other.speech.local", "[::1]", "host.docker.internal"]) {
      const input = { list, baseUrl: `http://${host}:8880/v1`, credentialId: "voice-1" };
      expect(await discoverVoice(d, actor, input)).toEqual({ models: [], voices: [] });
    }
  }
  expect(probe).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();

  const input = { list: "transcription" as const, baseUrl: "http://10.0.0.5:8880/v1" };
  expect((await discoverVoice(d, actor, input)).models).toEqual(["local"]);
  const voices = await discoverVoice(d, actor, { list: "voices", baseUrl: "http://speech.local" });
  expect(voices.voices.map((voice) => voice.id)).toEqual(["river"]);
  await expect(discoverVoice(deps(), actor, input)).rejects.toThrow(/MCP_ALLOW_PRIVATE_ENDPOINT/);
});

it("checks the operator's Docker host when discovery rewrites loopback", async () => {
  const d = deps();
  d.env = { mcpAllowPrivateEndpoint: true };
  vi.stubEnv("RAKAZO_LOOPBACK_HOST", "host.docker.internal");
  vi.stubEnv("RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS", "localhost");
  const probe = vi.spyOn(adapters, "probeOpenAiCompatibleModels").mockResolvedValue(["local"]);
  const input = { list: "speech" as const, baseUrl: "http://localhost:8880" };
  expect((await discoverVoice(d, actor, input)).models).toEqual([]);
  expect(probe).not.toHaveBeenCalled();
  vi.stubEnv("RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS", "host.docker.internal");
  expect((await discoverVoice(d, actor, input)).models).toEqual(["local"]);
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
