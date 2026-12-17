import type { LiveVoiceUsage } from "@rakazo/adapter-kit";

// USD per million tokens equals microdollars per token. Round once per session.
export function liveMeter(model: string) {
  const total: LiveVoiceUsage = {
    model,
    estimatedMicros: 0,
    inputAudioTokens: 0,
    inputTextTokens: 0,
    inputImageTokens: 0,
    cachedTokens: 0,
    outputAudioTokens: 0,
    outputTextTokens: 0,
    transcriptionMicros: 0,
  };
  let complete = true;
  let replies = 0;
  return {
    invalidate() {
      complete = false;
    },
    transcription(micros: number) {
      total.transcriptionMicros += micros;
    },
    add(usage: Omit<LiveVoiceUsage, "model" | "transcriptionMicros">) {
      replies++;
      total.inputAudioTokens += usage.inputAudioTokens;
      total.inputTextTokens += usage.inputTextTokens;
      total.inputImageTokens += usage.inputImageTokens;
      total.cachedTokens += usage.cachedTokens;
      total.outputAudioTokens += usage.outputAudioTokens;
      total.outputTextTokens += usage.outputTextTokens;
      total.estimatedMicros += usage.estimatedMicros;
    },
    read() {
      if (!complete || !replies || !total.estimatedMicros) return undefined;
      return {
        ...total,
        estimatedMicros: Math.ceil(total.estimatedMicros + total.transcriptionMicros),
      };
    },
  };
}
