import { z } from "zod";
import { liveMeter } from "../../../voice/live-usage.js";

const count = z.number().int().nonnegative();
const split = z.object({
  audio_tokens: count,
  text_tokens: count,
  image_tokens: count.optional().default(0),
});
const usage = z.object({
  input_tokens: count,
  output_tokens: count,
  input_token_details: split.extend({
    cached_tokens: count,
    cached_tokens_details: split.optional(),
  }),
  output_token_details: split,
});
const transcription = z.object({ input_token_details: split, output_tokens: count });

export function openAiLiveMeter(model: string, mini: boolean) {
  const meter = liveMeter(model);
  // A cancelled reply can finish after its replacement has already started.
  const pendingReplies = new Set<string>();
  const pendingTranscriptions = new Set<string>();
  return {
    read: () => (pendingReplies.size || pendingTranscriptions.size ? undefined : meter.read()),
    record(type: string | undefined, raw: unknown, id = "") {
      if (
        type === "response.created" ||
        type === "response.output_audio.delta" ||
        type === "response.audio.delta"
      ) {
        pendingReplies.add(id);
        return;
      }
      if (
        type === "input_audio_buffer.committed" ||
        type === "conversation.item.input_audio_transcription.delta"
      ) {
        if (!id) return meter.invalidate();
        pendingTranscriptions.add(id);
        return;
      }
      if (type === "conversation.item.input_audio_transcription.failed") return meter.invalidate();
      if (type === "conversation.item.input_audio_transcription.completed") {
        pendingTranscriptions.delete(id);
        const t = transcription.safeParse(raw);
        if (!t.success) return meter.invalidate();
        const input = t.data.input_token_details;
        meter.transcription(
          input.audio_tokens * 3 + input.text_tokens * 1.25 + t.data.output_tokens * 5,
        );
        return;
      }
      if (type !== "response.done") return;
      pendingReplies.delete(id);
      const parsed = usage.safeParse(raw);
      if (!parsed.success) return meter.invalidate();
      const {
        input_token_details: i,
        output_token_details: o,
        input_tokens,
        output_tokens,
      } = parsed.data;
      const cached = i.cached_tokens_details;
      const audio = i.audio_tokens - (cached?.audio_tokens ?? 0);
      const text = i.text_tokens - (cached?.text_tokens ?? 0);
      const image = i.image_tokens - (cached?.image_tokens ?? 0);
      if (
        Math.min(audio, text, image) < 0 ||
        audio + text + image + i.cached_tokens !== input_tokens ||
        i.audio_tokens + i.text_tokens + i.image_tokens !== input_tokens ||
        o.audio_tokens + o.text_tokens !== output_tokens
      )
        return meter.invalidate();
      // Reasoning is already included in output text. Cached counts are a subset of input.
      const cost = mini
        ? audio * 10 +
          text * 0.6 +
          image * 0.8 +
          (cached?.audio_tokens ?? 0) * 0.3 +
          (cached?.text_tokens ?? 0) * 0.06 +
          (cached?.image_tokens ?? 0) * 0.08 +
          o.audio_tokens * 20 +
          o.text_tokens * 2.4
        : audio * 32 +
          text * 4 +
          image * 5 +
          i.cached_tokens * 0.4 +
          o.audio_tokens * 64 +
          o.text_tokens * 24;
      meter.add({
        estimatedMicros: cost,
        inputAudioTokens: audio,
        inputTextTokens: text,
        inputImageTokens: image,
        cachedTokens: i.cached_tokens,
        outputAudioTokens: o.audio_tokens,
        outputTextTokens: o.text_tokens,
      });
    },
  };
}
