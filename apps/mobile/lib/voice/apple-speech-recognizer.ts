import type { SpeechRecognizer } from "./dictation";
import { createSinceLastFinal } from "./since-last-final";

type NativeAppleSpeechModule = {
  isLocaleAvailable(lang: string): Promise<boolean>;
  start(lang: string): Promise<void>;
  stop(): void;
  abort(): void;
  addListener(
    eventName: "onResult" | "onVolume" | "onError" | "onEnd",
    listener: (payload: Record<string, unknown>) => void,
  ): { remove: () => void };
};

type ExpoGlobal = typeof globalThis & {
  expo?: { modules?: Record<string, NativeAppleSpeechModule | undefined> };
};

function getNativeAppleSpeech(): NativeAppleSpeechModule | null {
  return (globalThis as ExpoGlobal).expo?.modules?.RakazoAppleSpeech ?? null;
}

export async function isAppleSpeechAnalyzerAvailable(lang: string): Promise<boolean> {
  const native = getNativeAppleSpeech();
  if (!native) return false;
  try {
    return await native.isLocaleAvailable(lang);
  } catch {
    return false;
  }
}

type EventPayloads = {
  result: { isFinal: boolean; results: { transcript: string }[] };
  end: null;
  error: { error?: string };
  speechstart: null;
  speechend: null;
  volumechange: { value: number };
};

type ListenerMap = {
  [K in keyof EventPayloads]: Set<(payload: EventPayloads[K]) => void>;
};

let sharedRecognizer: SpeechRecognizer | null = null;

/**
 * Adapts iOS 26+ `RakazoAppleSpeech` (`SpeechAnalyzer`) to the `SpeechRecognizer`
 * interface used by `dictation.ts`.
 */
export function getAppleSpeechRecognizer(): SpeechRecognizer {
  if (sharedRecognizer) return sharedRecognizer;

  const listeners: ListenerMap = {
    result: new Set(),
    end: new Set(),
    error: new Set(),
    speechstart: new Set(),
    speechend: new Set(),
    volumechange: new Set(),
  };

  let nativeSubs: { remove: () => void }[] = [];
  let runToken = 0;

  function emit<K extends keyof EventPayloads>(event: K, payload: EventPayloads[K]) {
    for (const fn of [...listeners[event]]) fn(payload);
  }

  function detachNative() {
    for (const sub of nativeSubs) sub.remove();
    nativeSubs = [];
  }

  sharedRecognizer = {
    isRecognitionAvailable() {
      return Boolean(getNativeAppleSpeech());
    },

    async requestPermissionsAsync() {
      const { AudioModule } = await import("expo-audio");
      const result = await AudioModule.requestRecordingPermissionsAsync();
      return { granted: result.granted };
    },

    getAudioSessionCategoryAndOptionsIOS() {
      return {
        category: "playAndRecord",
        categoryOptions: ["defaultToSpeaker"],
        mode: "measurement",
      };
    },

    async getSupportedLocales() {
      return { locales: [] };
    },

    addListener(event, listener) {
      const set = listeners[event] as Set<typeof listener>;
      set.add(listener);
      return {
        remove: () => {
          set.delete(listener);
        },
      };
    },

    start(options) {
      const native = getNativeAppleSpeech();
      if (!native) {
        queueMicrotask(() => {
          emit("error", { error: "service-not-allowed" });
          emit("end", null);
        });
        return;
      }
      const mine = ++runToken;
      const sinceLastFinal = createSinceLastFinal();
      detachNative();
      nativeSubs = [
        native.addListener("onResult", (payload) => {
          if (mine !== runToken) return;
          const isFinal = payload.isFinal === true;
          const words = typeof payload.text === "string" ? payload.text : "";
          const text = sinceLastFinal(words, isFinal);
          if (text !== null) emit("result", { isFinal, results: [{ transcript: text }] });
        }),
        native.addListener("onVolume", (payload) => {
          if (mine !== runToken) return;
          const level = typeof payload.level === "number" ? payload.level : 0;
          emit("volumechange", { value: level * 10 });
        }),
        native.addListener("onError", (payload) => {
          if (mine !== runToken) return;
          const code = typeof payload.error === "string" ? payload.error : "network";
          emit("error", { error: code });
        }),
        native.addListener("onEnd", () => {
          if (mine !== runToken) return;
          detachNative();
          emit("end", null);
        }),
      ];

      void native.start(options.lang || "en-US").catch(() => {
        if (mine !== runToken) return;
        detachNative();
        emit("error", { error: "service-not-allowed" });
        emit("end", null);
      });
    },

    stop() {
      getNativeAppleSpeech()?.stop();
    },

    abort() {
      const running = nativeSubs.length > 0;
      const aborted = ++runToken;
      detachNative();
      getNativeAppleSpeech()?.abort();
      // The native "end" has no listener left, and dictation starts again only after one.
      if (running) {
        queueMicrotask(() => {
          if (aborted === runToken) emit("end", null);
        });
      }
    },
  };

  return sharedRecognizer;
}
