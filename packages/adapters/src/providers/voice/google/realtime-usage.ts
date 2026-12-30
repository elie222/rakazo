import { z } from "zod";
import { liveMeter } from "../../../voice/live-usage.js";

const count = z.number().int().nonnegative();
const details = z.array(
  z.object({ modality: z.enum(["TEXT", "AUDIO", "VIDEO", "IMAGE"]), tokenCount: count }),
);
const usage = z.object({
  promptTokenCount: count,
  responseTokenCount: count,
  promptTokensDetails: details,
  responseTokensDetails: details,
  thoughtsTokenCount: count.optional().default(0),
});
function googleLivePrices(model: string) {
  const id = model.startsWith("models/") ? model.slice("models/".length) : model;
  if (id === "gemini-4-live" || id === "gemini-3.8-live") {
    return { textIn: 0.75, audioIn: 3, imageIn: 1, textOut: 4.5, audioOut: 12 };
  }
  return { textIn: 0.5, audioIn: 3, imageIn: 3, textOut: 2, audioOut: 12 };
}

export function googleLiveMeter(model: string) {
  const meter = liveMeter(model);
  const prices = googleLivePrices(model);
  let pendingTurn: number | undefined;
  return {
    started(turn: number) {
      if (pendingTurn !== undefined && pendingTurn !== turn) meter.invalidate();
      pendingTurn = turn;
    },
    read: () => (pendingTurn === undefined ? meter.read() : undefined),
    record(raw: unknown) {
      pendingTurn = undefined;
      const parsed = usage.safeParse(raw);
      if (!parsed.success) return meter.invalidate();
      const {
        promptTokensDetails: input,
        responseTokensDetails: output,
        thoughtsTokenCount,
      } = parsed.data;
      const tokens = (entries: typeof input, modality: string) =>
        entries.reduce((sum, d) => sum + (d.modality === modality ? d.tokenCount : 0), 0);
      const inputAudioTokens = tokens(input, "AUDIO");
      const inputImageTokens = tokens(input, "IMAGE") + tokens(input, "VIDEO");
      const inputTextTokens = tokens(input, "TEXT");
      const outputAudioTokens = tokens(output, "AUDIO");
      const text = tokens(output, "TEXT");
      if (
        inputAudioTokens + inputImageTokens + inputTextTokens !== parsed.data.promptTokenCount ||
        outputAudioTokens + text !== parsed.data.responseTokenCount
      )
        return meter.invalidate();
      const outputTextTokens = text + thoughtsTokenCount;
      meter.add({
        inputAudioTokens,
        inputImageTokens,
        inputTextTokens,
        outputAudioTokens,
        outputTextTokens,
        cachedTokens: 0,
        estimatedMicros:
          inputTextTokens * prices.textIn +
          inputAudioTokens * prices.audioIn +
          inputImageTokens * prices.imageIn +
          outputTextTokens * prices.textOut +
          outputAudioTokens * prices.audioOut,
      });
    },
  };
}
