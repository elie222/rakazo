import * as adapters from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type * as Database from "@rakazo/db";
import { admitSpeech, remainingSpeechAllowance, settleSpeech } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openInAppRealtime } from "../calls/app-live-voice.js";
import { includedBotVoice } from "../calls/bot-voice.js";
import { selectVoice } from "../calls/select-voice.js";
import type { VoiceDeps } from "../calls/voice.js";
import {
  effectiveVoiceStatus,
  loadDefaultVoiceCredential,
  loadVoiceCredential,
  prepareVoice,
  synthesizeVoice,
  transcribeInboundVoice,
  transcribeVoice,
  voiceContext,
} from "../calls/voice.js";
import { deploymentVoiceFromEnv } from "./deployment-config.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof Database>()),
  admitSpeech: vi.fn(async () => "speech-call"),
  settleSpeech: vi.fn(async () => {}),
  remainingSpeechAllowance: vi.fn(async () => 1000000n),
}));

const price = {
  model: "speech-model",
  unit: "characters",
  microsPerUnit: 15,
  maxRequestMicros: 100000,
  source: "https://pricing.example/speech",
  version: "test-v1",
};
const config = {
  provider: "scripted",
  allowUnmeteredUsage: true,
  connection: { plaintext: "fake-server-key" },
  voiceId: "test-voice",
  pricing: { synthesize: price, transcribe: { ...price, unit: "seconds" } },
};
const actor = { userId: "test-user", spaceId: "test-space" } as Actor;
function deps(override = false, cred: unknown = null) {
  return {
    env: { deploymentVoice: deploymentVoiceFromEnv(JSON.stringify(config)) },
    prisma: {
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(override ? {} : null) },
      userVoicePreference: { findFirst: vi.fn().mockResolvedValue(cred) },
      spaceVoicePreference: { findFirst: vi.fn().mockResolvedValue(null) },
      userVoiceCredential: { findFirst: vi.fn().mockResolvedValue(null) },
      secret: { findFirst: vi.fn().mockResolvedValue(null) },
    },
    secrets: { load: vi.fn() },
  } as unknown as VoiceDeps;
}
beforeEach(() => vi.mocked(remainingSpeechAllowance).mockResolvedValue(1000000n));

describe("deployment speech default", () => {
  it("is optional and rejects unsafe pricing without disclosing input", () => {
    expect(deploymentVoiceFromEnv(undefined)).toBeUndefined();
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({ ...config, pricing: { synthesize: { ...price, maxRequestMicros: -1 } } }),
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
    expect(() => deploymentVoiceFromEnv("secret-invalid-json")).toThrow(
      /^Invalid DEPLOYMENT_VOICE connection or pricing policy$/,
    );
  });
  it("rejects a missing dedicated key and inconsistent fixed-model pricing", () => {
    expect(() =>
      deploymentVoiceFromEnv(JSON.stringify({ ...config, connection: { plaintext: " " } })),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
    expect(() => deploymentVoiceFromEnv(JSON.stringify({ ...config, provider: "xai" }))).toThrow(
      "Invalid DEPLOYMENT_VOICE",
    );
  });
  it.each(["baseUrl", "sttBaseUrl", "sttApiKey"])(
    "rejects unsupported %s fields instead of disclosing an unused endpoint",
    (field) => {
      expect(() =>
        deploymentVoiceFromEnv(
          JSON.stringify({
            ...config,
            provider: "openai",
            connection: {
              plaintext: "fake-server-key",
              [field]: field === "sttApiKey" ? "fake-stt-key" : "https://unused.example.test",
            },
          }),
        ),
      ).toThrow("Invalid DEPLOYMENT_VOICE");
    },
  );
  it.each(["baseUrl", "sttBaseUrl"])(
    "rejects dispatch-incompatible %s at startup without exposing credentials",
    (field) => {
      for (const value of [
        "https://fake-user:fake-password@speech.example.test/v1",
        "http://speech.example.test/v1",
        "http://169.254.169.254/v1",
      ]) {
        expect(() =>
          deploymentVoiceFromEnv(
            JSON.stringify({
              ...config,
              provider: "openai-compatible",
              connection: {
                plaintext: "fake-server-key",
                baseUrl: "https://speech.example.test/v1",
                [field]: value,
                ...(field === "sttBaseUrl" ? { sttApiKey: "fake-stt-key" } : {}),
              },
            }),
            true,
          ),
        ).toThrow(/^Invalid DEPLOYMENT_VOICE connection or pricing policy$/);
      }
    },
  );
  it("uses the deployment's private-endpoint policy and validates the effective pricing models", () => {
    const privateConfig = {
      ...config,
      provider: "openai-compatible",
      connection: { plaintext: "fake-server-key", baseUrl: "http://127.0.0.1:8880/v1" },
    };
    expect(() => deploymentVoiceFromEnv(JSON.stringify(privateConfig))).toThrow(
      "Invalid DEPLOYMENT_VOICE",
    );
    expect(deploymentVoiceFromEnv(JSON.stringify(privateConfig), true)).toBeDefined();
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({
          ...privateConfig,
          pricing: {
            ...privateConfig.pricing,
            synthesize: { ...price, model: "model with spaces" },
          },
        }),
        true,
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
  });
  it.each(["baseUrl", "sttBaseUrl"])("rejects an invalid %s before consent", (field) => {
    for (const value of ["not a url", "ftp://speech.example.test"]) {
      expect(() =>
        deploymentVoiceFromEnv(
          JSON.stringify({
            ...config,
            provider: "openai-compatible",
            connection: {
              plaintext: "fake-server-key",
              baseUrl: "https://speech.example.test/v1",
              [field]: value,
            },
          }),
        ),
      ).toThrow("Invalid DEPLOYMENT_VOICE");
    }
  });
  it.each([
    { plaintext: "fake-server-key" },
    {
      plaintext: "fake-server-key",
      baseUrl: "https://speech.example.test/v1",
      sttApiKey: "fake-unused-key",
    },
  ])("rejects incomplete compatible connections before advertising speech", (connection) => {
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({ ...config, provider: "openai-compatible", connection }),
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
  });
  it("validates a provider's fixed transcription model independently", () => {
    const valid = {
      ...config,
      provider: "xai",
      allowUnmeteredUsage: undefined,
      pricing: {
        synthesize: { ...price, model: "tts" },
        transcribe: { ...price, unit: "seconds", model: "grok-voice-transcribe-2.0" },
      },
    };
    expect(deploymentVoiceFromEnv(JSON.stringify(valid))).toBeDefined();
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({
          ...valid,
          pricing: {
            ...valid.pricing,
            transcribe: { ...valid.pricing.transcribe, model: "mistyped-model" },
          },
        }),
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
  });
  it("rejects transcription pricing units that disagree with the adapter's usage", () => {
    for (const allowUnmeteredUsage of [false, true]) {
      expect(() =>
        deploymentVoiceFromEnv(
          JSON.stringify({
            ...config,
            provider: "xai",
            allowUnmeteredUsage,
            pricing: {
              synthesize: { ...price, model: "tts" },
              transcribe: { ...price, model: "grok-voice-transcribe-2.0", unit: "characters" },
            },
          }),
        ),
      ).toThrow("Invalid DEPLOYMENT_VOICE");
    }
  });
  it("requires explicit acceptance of manual reconciliation for unmetered models", () => {
    const unmetered = {
      ...config,
      provider: "openai-compatible",
      connection: { plaintext: "fake-server-key", baseUrl: "https://speech.example.test/v1" },
      allowUnmeteredUsage: undefined,
    };
    expect(() => deploymentVoiceFromEnv(JSON.stringify(unmetered))).toThrow(
      "Invalid DEPLOYMENT_VOICE",
    );
    expect(
      deploymentVoiceFromEnv(JSON.stringify({ ...unmetered, allowUnmeteredUsage: true })),
    ).toBeDefined();
  });
  it("meters character-priced speech and known transcription models, and needs opt-in otherwise", () => {
    const metered = {
      ...config,
      provider: "openai",
      allowUnmeteredUsage: undefined,
      pricing: {
        synthesize: { ...price, model: "tts-1" },
        transcribe: { ...price, model: "whisper-1", unit: "seconds" },
      },
    };
    expect(deploymentVoiceFromEnv(JSON.stringify(metered))).toBeDefined();
    for (const pricing of [
      { ...metered.pricing, synthesize: { ...price, model: "tts-1", unit: "tokens" } },
      { ...metered.pricing, transcribe: { ...price, model: "unknown-stt", unit: "seconds" } },
    ]) {
      expect(() => deploymentVoiceFromEnv(JSON.stringify({ ...metered, pricing }))).toThrow(
        "Invalid DEPLOYMENT_VOICE",
      );
    }
  });
  it("does not advertise or choose included speech once the plan's allowance is spent", async () => {
    for (const remaining of [0n, -5n]) {
      const d = deps();
      vi.mocked(remainingSpeechAllowance).mockResolvedValue(remaining);
      expect(await effectiveVoiceStatus(d, actor)).toMatchObject({
        ready: false,
        configured: false,
      });
      expect(await loadDefaultVoiceCredential(d, actor)).toBeNull();
    }
  });
  it.each(["synthesize", "transcribe"] as const)(
    "keeps an affordable %s available independently of the other reservation",
    async (operation) => {
      const d = deps();
      d.env!.deploymentVoice!.pricing[operation].maxRequestMicros = 10;
      vi.mocked(remainingSpeechAllowance).mockResolvedValue(50n);
      const status = await effectiveVoiceStatus(d, actor);
      expect(status.included).toBe("active");
      expect(status.realtime).toBe(false);
      expect(status.ready).toBe(operation === "synthesize");
      expect(status.transcribe).toBe(operation === "transcribe");
      if (operation === "synthesize") {
        expect(await synthesizeVoice(d, actor, { text: "Synthetic speech" })).toMatchObject({
          mimeType: "audio/mpeg",
        });
        await expect(
          transcribeVoice(d, actor, { audio: new Uint8Array([1]), mimeType: "audio/wav" }),
        ).rejects.toBeDefined();
      } else {
        expect(
          await transcribeVoice(d, actor, { audio: new Uint8Array([1]), mimeType: "audio/wav" }),
        ).toMatchObject({ text: expect.any(String) });
        await expect(synthesizeVoice(d, actor, { text: "Synthetic speech" })).rejects.toBeDefined();
      }
    },
  );
  it("uses pricing models when compatible connection model fields are omitted", async () => {
    const configured = deploymentVoiceFromEnv(
      JSON.stringify({
        ...config,
        provider: "openai-compatible",
        connection: { plaintext: "fake-server-key", baseUrl: "https://speech.example.test/v1" },
        pricing: {
          synthesize: { ...price, model: "priced-speech" },
          transcribe: { ...price, model: "priced-transcription", unit: "seconds" },
        },
      }),
    )!;
    const d = deps();
    d.env!.deploymentVoice = configured;
    const loaded = await loadDefaultVoiceCredential(d, actor);
    expect(JSON.parse(loaded!.apiKey)).toMatchObject({
      ttsModel: "priced-speech",
      sttModel: "priced-transcription",
    });
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({
          ...configured,
          connection: { ...configured.connection, ttsModel: "different-speech" },
        }),
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
  });
  it("makes speech ready without storing user credentials", async () => {
    const d = deps();
    expect(await effectiveVoiceStatus(d, actor)).toMatchObject({
      ready: true,
      configured: true,
      included: "active",
    });
    expect(await loadDefaultVoiceCredential(d, actor)).toMatchObject({
      deployment: true,
      cred: { provider: "scripted", voiceId: "test-voice" },
      apiKey: "fake-server-key",
    });
    expect(d.secrets.load).not.toHaveBeenCalled();
  });
  it.each([
    ["personal-only", config.voiceId],
    ["alloy-test", "alloy-test"],
  ])(
    "uses a bot override only if the included provider offers it (%s)",
    async (voiceId, expected) => {
      const d = deps();
      Object.assign(d.prisma, { bot: { findFirst: async () => ({ voiceId }) } });
      const provider = adapters.createVoiceProvider("scripted");
      const synthesize = vi.spyOn(provider, "synthesize");
      const create = vi.spyOn(adapters, "createVoiceProvider").mockReturnValue(provider);
      try {
        await synthesizeVoice(d, actor, { botId: "bot", text: "Hello" });
        expect(synthesize.mock.calls[0]?.[0].voiceId).toBe(expected);
      } finally {
        create.mockRestore();
      }
    },
  );

  it("keeps speech and live overrides separate and falls back to the configured live voice", async () => {
    const provider = adapters.createVoiceProvider("openai");
    const deployment = { ...deps().env!.deploymentVoice!, provider: "openai", voiceId: "cedar" };
    const select = (id: string, mode: "speech" | "realtime") =>
      includedBotVoice(id, deployment, provider, "test-key", voiceContext(actor), mode);
    expect(await select("nova", "speech")).toBe("nova");
    expect(await select("nova", "realtime")).toBe("cedar");
    expect(await select("alloy", "realtime")).toBe("alloy");
  });

  it("caches a failed voice list without logging provider response details", async () => {
    const provider = adapters.createVoiceProvider("scripted");
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const deployment = deps().env!.deploymentVoice!;
    const list = vi
      .spyOn(provider, "listVoices")
      .mockRejectedValue(new Error("private response", { cause: "private detail" }));
    try {
      for (const id of ["other", "another"]) {
        expect(
          await includedBotVoice(
            id,
            deployment,
            provider,
            "test-key",
            voiceContext(actor),
            "realtime",
          ),
        ).toBe(config.voiceId);
      }
      expect(list).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
        provider: "scripted",
        mode: "realtime",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("skips the catalog during preparation and cancels a pending lookup before reserving funds", async () => {
    const d = deps();
    Object.assign(d.prisma, { bot: { findFirst: async () => ({ voiceId: "personal-only" }) } });
    const provider = adapters.createVoiceProvider("scripted");
    const create = vi.spyOn(adapters, "createVoiceProvider").mockReturnValue(provider);
    const controller = new AbortController();
    const catalog = deferred<[]>();
    const started = deferred();
    const list = vi.spyOn(provider, "listVoices").mockImplementation(() => {
      started.resolve();
      return catalog.promise;
    });
    vi.mocked(admitSpeech).mockClear();
    try {
      const input = { botId: "bot", text: "Hello", signal: controller.signal };
      await prepareVoice(d, actor, input);
      expect(list).not.toHaveBeenCalled();
      const speech = synthesizeVoice(d, actor, input);
      await started.promise;
      controller.abort();
      await expect(speech).rejects.toMatchObject({ name: "AbortError" });
      expect(admitSpeech).not.toHaveBeenCalled();
    } finally {
      catalog.resolve([]);
      create.mockRestore();
    }
  });

  it("returns the validated cloud voice without reading allowance again after the switch", async () => {
    const d = deps();
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    Object.assign(d.prisma, {
      $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
        run({ $queryRaw: async () => [{ locked: 1 }], userVoicePreference: { updateMany } }),
    });
    const selection = { scope: "account", useIncluded: true } as const;
    vi.mocked(remainingSpeechAllowance).mockResolvedValueOnce(0n);
    await expect(selectVoice(d, actor, selection)).rejects.toThrow("Included voice is unavailable");
    expect(updateMany).not.toHaveBeenCalled();
    vi.mocked(remainingSpeechAllowance).mockResolvedValueOnce(1000000n).mockResolvedValue(0n);
    await expect(selectVoice(d, actor, selection)).resolves.toMatchObject({
      included: "active",
      ready: true,
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, isDefault: true },
      data: { isDefault: false },
    });
  });

  it("respects an empty Space override and explicit connection requests", async () => {
    expect(await loadDefaultVoiceCredential(deps(true), actor)).toBeNull();
    expect(await loadVoiceCredential(deps(), actor, "scripted")).toBeNull();
    expect(await effectiveVoiceStatus(deps(true), actor)).toMatchObject({ ready: false });
  });
  it("does not replace a broken explicit connection or decrypt it for status", async () => {
    const d = deps(false, {
      credential: { id: "saved", provider: "scripted", secretId: "missing" },
      voiceId: "explicit",
      isDefault: true,
    });
    expect(await effectiveVoiceStatus(d, actor, "account")).toMatchObject({
      voiceId: "explicit",
      included: "available",
    });
    vi.mocked(remainingSpeechAllowance).mockRejectedValueOnce(new Error("allowance unavailable"));
    const personal = await effectiveVoiceStatus(d, actor, "account");
    expect(personal.voiceId).toBe("explicit");
    expect(personal.included).toBeUndefined();
    expect(await loadDefaultVoiceCredential(d, actor)).toBeNull();
    expect(d.secrets.load).not.toHaveBeenCalled();
  });
});

it("settles the characters it sent and returns completed audio when settlement storage fails", async () => {
  const log = vi.spyOn(getLogger(), "error");
  const usage = {
    model: "speech-model",
    unit: "characters" as const,
    units: 12,
  };
  const provider = vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
    synthesize: async () => ({
      mimeType: "audio/mpeg",
      bytes: new Uint8Array([1]),
      usage,
      providerRequestId: "fake-provider-request",
    }),
  } as never);
  vi.mocked(settleSpeech).mockRejectedValueOnce(new Error("temporary database outage"));
  const clip = await synthesizeVoice(deps(), actor, { text: "Synthetic speech sample" });
  expect(clip.mimeType).toBe("audio/mpeg");
  expect(clip.bytes.length).toBeGreaterThan(0);
  expect(settleSpeech).toHaveBeenCalledWith(
    expect.anything(),
    "speech-call",
    { ...usage, units: "Synthetic speech sample".length },
    "fake-provider-request",
  );
  expect(log).toHaveBeenCalledWith("Operator speech settlement requires reconciliation", {
    speechCostId: "speech-call",
    provider: "scripted",
    operation: "synthesize",
    providerRequestId: "fake-provider-request",
  });
  provider.mockRestore();
  log.mockRestore();
});

describe("automatic included voice-note consent", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(["missing", "synthesis-only", "previous-endpoint", "allowed"])(
    "checks the actual recognition recipient before dispatch (%s)",
    async (consent) => {
      const d = deps();
      const connection = {
        plaintext: "fake-server-key",
        baseUrl: "https://speech.example.test/v1",
        sttBaseUrl: "https://recognition.example.test/v1",
      };
      d.env!.deploymentVoice = deploymentVoiceFromEnv(
        JSON.stringify({ ...config, provider: "openai-compatible", connection }),
      )!;
      const recipient = adapters.aiRecipient({
        provider: "openai-compatible",
        use: "voice",
        baseUrl:
          consent === "synthesis-only"
            ? connection.baseUrl
            : consent === "previous-endpoint"
              ? "https://old-recognition.example.test/v1"
              : connection.sttBaseUrl,
      })!;
      const findMany = vi.fn(async () =>
        consent === "missing" ? [] : [{ recipientKey: recipient.key }],
      );
      Object.assign(d.prisma, { aiDataConsent: { findMany } });
      const transcribe = vi.fn(async () => ({ text: "Synthetic transcript" }));
      const create = vi
        .spyOn(adapters, "createVoiceProvider")
        .mockReturnValue({ transcribe } as never);
      vi.mocked(admitSpeech).mockClear();
      const result = await transcribeInboundVoice(d, actor, {
        audio: new Uint8Array([1]),
        mimeType: "audio/ogg",
      });
      expect(result).toBe(consent === "allowed" ? "Synthetic transcript" : null);
      expect(findMany).toHaveBeenCalledWith({
        where: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          version: AI_DISCLOSURE_VERSION,
          recipientKey: {
            in: [
              adapters.aiRecipient({
                provider: "openai-compatible",
                use: "voice",
                baseUrl: connection.sttBaseUrl,
              })!.key,
            ],
          },
        },
        select: { recipientKey: true },
      });
      if (consent === "allowed") {
        expect(transcribe).toHaveBeenCalledOnce();
        expect(admitSpeech).toHaveBeenCalledOnce();
      } else {
        expect(create).not.toHaveBeenCalled();
        expect(transcribe).not.toHaveBeenCalled();
        expect(admitSpeech).not.toHaveBeenCalled();
      }
    },
  );
});

describe("included Google transcription accounting", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function transcribe(details: unknown) {
    const d = deps();
    d.env!.deploymentVoice = deploymentVoiceFromEnv(
      JSON.stringify({ ...config, provider: "google" }),
    );
    const recipient = adapters.aiRecipient({ provider: "google", use: "voice" })!;
    Object.assign(d.prisma, {
      aiDataConsent: { findMany: async () => [{ recipientKey: recipient.key }] },
    });
    vi.stubGlobal("fetch", async () =>
      Response.json({
        responseId: "test-response",
        candidates: [{ content: { parts: [{ text: " hello " }] } }],
        usageMetadata: { promptTokenCount: 120, promptTokensDetails: details },
      }),
    );
    vi.mocked(settleSpeech).mockClear();
    const result = await transcribeVoice(d, actor, {
      audio: new Uint8Array([1]),
      mimeType: "audio/webm",
    });
    expect(result.text).toBe("hello");
    expect(settleSpeech).toHaveBeenCalledOnce();
    return vi.mocked(settleSpeech).mock.calls[0]?.slice(2);
  }

  it("settles fractional seconds for the priced model from audio alone", async () => {
    expect(
      await transcribe([
        { modality: "TEXT", tokenCount: 40 },
        { modality: "AUDIO", tokenCount: 80 },
      ]),
    ).toEqual([
      { model: price.model, unit: "seconds", units: 2.5, inputAudioTokens: 80 },
      "test-response",
    ]);
  });

  it("retains the reservation and response ID when duration is unknown", async () => {
    const audio = { modality: "AUDIO", tokenCount: 32 };
    for (const details of [
      undefined,
      {},
      [{ modality: "TEXT", tokenCount: 120 }],
      [audio, audio],
      [{ ...audio, tokenCount: 0 }],
      [{ ...audio, tokenCount: "32" }],
    ]) {
      expect(await transcribe(details)).toEqual([undefined, "test-response"]);
    }
  });
});

describe("interactive included speech consent", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(["synthesize", "transcribe"] as const)(
    "requires consent for the actual %s recipient before admission or dispatch",
    async (operation) => {
      for (const consent of ["missing", "other-operation", "allowed"]) {
        const d = deps();
        const connection = {
          plaintext: "fake-server-key",
          baseUrl: "https://speech.example.test/v1",
          sttBaseUrl: "https://recognition.example.test/v1",
        };
        d.env!.deploymentVoice = deploymentVoiceFromEnv(
          JSON.stringify({ ...config, provider: "openai-compatible", connection }),
        );
        const requestedUrl =
          operation === "synthesize" ? connection.baseUrl : connection.sttBaseUrl;
        const otherUrl = operation === "synthesize" ? connection.sttBaseUrl : connection.baseUrl;
        const recipient = adapters.aiRecipient({
          provider: "openai-compatible",
          use: "voice",
          baseUrl: consent === "other-operation" ? otherUrl : requestedUrl,
        })!;
        const findMany = vi.fn(async () =>
          consent === "missing" ? [] : [{ recipientKey: recipient.key }],
        );
        Object.assign(d.prisma, { aiDataConsent: { findMany } });
        const synthesize = vi.fn(async () => ({
          mimeType: "audio/mpeg",
          bytes: new Uint8Array([1]),
        }));
        const transcribe = vi.fn(async () => ({ text: "Synthetic transcript" }));
        const create = vi
          .spyOn(adapters, "createVoiceProvider")
          .mockReturnValue({ synthesize, transcribe } as never);
        vi.mocked(admitSpeech).mockClear();
        const request =
          operation === "synthesize"
            ? synthesizeVoice(d, actor, { text: "Synthetic speech" })
            : transcribeVoice(d, actor, { audio: new Uint8Array([1]), mimeType: "audio/wav" });
        if (consent === "allowed") {
          await expect(request).resolves.toBeDefined();
          expect(operation === "synthesize" ? synthesize : transcribe).toHaveBeenCalledOnce();
          expect(admitSpeech).toHaveBeenCalledOnce();
        } else {
          await expect(request).rejects.toMatchObject({
            kind: "FORBIDDEN",
            code: "AI_CONSENT_REQUIRED",
          });
          expect(synthesize).not.toHaveBeenCalled();
          expect(transcribe).not.toHaveBeenCalled();
          expect(admitSpeech).not.toHaveBeenCalled();
        }
        expect(findMany).toHaveBeenCalledWith({
          where: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            version: AI_DISCLOSURE_VERSION,
            recipientKey: {
              in: [
                adapters.aiRecipient({
                  provider: "openai-compatible",
                  use: "voice",
                  baseUrl: requestedUrl,
                })!.key,
              ],
            },
          },
          select: { recipientKey: true },
        });
        create.mockRestore();
      }
    },
  );
});

describe("included live calls", () => {
  const compatible = {
    ...config,
    pricing: {
      ...config.pricing,
      live: { ...price, model: "local/live", unit: "seconds", microsPerUnit: 90 },
    },
    provider: "openai-compatible",
    connection: { ...config.connection, baseUrl: "https://speech.example.test/v1" },
  };
  const backup = {
    provider: "openai",
    connection: { plaintext: "fake-backup-key" },
    voiceId: "marin",
    pricing: { ...price, model: "live-model", unit: "seconds", maxRequestMicros: 150 },
  };
  const primary = { ...config, provider: "google" };
  const request = { instructions: "", tools: [], onEvent: vi.fn() };
  afterEach(() => vi.restoreAllMocks());
  function setup(approved = ["google", "openai", "xai"]) {
    const d = deps();
    d.env!.deploymentVoice = deploymentVoiceFromEnv(
      JSON.stringify({
        ...primary,
        liveFallbacks: [backup, { ...backup, provider: "xai", voiceId: "eve" }],
      }),
    );
    Object.assign(d.prisma, {
      aiDataConsent: {
        findMany: async () =>
          approved.map((provider) => ({
            recipientKey: adapters.aiRecipient({ provider, use: "voice" })!.key,
          })),
      },
    });
    const open = vi.fn().mockResolvedValue({ close: vi.fn() });
    const create = vi
      .spyOn(adapters, "createVoiceProvider")
      .mockReturnValue({ openRealtimeSession: open } as unknown as ReturnType<
        typeof adapters.createVoiceProvider
      >);
    vi.mocked(admitSpeech).mockClear();
    vi.mocked(settleSpeech).mockClear();
    return { d, open, create };
  }
  it("dispatches the priced Google call model without inheriting the default rate", async () => {
    const { d, open } = setup();
    const model = "gemini-live-duplex-1";
    const connection = { ...primary.connection, realtimeModel: model };
    const live = { ...backup.pricing, model, maxRequestMicros: 60000 };
    const deployment = { ...primary, connection, pricing: { ...primary.pricing, live } };
    d.env!.deploymentVoice = deploymentVoiceFromEnv(JSON.stringify(deployment));
    const result = await openInAppRealtime(d, actor, request);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ model }), expect.anything());
    expect(admitSpeech).toHaveBeenCalledWith(d.prisma, actor, "google", "live", live);
    await result.session.close();
    const screen = await openInAppRealtime(d, actor, {
      ...request,
      tools: [{ name: "screen", description: "View", parameters: {} }],
    });
    expect(open).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: undefined }),
      expect.anything(),
    );
    expect(admitSpeech).toHaveBeenLastCalledWith(d.prisma, actor, "google", "live", {
      ...live,
      ...adapters.defaultLiveRate("google"),
    });
    await screen.session.close();
    expect(
      deploymentVoiceFromEnv(JSON.stringify({ ...primary, connection }))?.pricing.live,
    ).toBeUndefined();
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({
          ...deployment,
          connection: { ...connection, realtimeModel: "unknown" },
          pricing: { ...primary.pricing, live: { ...live, model: "unknown" } },
        }),
      ),
    ).toThrow();
  });

  it("opts only the included compatible connection into live calls and charges its live model", async () => {
    const d = deps();
    d.env!.deploymentVoice = deploymentVoiceFromEnv(
      JSON.stringify({ ...compatible, pricing: config.pricing }),
    );
    expect((await effectiveVoiceStatus(d, actor)).realtime).toBe(false);
    const connection = { ...compatible.connection, realtimeModel: "local/live" };
    d.env!.deploymentVoice = deploymentVoiceFromEnv(
      JSON.stringify({ ...compatible, connection, pricing: config.pricing }),
    );
    expect(await effectiveVoiceStatus(d, actor)).toMatchObject({ ready: true, realtime: false });
    d.env!.deploymentVoice = deploymentVoiceFromEnv(JSON.stringify({ ...compatible, connection }));
    expect((await effectiveVoiceStatus(d, actor)).realtime).toBe(true);
    const findMany = vi.fn().mockResolvedValue([]);
    Object.assign(d.prisma, { aiDataConsent: { findMany } });
    vi.mocked(admitSpeech).mockClear();
    await expect(openInAppRealtime(d, actor, request)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(admitSpeech).not.toHaveBeenCalled();
    const recipient = adapters.aiRecipient({
      provider: compatible.provider,
      use: "voice",
      baseUrl: connection.baseUrl,
    })!;
    findMany.mockResolvedValue([{ recipientKey: recipient.key }]);
    const open = vi.fn().mockResolvedValue({ close: vi.fn() });
    const create = vi
      .spyOn(adapters, "createVoiceProvider")
      .mockReturnValue({ openRealtimeSession: open } as never);
    const result = await openInAppRealtime(d, actor, request);
    expect(create).toHaveBeenCalledWith(
      compatible.provider,
      expect.objectContaining({ realtimeModel: "local/live" }),
    );
    expect(admitSpeech).toHaveBeenCalledWith(d.prisma, actor, compatible.provider, "live", {
      ...compatible.pricing.live,
      model: "local/live",
    });
    await result.session.close();
    expect(settleSpeech).toHaveBeenCalledWith(
      d.prisma,
      "speech-call",
      expect.objectContaining({ model: "local/live", unit: "seconds" }),
    );
  });

  const streamingServer = { ...compatible, pricing: config.pricing };
  it("requires both voice recipients and bills streaming recognition and synthesis separately", async () => {
    const d = deps();
    const connection = {
      ...compatible.connection,
      streaming: true,
      sttBaseUrl: "https://listen.example.test/v1",
    };
    d.env!.deploymentVoice = deploymentVoiceFromEnv(
      JSON.stringify({ ...streamingServer, connection }),
    );
    expect((await effectiveVoiceStatus(d, actor)).realtime).toBe(true);
    const recipients = [connection.baseUrl, connection.sttBaseUrl].map((baseUrl) => ({
      recipientKey: adapters.aiRecipient({ provider: compatible.provider, use: "voice", baseUrl })!
        .key,
    }));
    const findMany = vi.fn().mockResolvedValue(recipients.slice(0, 1));
    Object.assign(d.prisma, { aiDataConsent: { findMany } });
    const speak = vi.fn(async () => {});
    const open = vi.fn().mockResolvedValue({ speak, close: vi.fn() });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
      openStreamingSession: open,
    } as never);
    vi.mocked(admitSpeech).mockClear();
    await expect(openInAppRealtime(d, actor, request)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(admitSpeech).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    findMany.mockResolvedValue(recipients);
    await expect(
      openInAppRealtime(d, actor, {
        ...request,
        tools: [{ name: "screen", description: "", parameters: {} }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const { session } = await openInAppRealtime(d, actor, {
      ...request,
      instructions: "Private bot instructions.",
    });
    expect(open.mock.calls[0]![0]).not.toHaveProperty("tools");
    expect(open.mock.calls[0]![0]).not.toHaveProperty("instructions");
    if (!("speak" in session)) throw new Error("Expected a streaming session.");
    expect(admitSpeech).toHaveBeenCalledWith(
      d.prisma,
      actor,
      compatible.provider,
      "transcribe",
      config.pricing.transcribe,
    );
    await session.speak("Hello.", new AbortController().signal, vi.fn());
    expect(admitSpeech).toHaveBeenLastCalledWith(
      d.prisma,
      actor,
      compatible.provider,
      "synthesize",
      price,
    );
    expect(settleSpeech).toHaveBeenCalledWith(
      d.prisma,
      "speech-call",
      { model: price.model, unit: "characters", units: 6 },
      undefined,
    );
    findMany.mockResolvedValue([]);
    await expect(
      session.speak("More.", new AbortController().signal, vi.fn()),
    ).rejects.toMatchObject({
      code: "AI_CONSENT_REQUIRED",
    });
    expect(speak).toHaveBeenCalledTimes(1);
    await session.close();
    expect(settleSpeech).toHaveBeenCalledWith(
      d.prisma,
      "speech-call",
      expect.objectContaining({ model: price.model, unit: "seconds" }),
    );
  });

  it("rejects ambiguous streaming modes and incompatible providers and prices", () => {
    const connection = { ...compatible.connection, streaming: true };
    for (const invalid of [
      { ...primary, connection: { ...primary.connection, streaming: true } },
      { ...streamingServer, connection: { ...connection, realtimeModel: "local-live" } },
      { ...streamingServer, connection, liveFallbacks: [backup] },
      { ...streamingServer, connection, allowUnmeteredUsage: false },
      {
        ...streamingServer,
        connection,
        pricing: { ...streamingServer.pricing, synthesize: { ...price, unit: "tokens" } },
      },
      {
        ...streamingServer,
        connection,
        pricing: { ...streamingServer.pricing, transcribe: price },
      },
    ])
      expect(() => deploymentVoiceFromEnv(JSON.stringify(invalid))).toThrow(
        "Invalid DEPLOYMENT_VOICE",
      );
  });

  it("rejects unsupported realtime overrides, malformed models and non-second pricing", () => {
    const connection = { ...compatible.connection, realtimeModel: "local/live" };
    for (const invalid of [
      {
        ...config,
        provider: "openai",
        connection: { ...config.connection, realtimeModel: "local/live" },
      },
      { ...compatible, connection: { ...connection, realtimeModel: "bad model" } },
      { ...compatible, connection, pricing: { synthesize: price, transcribe: price } },
    ]) {
      expect(() => deploymentVoiceFromEnv(JSON.stringify(invalid))).toThrow(
        "Invalid DEPLOYMENT_VOICE",
      );
    }
  });
  it("rejects duplicate, unsupported or unmeterable backups without exposing keys", () => {
    for (const invalid of [
      { provider: "google" },
      { provider: "elevenlabs" },
      { connection: { plaintext: "" } },
      { pricing: { ...backup.pricing, unit: "tokens" } },
    ]) {
      expect(() =>
        deploymentVoiceFromEnv(
          JSON.stringify({ ...primary, liveFallbacks: [{ ...backup, ...invalid }] }),
        ),
      ).toThrow(/^Invalid DEPLOYMENT_VOICE connection or pricing policy$/);
    }
  });
  it("reserves a live rate independently of transcription and settles reported usage once", async () => {
    const { d, open } = setup();
    const liveRate = adapters.defaultLiveRate("google")!;
    const live = { model: liveRate.model, estimatedMicros: 987 };
    open.mockResolvedValueOnce({ close: vi.fn(), liveUsage: () => live });
    const result = await openInAppRealtime(d, actor, request);
    expect(admitSpeech).toHaveBeenCalledWith(
      d.prisma,
      actor,
      "google",
      "live",
      expect.objectContaining(liveRate),
    );
    await result.session.close();
    await result.session.close();
    expect(settleSpeech).toHaveBeenCalledExactlyOnceWith(
      d.prisma,
      "speech-call",
      expect.objectContaining({ live, model: live.model }),
    );
  });
  it("uses the next connection and its own duration and rate on provider throttling", async () => {
    const { d, open, create } = setup();
    vi.mocked(admitSpeech).mockResolvedValueOnce("00000000-0000-4000-8000-000000000001");
    open.mockRejectedValueOnce(new adapters.VoiceProviderRefusedError("busy", 429));
    const result = await openInAppRealtime(d, actor, request);
    expect(create.mock.calls.map(([id]) => id)).toEqual(["google", "openai"]);
    expect(open.mock.calls[1]?.[0]).toMatchObject({
      apiKey: "fake-backup-key",
      voiceId: "marin",
      model: "live-model",
    });
    expect(result).toMatchObject({ provider: "openai", maxDurationSeconds: 10 });
    expect(settleSpeech).toHaveBeenCalledWith(d.prisma, "00000000-0000-4000-8000-000000000001", {
      model: adapters.defaultLiveRate("google")!.model,
      unit: "seconds",
      units: 0,
    });
    expect(vi.mocked(settleSpeech).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(admitSpeech).mock.invocationCallOrder[1]!,
    );
    expect(admitSpeech).toHaveBeenLastCalledWith(d.prisma, actor, "openai", "live", backup.pricing);
    await result.session.close();
    await result.session.close();
    expect(settleSpeech).toHaveBeenCalledTimes(2);
    expect(settleSpeech).toHaveBeenCalledWith(d.prisma, "speech-call", {
      model: "live-model",
      unit: "seconds",
      units: 1,
    });
  });
  it("keeps a call on the person's own GPT Live key away from the backups", async () => {
    const { d, open, create } = setup();
    Object.assign(d.prisma, {
      userVoicePreference: {
        findFirst: async () => ({
          credential: { id: "own", provider: "openai", secretId: "own-secret" },
          isDefault: true,
          voiceId: "halo",
          realtimeModel: "gpt-live",
        }),
      },
      secret: { findFirst: async () => ({ id: "own-secret", ciphertext: "sealed" }) },
      aiDataConsent: { findFirst: async () => ({ recipientKey: "openai" }) },
    });
    vi.mocked(d.secrets.load).mockResolvedValue("fake-own-key");
    const refusal = new adapters.VoiceProviderUnavailableError("busy");
    open.mockRejectedValueOnce(refusal);
    const call = { ...request, delegation: { instructions: "" } };
    await expect(openInAppRealtime(d, actor, call)).rejects.toBe(refusal);
    expect(create.mock.calls.map(([id]) => id)).toEqual(["openai"]);
    expect(open.mock.calls[0]?.[0]).toMatchObject({
      apiKey: "fake-own-key",
      model: "gpt-live",
      voiceId: "halo",
    });
    expect(admitSpeech).not.toHaveBeenCalled();
  });
  it("takes a call back only on the service it began on", async () => {
    const { d, open, create } = setup();
    open.mockRejectedValueOnce(new adapters.VoiceProviderUnavailableError());
    const { account } = await openInAppRealtime(d, actor, request);
    create.mockClear();
    await openInAppRealtime(d, actor, request, account);
    expect(create.mock.calls.map(([id]) => id)).toEqual(["openai"]);
    d.env!.deploymentVoice!.liveFallbacks = [];
    await expect(openInAppRealtime(d, actor, request, account)).rejects.toThrow(
      "Your voice settings changed during the call.",
    );
    expect(create).toHaveBeenCalledOnce();
  });
  it("lets a metered session hand work over", async () => {
    const { d, open } = setup();
    open.mockResolvedValueOnce({ delegates: true, close: vi.fn() });
    expect((await openInAppRealtime(d, actor, request)).session).toMatchObject({ delegates: true });
  });
  it("skips unapproved providers before connecting or reserving", async () => {
    const { d, open, create } = setup(["google", "xai"]);
    open.mockRejectedValueOnce(new adapters.VoiceProviderUnavailableError());
    expect((await openInAppRealtime(d, actor, request)).provider).toBe("xai");
    expect(settleSpeech).not.toHaveBeenCalled();
    expect(create.mock.calls.map(([id]) => id)).toEqual(["google", "xai"]);
    expect(vi.mocked(admitSpeech).mock.calls.map((call) => call[2])).toEqual(["google", "xai"]);
  });
  it("releases only a cancellation before dispatch", async () => {
    const { d, open } = setup();
    const controller = new AbortController();
    vi.mocked(admitSpeech).mockImplementationOnce(async () => {
      controller.abort();
      return "00000000-0000-4000-8000-000000000002";
    });
    await expect(
      openInAppRealtime(d, actor, { ...request, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(open).not.toHaveBeenCalled();
    expect(settleSpeech).toHaveBeenCalledWith(d.prisma, "00000000-0000-4000-8000-000000000002", {
      model: adapters.defaultLiveRate("google")!.model,
      unit: "seconds",
      units: 0,
    });
  });
  it("stops on rejection, cancellation or a failed allowance check", async () => {
    const { d, open } = setup();
    open.mockRejectedValueOnce(new adapters.VoiceProviderRefusedError("invalid", 403));
    await expect(openInAppRealtime(d, actor, request)).rejects.toThrow("invalid");
    const controller = new AbortController();
    open.mockImplementationOnce(async () => {
      controller.abort();
      throw new adapters.VoiceProviderUnavailableError();
    });
    await expect(
      openInAppRealtime(d, actor, { ...request, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(settleSpeech).toHaveBeenCalledTimes(1);
    vi.mocked(admitSpeech).mockRejectedValueOnce(new Error("allowance"));
    await expect(openInAppRealtime(d, actor, request)).rejects.toThrow("allowance");
    expect(open).toHaveBeenCalledTimes(2);
  });
});
