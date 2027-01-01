import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleVoiceProvider, googleVoice } from "./google-voice.js";

const context: AdapterContext = {
  operationId: "test-operation",
  traceId: "test-trace",
  spaceId: "test-space",
  userId: "test-user",
  signal: new AbortController().signal,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Google Gemini call models", () => {
  it("offers Gemini 4 Live and Gemini 3.8 Live without dropping the existing models", () => {
    expect(googleVoice.catalog.realtimeModels).toEqual([
      {
        id: "gemini-2.5-flash-native-audio-preview-12-2025",
        label: "Gemini 2.5 Flash Native Audio",
      },
      { id: "gemini-4-live", label: "Gemini 4 Live" },
      { id: "gemini-3.8-live", label: "Gemini 3.8 Live" },
      { id: "gemini-live-1", label: "Gemini Live 1" },
      { id: "gemini-live-duplex-1", label: "Gemini Live Duplex 1" },
    ]);
    expect(() =>
      googleVoice.validateConnection?.({ plaintext: "test", realtimeModel: "gemini-4-live" }, {}),
    ).not.toThrow();
    expect(() =>
      googleVoice.validateConnection?.({ plaintext: "test", realtimeModel: "gemini-3.8-live" }, {}),
    ).not.toThrow();
    expect(() =>
      googleVoice.validateConnection?.({ plaintext: "test", realtimeModel: "unknown" }, {}),
    ).toThrow("Unknown Gemini Live model");
  });
});

describe("Google Gemini model listing", () => {
  it("lists only generateContent TTS models across pages", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (!url.searchParams.get("pageToken")) {
        return Response.json({
          models: [
            {
              name: "models/gemini-2.5-flash-preview-tts",
              displayName: "Gemini 2.5 Flash Preview TTS",
              supportedGenerationMethods: ["generateContent", "countTokens"],
            },
            {
              name: "models/gemini-2.5-flash",
              displayName: "Gemini 2.5 Flash",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/embedding-tts-001",
              displayName: "Non-generative TTS",
              supportedGenerationMethods: ["embedContent"],
            },
          ],
          nextPageToken: "page-2",
        });
      }
      return Response.json({
        models: [
          {
            name: "models/gemini-3.1-flash-tts-preview",
            displayName: "Gemini 3.1 Flash TTS Preview",
            supportedGenerationMethods: ["generateContent"],
          },
        ],
      });
    });
    vi.stubGlobal("fetch", fetch);

    const models = await new GoogleVoiceProvider().listModels("test-key", context);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(models).toEqual([
      { id: "gemini-2.5-flash-preview-tts", label: "Gemini 2.5 Flash Preview TTS" },
      { id: "gemini-3.1-flash-tts-preview", label: "Gemini 3.1 Flash TTS Preview" },
    ]);
  });
});

it("speaks a reply whose audio is longer than an ordinary JSON answer", async () => {
  const pcm = Buffer.alloc(60 * 24_000 * 2, 1);
  vi.stubGlobal("fetch", async () =>
    Response.json({
      candidates: [
        {
          content: {
            parts: [
              { inlineData: { mimeType: "audio/L16;rate=24000", data: pcm.toString("base64") } },
            ],
          },
        },
      ],
    }),
  );

  const clip = await new GoogleVoiceProvider().synthesize(
    { apiKey: "test-key", text: "A long reply.", voiceId: "Aoede" },
    context,
  );

  expect(clip.mimeType).toBe("audio/wav");
  expect(clip.bytes.byteLength).toBeGreaterThan(pcm.byteLength);
});

it("passes through RIFF/WAVE responses without wrapping trailing metadata chunks as PCM", async () => {
  const wav = Buffer.from([
    ...Buffer.from("RIFF"),
    0x24,
    0x00,
    0x00,
    0x00,
    ...Buffer.from("WAVE"),
    ...Buffer.from("fmt "),
    0x10,
    0x00,
    0x00,
    0x00,
    ...Buffer.alloc(16),
    ...Buffer.from("C2PA"),
    0x04,
    0x00,
    0x00,
    0x00,
    0xaa,
    0xbb,
    0xcc,
    0xdd,
  ]);
  vi.stubGlobal("fetch", async () =>
    Response.json({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: "audio/wav", data: wav.toString("base64") } }],
          },
        },
      ],
    }),
  );

  const clip = await new GoogleVoiceProvider().synthesize(
    { apiKey: "test-key", text: "Sample.", voiceId: "Aoede" },
    context,
  );

  expect(clip.mimeType).toBe("audio/wav");
  expect(Buffer.from(clip.bytes)).toEqual(wav);
});

it.each([
  [200, { candidates: [] }, "missing_audio"],
  [200, { promptFeedback: { blockReason: "SAFETY" } }, "blocked"],
  [200, { candidates: [{ content: { parts: [{ inlineData: { data: "!" } }] } }] }, "invalid_audio"],
  [503, {}, "provider_error"],
] as const)(
  "distinguishes upstream status %i and response %j",
  async (status, body, failureReason) => {
    vi.stubGlobal("fetch", async () => Response.json(body, { status }));
    await expect(
      new GoogleVoiceProvider().synthesize(
        { apiKey: "test-key", text: "Hello", voiceId: "Aoede" },
        context,
      ),
    ).rejects.toMatchObject({ providerStatus: status, failureReason, kind: "SERVICE_UNAVAILABLE" });
  },
);
