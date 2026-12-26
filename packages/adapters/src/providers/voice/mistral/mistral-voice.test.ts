import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MistralVoiceProvider, mistralVoice } from "./mistral-voice.js";

const context: AdapterContext = {
  operationId: "test-operation",
  traceId: "test-trace",
  spaceId: "test-space",
  userId: "test-user",
  signal: new AbortController().signal,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubFetch(...responses: Array<() => Response>) {
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const next = responses.length > 1 ? responses.shift()! : responses[0]!;
    return next();
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const body = (fetch: ReturnType<typeof stubFetch>, call = 0) =>
  JSON.parse(String(fetch.mock.calls[call]![1]?.body));

const MPEG = Uint8Array.from([0xff, 0xfb, 0x90, 0x00]);

describe("MistralVoiceProvider", () => {
  it("checks the key against the models endpoint", async () => {
    const fetch = stubFetch(() => new Response("{}", { status: 401 }));
    const result = await new MistralVoiceProvider().verify("bad", context);
    expect(result.ok).toBe(false);
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.mistral.ai/v1/models");
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get("authorization")).toBe("Bearer bad");
  });

  it("lists preset slugs and custom voice ids across pages", async () => {
    const fetch = stubFetch(
      () =>
        Response.json({
          data: [
            {
              id: "voice-478",
              slug: "voice_478",
              name: "Sheila",
              languages: ["en"],
              gender: "female",
            },
            { id: "voice-478", slug: "voice_478", name: "Sheila again", languages: ["en"] },
          ],
          next_page_token: "page-2",
        }),
      () =>
        Response.json({
          data: [
            { id: "custom-1", slug: null, name: "Support agent", languages: ["pt"], gender: null },
          ],
          next_page_token: null,
        }),
    );
    const voices = await new MistralVoiceProvider().listVoices("key", context);
    expect(voices).toEqual([
      { id: "voice_478", label: "Sheila", description: "en · female" },
      { id: "custom-1", label: "Support agent", description: "pt" },
    ]);
    const first = new URL(String(fetch.mock.calls[0]![0]));
    expect(first.origin + first.pathname).toBe("https://api.mistral.ai/v2/audio/voices");
    expect(first.searchParams.get("page_size")).toBe("100");
    expect(first.searchParams.get("type")).toBe("all");
    const second = new URL(String(fetch.mock.calls[1]![0]));
    expect(second.searchParams.get("page_token")).toBe("page-2");
  });

  it.each([
    ["pt-BR", "pt"],
    ["fil-PH", "fil"],
    ["tl-PH", "fil"],
    ["nb-NO", "no"],
    ["nn-NO", "no"],
  ])("normalizes voice filter language %s", async (language, expected) => {
    const fetch = stubFetch(() => Response.json({ data: [], next_page_token: null }));
    await new MistralVoiceProvider().listVoices("key", context, { language });
    const url = new URL(String(fetch.mock.calls[0]![0]));
    expect(url.searchParams.get("language")).toBe(expected);
  });

  it("speaks by decoding the base64 audio Mistral returns", async () => {
    const fetch = stubFetch(() =>
      Response.json(
        { audio_data: Buffer.from(MPEG).toString("base64") },
        { headers: { "mistral-correlation-id": "req-1" } },
      ),
    );
    const clip = await new MistralVoiceProvider().synthesize(
      { text: "Olá", voiceId: "voice_478", apiKey: "key" },
      context,
    );
    expect(clip).toMatchObject({
      bytes: MPEG,
      mimeType: "audio/mpeg",
      providerRequestId: "req-1",
    });
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.mistral.ai/v1/audio/speech");
    expect(body(fetch)).toEqual({
      model: "voxtral-mini-tts-3-0",
      voice_id: "voice_478",
      input: "Olá",
      response_format: "mp3",
    });
  });

  it("keeps speech on Voxtral 3 even when an override is supplied", async () => {
    const fetch = stubFetch(() =>
      Response.json({ audio_data: Buffer.from(MPEG).toString("base64") }),
    );
    const clip = await new MistralVoiceProvider().synthesize(
      { text: "Hi", voiceId: "voice_478", apiKey: "key", model: "voxtral-mini-tts-2603" },
      context,
    );
    expect(clip.bytes).toEqual(MPEG);
    expect(body(fetch).model).toBe("voxtral-mini-tts-3-0");
  });

  it("refuses missing or malformed audio", async () => {
    stubFetch(() => Response.json({}));
    await expect(
      new MistralVoiceProvider().synthesize({ text: "Hi", voiceId: "v", apiKey: "key" }, context),
    ).rejects.toThrow("did not return audio");

    stubFetch(() => Response.json({ audio_data: "!!!!" }));
    await expect(
      new MistralVoiceProvider().synthesize({ text: "Hi", voiceId: "v", apiKey: "key" }, context),
    ).rejects.toThrow("invalid audio");
  });

  it("speaks clips too large for the shared JSON cap", async () => {
    const longClip = new Uint8Array(900_000).fill(0xff);
    stubFetch(() => Response.json({ audio_data: Buffer.from(longClip).toString("base64") }));
    const clip = await new MistralVoiceProvider().synthesize(
      { text: "Olá", voiceId: "voice_478", apiKey: "key" },
      context,
    );
    expect(clip.bytes).toEqual(longClip);
    expect(clip.mimeType).toBe("audio/mpeg");
  });

  it("surfaces Mistral's refusal when speaking", async () => {
    stubFetch(() => Response.json({ message: "Voice not found" }, { status: 404 }));
    await expect(
      new MistralVoiceProvider().synthesize(
        { text: "Hi", voiceId: "missing", apiKey: "key" },
        context,
      ),
    ).rejects.toThrow("Voice not found");
  });

  it("transcribes with the fixed model, seconds, language hint and request ID", async () => {
    const fetch = stubFetch(() =>
      Response.json(
        {
          model: "voxtral-mini-transcribe-3",
          text: " olá mundo ",
          language: null,
          usage: { prompt_audio_seconds: 34 },
        },
        { headers: { "x-kong-request-id": "req-stt" } },
      ),
    );
    const result = await new MistralVoiceProvider().transcribe(
      {
        audio: new Uint8Array([1]),
        mimeType: "audio/webm",
        apiKey: "key",
        language: "pt-BR",
        model: "voxtral-mini-2507",
      },
      context,
    );
    expect(result).toEqual({
      text: "olá mundo",
      providerRequestId: "req-stt",
      usage: { model: "voxtral-mini-transcribe-3", unit: "seconds", units: 34 },
    });
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.mistral.ai/v1/audio/transcriptions");
    const form = fetch.mock.calls[0]![1]?.body as FormData;
    expect(form.get("model")).toBe("voxtral-mini-transcribe-3");
    expect(form.get("language")).toBe("pt");
    expect((form.get("file") as File).name).toBe("speech.webm");
  });

  it.each([
    ["fil-PH", "tl"],
    ["tl-PH", "tl"],
    ["nb-NO", "no"],
    ["nn-NO", "no"],
    ["yue", "yue"],
  ])("normalizes transcription language %s", async (language, expected) => {
    const fetch = stubFetch(() => Response.json({ text: "hi", usage: {} }));
    await new MistralVoiceProvider().transcribe(
      { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: "key", language },
      context,
    );
    const form = fetch.mock.calls[0]![1]?.body as FormData;
    expect(form.get("language")).toBe(expected);
  });

  it.each([undefined, "", "not a tag", "he-IL", "xx-ZZ"])(
    "leaves transcription language detection to Mistral for %j",
    async (language) => {
      const fetch = stubFetch(() => Response.json({ text: "hi", usage: {} }));
      const result = await new MistralVoiceProvider().transcribe(
        { audio: new Uint8Array([1]), mimeType: "audio/webm", apiKey: "key", language },
        context,
      );
      expect(result).toEqual({ text: "hi" });
      const form = fetch.mock.calls[0]![1]?.body as FormData;
      expect(form.has("language")).toBe(false);
    },
  );

  it("can use the account's Models connection and meters transcription in seconds", () => {
    expect(mistralVoice.catalog).toMatchObject({
      modelConnection: true,
      transcribe: true,
    });
    expect(mistralVoice.catalog).not.toHaveProperty("speechModel");
    expect(mistralVoice).toMatchObject({
      synthesisModel: "voxtral-mini-tts-3-0",
      transcriptionModel: "voxtral-mini-transcribe-3",
    });
    expect(mistralVoice.transcriptionUsageUnit?.("voxtral-mini-transcribe-3")).toBe("seconds");
    expect(new MistralVoiceProvider().describe()).toMatchObject({
      id: "mistral",
      capabilities: { catalog: true, synthesize: true, transcribe: true },
    });
  });
});
