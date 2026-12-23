import { t } from "@lingui/core/macro";
import type * as ExpoSpeech from "expo-speech";
import { speechRate } from "../calls/speech-rate-preference";

export async function loadExpoSpeech(): Promise<typeof ExpoSpeech> {
  let Speech: Partial<typeof ExpoSpeech>;
  try {
    Speech = await import("expo-speech");
  } catch (error) {
    throw error instanceof Error ? error : new Error(t`Could not play that clip.`);
  }
  if (typeof Speech.speak !== "function" || typeof Speech.stop !== "function") {
    throw new Error(t`Could not play that clip.`);
  }
  return Speech as typeof ExpoSpeech;
}

export async function speakOneUtterance(
  Speech: typeof ExpoSpeech,
  text: string,
  voice: string | undefined,
  current: () => boolean,
  paused?: () => boolean,
  onPlaybackStart?: () => void,
): Promise<void> {
  let remaining = text;
  while (remaining && current()) {
    const rate = speechRate();
    remaining = await new Promise<string>((resolve, reject) => {
      let restart: number | undefined;
      Speech.speak(remaining, {
        ...(voice ? { voice } : {}),
        rate,
        onStart: () => {
          if (!current()) return;
          if (paused?.()) void Speech.pause();
          else onPlaybackStart?.();
        },
        // Native speech cannot retime an utterance. Continue at the next reported word.
        onBoundary: ({ charIndex }: { charIndex: number }) => {
          if (rate === speechRate() || restart !== undefined || !current() || paused?.()) return;
          restart = charIndex;
          void Speech.stop().catch(reject);
        },
        onDone: () => resolve(""),
        onStopped: () => resolve(restart === undefined ? "" : remaining.slice(restart)),
        onError: (error) => reject(error instanceof Error ? error : new Error(String(error))),
      });
    });
  }
}
