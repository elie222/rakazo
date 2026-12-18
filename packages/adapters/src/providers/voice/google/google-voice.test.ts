import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleVoiceProvider } from "./google-voice.js";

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
