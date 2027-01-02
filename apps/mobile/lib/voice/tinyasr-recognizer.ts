import type { TinyAsrEvent } from "@rakazo/core";
import {
  applyTinyAsrEvents,
  createTinyAsrTranscriptState,
  formatTinyAsrWords,
  resolveTinyAsrTarget,
} from "@rakazo/core";
import type { SpeechRecognizer } from "./dictation";
import { createSinceLastFinal } from "./since-last-final";
import {
  ensureTinyAsrPackDownloaded,
  getNativeTinyAsrModule,
  isTinyAsrNativeAvailable,
} from "./tinyasr-models";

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

/**
 * Adapts the native `RakazoTinyAsr` Expo module to the `SpeechRecognizer` interface
 * used by `apps/mobile/lib/voice/dictation.ts`, so both composer dictation and voice
 * calls share one listening loop.
 */
function createTinyAsrRecognizer(): SpeechRecognizer {
  const listeners: ListenerMap = {
    result: new Set(),
    end: new Set(),
    error: new Set(),
    speechstart: new Set(),
    speechend: new Set(),
    volumechange: new Set(),
  };

  let state = createTinyAsrTranscriptState();
  let nativeSubs: { remove: () => void }[] = [];
  let runToken = 0;

  function emit<K extends keyof EventPayloads>(event: K, payload: EventPayloads[K]) {
    for (const fn of [...listeners[event]]) {
      fn(payload);
    }
  }

  function detachNative() {
    for (const sub of nativeSubs) sub.remove();
    nativeSubs = [];
  }

  return {
    isRecognitionAvailable() {
      return isTinyAsrNativeAvailable();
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
      const native = getNativeTinyAsrModule();
      if (!native?.isNativeAvailable) {
        queueMicrotask(() => {
          emit("error", { error: "service-not-allowed" });
          emit("end", null);
        });
        return;
      }
      const target = resolveTinyAsrTarget(options.lang || "en-US");
      if (!target) {
        queueMicrotask(() => {
          emit("error", { error: "language-not-supported" });
          emit("end", null);
        });
        return;
      }

      const mine = ++runToken;
      state = createTinyAsrTranscriptState();
      const sinceLastFinal = createSinceLastFinal();
      let reported = state.committed;
      const report = (words: string, isFinal: boolean) => {
        const text = sinceLastFinal(words, isFinal);
        if (text !== null) emit("result", { isFinal, results: [{ transcript: text }] });
      };
      detachNative();

      nativeSubs = [
        native.addListener("onEvents", (payload) => {
          if (mine !== runToken) return;
          const raw = typeof payload.json === "string" ? payload.json : "";
          if (!raw) return;
          let events: TinyAsrEvent[];
          try {
            const parsed: unknown = JSON.parse(raw);
            events = Array.isArray(parsed) ? (parsed as TinyAsrEvent[]) : [];
          } catch {
            return;
          }
          const { committed, endOfUtterance } = applyTinyAsrEvents(state, events);
          // A "replace" can revise words already reported: those stay, and only later ones count.
          const words = [...reported, ...state.committed.slice(reported.length)];
          if (committed) report(formatTinyAsrWords(words), true);
          reported = words;
          // Words that may still change are never part of a final.
          report(formatTinyAsrWords([...words, ...state.open, ...state.tail]), false);
          if (endOfUtterance) {
            emit("speechend", null);
          }
        }),
        native.addListener("onVolume", (payload) => {
          if (mine !== runToken) return;
          const level = typeof payload.level === "number" ? payload.level : 0;
          // Map 0..1 to the -2..10 range expected by dictation.ts.
          emit("volumechange", { value: level * 10 });
        }),
        native.addListener("onError", (payload) => {
          if (mine !== runToken) return;
          const code = typeof payload.error === "string" ? payload.error : "audio-capture";
          emit("error", { error: code });
        }),
        native.addListener("onEnd", () => {
          if (mine !== runToken) return;
          detachNative();
          emit("end", null);
        }),
      ];

      void (async () => {
        try {
          const { asrPath, vadPath } = await ensureTinyAsrPackDownloaded(target.pack.file);
          if (mine !== runToken) return;
          await native.loadModel(asrPath, vadPath);
          if (mine !== runToken) return;
          await native.start(target.lang);
        } catch {
          if (mine !== runToken) return;
          detachNative();
          emit("error", { error: "service-not-allowed" });
          emit("end", null);
        }
      })();
    },

    stop() {
      getNativeTinyAsrModule()?.stop();
    },

    abort() {
      const running = nativeSubs.length > 0;
      const aborted = ++runToken;
      detachNative();
      getNativeTinyAsrModule()?.abort();
      // The native "end" has no listener left, and dictation starts again only after one.
      if (running) {
        queueMicrotask(() => {
          if (aborted === runToken) emit("end", null);
        });
      }
    },
  };
}

let sharedTinyAsrRecognizer: SpeechRecognizer | null = null;

export function getTinyAsrRecognizer(): SpeechRecognizer {
  sharedTinyAsrRecognizer ??= createTinyAsrRecognizer();
  return sharedTinyAsrRecognizer;
}
