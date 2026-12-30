import { describe, expect, it } from "vitest";
import { googleLiveMeter } from "../providers/voice/google/realtime-usage.js";
import { openAiLiveMeter } from "../providers/voice/openai/realtime-usage.js";

describe("live call pricing", () => {
  it("counts thinking separately from Gemini audio and rejects incomplete turns", () => {
    const meter = googleLiveMeter("test");
    expect(meter.read()).toBeUndefined();
    const usage = {
      promptTokenCount: 12,
      responseTokenCount: 4,
      thoughtsTokenCount: 2,
      promptTokensDetails: [
        { modality: "TEXT", tokenCount: 9 },
        { modality: "AUDIO", tokenCount: 3 },
      ],
      responseTokensDetails: [{ modality: "AUDIO", tokenCount: 4 }],
    };
    meter.record(usage);
    meter.started(1);
    meter.started(1);
    expect(meter.read()).toBeUndefined();
    meter.record(usage);
    expect(meter.read()).toMatchObject({
      estimatedMicros: 131,
      outputTextTokens: 4,
      outputAudioTokens: 8,
    });
    meter.record({ ...usage, promptTokenCount: 100 });
    expect(meter.read()).toBeUndefined();
  });
  it.each(["gemini-4-live", "gemini-3.8-live", "models/gemini-4-live"] as const)(
    "prices %s with Gemini 4 and 3.8 Live token rates",
    (model) => {
      const meter = googleLiveMeter(model);
      meter.record({
        promptTokenCount: 14,
        responseTokenCount: 4,
        thoughtsTokenCount: 2,
        promptTokensDetails: [
          { modality: "TEXT", tokenCount: 9 },
          { modality: "AUDIO", tokenCount: 3 },
          { modality: "IMAGE", tokenCount: 2 },
        ],
        responseTokensDetails: [{ modality: "AUDIO", tokenCount: 4 }],
      });
      // 9*0.75 + 3*3 + 2*1 + 2*4.50 + 4*12 = 74.75, rounded up once per session.
      expect(meter.read()).toMatchObject({ estimatedMicros: 75, model });
    },
  );
  it.each([
    [false, 168],
    [true, 50],
  ] as const)(
    "prices cached inputs once and adds transcription separately (mini: %s)",
    (mini, expected) => {
      const meter = openAiLiveMeter("test", mini);
      meter.record("input_audio_buffer.committed", undefined, "caller");
      const transcript = {
        input_token_details: { audio_tokens: 2, text_tokens: 1 },
        output_tokens: 1,
      };
      const response = {
        input_tokens: 8,
        output_tokens: 3,
        input_token_details: {
          audio_tokens: 3,
          text_tokens: 3,
          image_tokens: 2,
          cached_tokens: 5,
          cached_tokens_details: { audio_tokens: 2, text_tokens: 2, image_tokens: 1 },
        },
        output_token_details: { audio_tokens: 1, text_tokens: 2, reasoning_tokens: 1 },
      };
      meter.record("response.done", response);
      expect(meter.read()).toBeUndefined();
      meter.record("conversation.item.input_audio_transcription.completed", transcript, "caller");
      expect(meter.read()).toMatchObject({
        cachedTokens: 5,
        inputAudioTokens: 1,
        inputTextTokens: 1,
        inputImageTokens: 1,
        estimatedMicros: expected,
      });
      meter.record("response.created", undefined, "second");
      expect(meter.read()).toBeUndefined();
      meter.record("response.output_audio.delta", undefined, "third");
      meter.record("response.done", response, "second");
      expect(meter.read()).toBeUndefined();
      meter.record("response.done", response, "third");
      expect(meter.read()?.outputAudioTokens).toBe(3);
      meter.record("input_audio_buffer.committed", undefined, "a");
      meter.record("conversation.item.input_audio_transcription.delta", undefined, "b");
      meter.record("conversation.item.input_audio_transcription.completed", transcript, "a");
      expect(meter.read()).toBeUndefined();
      meter.record("conversation.item.input_audio_transcription.completed", transcript, "b");
      expect(meter.read()?.transcriptionMicros).toBe(36.75);
      meter.record("response.done", { ...response, input_tokens: 9 });
      expect(meter.read()).toBeUndefined();
    },
  );
});
