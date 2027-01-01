import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportMobileError } from "../platform/monitoring";
import { getAppleSpeechRecognizer } from "./apple-speech-recognizer";
import type { SpeechRecognizer } from "./dictation";
import {
  END_OF_SPEECH_GRACE_MS,
  ENDPOINT_SILENCE_MS,
  finishListening,
  listen,
  QUIET_RESTART_MS,
  setSpeechRecognizer,
  stop,
} from "./dictation";
import { getTinyAsrRecognizer } from "./tinyasr-recognizer";

vi.mock("../platform/monitoring", () => ({ reportMobileError: vi.fn() }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
const models = vi.hoisted(() => ({ downloaded: true, download: vi.fn(async () => {}) }));
vi.mock("expo-file-system", () => ({
  Paths: { document: "" },
  Directory: class {
    exists = true;
  },
  File: class {
    static downloadFileAsync = models.download;
    exists = models.downloaded;
    uri = "";
  },
}));

type Listener = (payload: never) => void;

/** Longest restart delay the module backs off to. */
const RESTART_CAP_MS = 2_000;

const CALL_SESSION = {
  category: "playAndRecord",
  categoryOptions: ["mixWithOthers", "defaultToSpeaker", "allowBluetooth"],
  mode: "default",
};

function fakeRecognizer() {
  const listeners = new Map<string, Set<Listener>>();
  const start = vi.fn();
  const abort = vi.fn();
  const recognizer: SpeechRecognizer = {
    start,
    stop: vi.fn(),
    abort,
    isRecognitionAvailable: () => true,
    requestPermissionsAsync: async () => ({ granted: true }),
    getSupportedLocales: async () => ({ locales: [] }),
    getAudioSessionCategoryAndOptionsIOS: () => CALL_SESSION,
    addListener: (event, listener) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener as Listener);
      listeners.set(event, set);
      return {
        remove: () => {
          set.delete(listener as Listener);
        },
      };
    },
  };
  const emit = (event: string, payload: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])])
      (listener as (p: unknown) => void)(payload);
  };
  return {
    recognizer,
    start,
    abort,
    hear: (transcript: string, isFinal = false) =>
      emit("result", { isFinal, results: [{ transcript, confidence: 0.9 }] }),
    end: () => emit("end", null),
    fail: (error: string) => emit("error", { error, message: error }),
    speechStart: () => emit("speechstart", null),
    speechEnd: () => emit("speechend", null),
    volume: (value: number) => emit("volumechange", { value }),
  };
}

/** Delay a recognizer took to finalise a phrase after reporting the end of speech. */
const FINAL_AFTER_SPEECH_END_MS = 400;

let fake: ReturnType<typeof fakeRecognizer>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(reportMobileError).mockClear();
  fake = fakeRecognizer();
  setSpeechRecognizer(fake.recognizer);
});

afterEach(() => {
  stop();
  setSpeechRecognizer(null);
  vi.useRealTimers();
});

describe("mobile dictation", () => {
  it("uses the supported iOS regional fallback", async () => {
    const locales = vi.fn(async () => ({ locales: ["es-ES", "es-MX"] }));
    fake.recognizer.getSupportedLocales = locales;
    await listen({ lang: "es-AR", onFinal: vi.fn() });
    expect(locales).toHaveBeenCalledWith({});
    expect(fake.start).toHaveBeenCalledWith(expect.objectContaining({ lang: "es-MX" }));
  });

  it("keeps the requested locale when the supported list fails", async () => {
    fake.recognizer.getSupportedLocales = async () => {
      throw new Error("Unavailable");
    };
    await listen({ lang: "es-CL", onFinal: vi.fn() });
    expect(fake.start).toHaveBeenCalledWith(expect.objectContaining({ lang: "es-CL" }));
  });

  it("retries fetching supported locales after a failure", async () => {
    const locales = vi
      .fn<SpeechRecognizer["getSupportedLocales"]>()
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValueOnce({ locales: ["es-ES", "es-MX"] });
    fake.recognizer.getSupportedLocales = locales;
    await listen({ lang: "es-AR", onFinal: vi.fn() });
    expect(fake.start).toHaveBeenLastCalledWith(expect.objectContaining({ lang: "es-AR" }));
    await listen({ lang: "es-AR", onFinal: vi.fn() });
    expect(locales).toHaveBeenCalledTimes(2);
    expect(fake.start).toHaveBeenLastCalledWith(expect.objectContaining({ lang: "es-MX" }));
  });

  it("closes a mic that hears nothing within its own endpoint", async () => {
    const onGiveUp = vi.fn();
    await listen({ onFinal: vi.fn(), onGiveUp, endpointMs: 30_000 });
    vi.advanceTimersByTime(29_999);
    expect(onGiveUp).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onGiveUp).toHaveBeenCalledWith("idle");
  });

  it("withdraws a discarded interim phrase without extending the composer's pause", async () => {
    const onInterim = vi.fn();
    const onGiveUp = vi.fn();
    await listen({ onFinal: vi.fn(), onInterim, onGiveUp, endpointMs: 30_000 });
    fake.hear("provisional");
    vi.advanceTimersByTime(1_000);
    fake.hear("", true);
    expect(onInterim).toHaveBeenLastCalledWith("");
    vi.advanceTimersByTime(29_000);
    expect(onGiveUp).toHaveBeenCalledWith("idle");
  });

  it("does not count a repeated result as new words against its own endpoint", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    fake.hear("buy milk");
    for (let repeat = 0; repeat < 3; repeat += 1) {
      vi.advanceTimersByTime(10_000);
      fake.hear("buy milk");
    }
    expect(onFinal).toHaveBeenCalledWith("buy milk");
  });

  it("does not count a final that only respaces the words as new words", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    fake.hear("buy  milk");
    vi.advanceTimersByTime(20_000);
    fake.hear("buy  milk", true);
    vi.advanceTimersByTime(10_000);
    expect(onFinal).toHaveBeenCalledWith("buy milk");
  });

  it("restarts through a quiet pause until its own endpoint ends it", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    fake.hear("buy milk", true);
    // The recognizer ends on its own again and again while nothing is said.
    for (let ended = 0; ended < 8; ended += 1) {
      fake.end();
      vi.advanceTimersByTime(RESTART_CAP_MS);
    }
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(onFinal).toHaveBeenCalledWith("buy milk");
  });

  it("keeps listening through pauses shorter than its endpoint until finished", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    fake.hear("buy milk", true);
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS * 5);
    fake.hear("and eggs");
    expect(onFinal).not.toHaveBeenCalled();
    finishListening();
    expect(onFinal).toHaveBeenCalledWith("buy milk and eggs");
    expect(fake.abort).toHaveBeenCalled();
  });

  it("keeps the call's current audio session only when a call is listening", async () => {
    await listen({ onFinal: vi.fn(), call: true });
    expect(fake.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ iosCategory: CALL_SESSION }),
    );
  });

  it("reports the microphone's loudness from 0 to 1 only to a caller that follows it", async () => {
    await listen({ onFinal: vi.fn() });
    expect(fake.start.mock.lastCall?.[0].volumeChangeEventOptions).toBeUndefined();
    const onLevel = vi.fn();
    await listen({ onFinal: vi.fn(), onLevel });
    expect(fake.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        volumeChangeEventOptions: expect.objectContaining({ enabled: true }),
      }),
    );
    for (const value of [-2, 5, 12]) fake.volume(value);
    expect(onLevel.mock.calls).toEqual([[0], [0.5], [1]]);
  });

  it("ends the turn only after the silence window, not on the recognizer's own final", async () => {
    const onFinal = vi.fn();
    const interims: string[] = [];
    await listen({ onFinal, onInterim: (text) => interims.push(text) });
    expect(fake.start).toHaveBeenCalledWith({
      lang: "en-US",
      interimResults: true,
      continuous: true,
    });

    fake.hear("how is the");
    fake.hear("how is the", true);
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS - 400);
    expect(onFinal).not.toHaveBeenCalled();

    fake.hear("deploy going");
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS - 1);
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(onFinal).toHaveBeenCalledWith("how is the deploy going");
    expect(interims).toEqual(["how is the", "how is the", "how is the deploy going"]);
  });

  it("ends the turn a short grace after the recognizer reports the end of speech and its final", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, call: true });
    fake.hear("how is the");
    fake.speechEnd();
    // The recognizer is still catching up on the same phrase.
    fake.hear("how is the deploy going");
    vi.advanceTimersByTime(FINAL_AFTER_SPEECH_END_MS);
    fake.hear("how is the deploy going", true);
    vi.advanceTimersByTime(END_OF_SPEECH_GRACE_MS - 1);
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFinal).toHaveBeenCalledExactlyOnceWith("how is the deploy going");
    expect(fake.abort).toHaveBeenCalled();
  });

  it("ends the turn a short grace after an end of speech that follows the final", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, call: true });
    fake.hear("status please", true);
    vi.advanceTimersByTime(100);
    fake.speechEnd();
    vi.advanceTimersByTime(END_OF_SPEECH_GRACE_MS - 1);
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFinal).toHaveBeenCalledExactlyOnceWith("status please");
  });

  it("waits the full silence window when the caller keeps talking after the final", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, call: true });
    fake.hear("buy milk");
    fake.speechEnd();
    fake.hear("buy milk", true);
    vi.advanceTimersByTime(300);
    fake.hear("and");
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS - 1);
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFinal).toHaveBeenCalledExactlyOnceWith("buy milk and");
  });

  it("waits the full silence window when a new phrase arrives straight as a final", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, call: true });
    fake.speechEnd();
    fake.hear("buy milk", true);
    vi.advanceTimersByTime(300);
    fake.hear("and eggs", true);
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS - 1);
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFinal).toHaveBeenCalledExactlyOnceWith("buy milk and eggs");
  });

  it("waits the full silence window when the recognizer hears speech start again", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, call: true });
    fake.hear("buy milk");
    fake.speechEnd();
    fake.hear("buy milk", true);
    vi.advanceTimersByTime(300);
    fake.speechStart();
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS - 300 - 1);
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFinal).toHaveBeenCalledExactlyOnceWith("buy milk");
  });

  it("shortens the gap again once the next phrase also ends", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, call: true });
    fake.speechEnd();
    fake.hear("buy milk", true);
    vi.advanceTimersByTime(300);
    fake.hear("and eggs");
    // A final alone, the recognizer's breath boundary, is not enough.
    fake.hear("and eggs", true);
    vi.advanceTimersByTime(END_OF_SPEECH_GRACE_MS);
    expect(onFinal).not.toHaveBeenCalled();
    fake.speechEnd();
    vi.advanceTimersByTime(END_OF_SPEECH_GRACE_MS - 1);
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFinal).toHaveBeenCalledExactlyOnceWith("buy milk and eggs");
  });

  it.each([
    ["only a final", () => fake.hear("status please", true)],
    [
      "only the end of speech",
      () => {
        fake.hear("status please");
        fake.speechEnd();
      },
    ],
    [
      "both, then the recognizer ends",
      () => {
        fake.speechEnd();
        fake.hear("status please", true);
        fake.end();
      },
    ],
  ])("keeps the full silence window when the recognizer reports %s", async (_case, report) => {
    const onFinal = vi.fn();
    await listen({ onFinal, call: true });
    report();
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS - 1);
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFinal).toHaveBeenCalledExactlyOnceWith("status please");
  });

  it("never shortens a pause limit the caller chose", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    fake.hear("buy");
    fake.speechEnd();
    fake.hear("buy milk", true);
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS * 5);
    expect(onFinal).not.toHaveBeenCalled();
  });

  it("restarts a session that reports nothing for too long", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    vi.advanceTimersByTime(QUIET_RESTART_MS - 1);
    expect(fake.abort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fake.abort).toHaveBeenCalledOnce();

    fake.end();
    vi.advanceTimersByTime(250);
    expect(fake.start).toHaveBeenCalledTimes(2);
    expect(onFinal).not.toHaveBeenCalled();
  });

  it("restarts a quiet session that keeps reporting empty results", async () => {
    await listen({ onFinal: vi.fn() });
    for (let elapsed = 0; elapsed < QUIET_RESTART_MS; elapsed += 5_000) {
      vi.advanceTimersByTime(5_000);
      fake.hear("");
    }
    expect(fake.abort).toHaveBeenCalledOnce();
  });

  it("keeps a session that is hearing the caller", async () => {
    await listen({ onFinal: vi.fn() });
    vi.advanceTimersByTime(QUIET_RESTART_MS - 100);
    fake.hear("still there");
    vi.advanceTimersByTime(100);
    expect(fake.abort).not.toHaveBeenCalled();
  });

  it("restarts a session that ended mid-turn and carries the words already heard", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    fake.hear("hello there");

    fake.end();
    expect(onFinal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(fake.start).toHaveBeenCalledTimes(2);

    fake.hear("friend");
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);
    expect(onFinal).toHaveBeenCalledWith("hello there friend");
  });

  it("merges words a restarted session replays, but keeps a repeat within one session", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    fake.hear("no", true);
    fake.hear("no, call me");
    fake.end();
    vi.advanceTimersByTime(250);

    fake.hear("call me later");
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);
    expect(onFinal).toHaveBeenCalledWith("no no, call me later");
  });

  it("keeps words spoken after the replay once a restarted session finalises it", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    fake.hear("tell me go go");
    fake.end();
    vi.advanceTimersByTime(250);

    fake.hear("go", true);
    fake.hear("go now", true);
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);
    expect(onFinal).toHaveBeenCalledWith("tell me go go go now");
  });

  it("keeps a repeat after a restarted session closes its first phrase with no words", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    fake.hear("hello");
    fake.end();
    vi.advanceTimersByTime(250);

    fake.hear("hello");
    fake.hear("", true);
    fake.hear("hello again");
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);
    expect(onFinal).toHaveBeenCalledWith("hello hello again");
  });

  it("joins unspaced-script phrases without a space", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    fake.hear("今日は", true);
    fake.hear("天気");
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);
    expect(onFinal).toHaveBeenCalledWith("今日は天気");
  });

  it("joins punctuated unspaced-script phrases without a space", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    fake.hear("今日は雨。", true);
    fake.hear("明日は晴れ", true);
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);
    expect(onFinal).toHaveBeenCalledWith("今日は雨。明日は晴れ");
  });

  it("gives up after restarts that hear nothing", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    fake.hear("half a sentence");
    for (let attempt = 0; attempt < 6; attempt += 1) {
      fake.end();
      vi.advanceTimersByTime(RESTART_CAP_MS);
    }
    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(onFinal).toHaveBeenCalledWith("half a sentence");
  });

  it("notifies the caller when empty restarts give up", async () => {
    const onFinal = vi.fn();
    const onGiveUp = vi.fn();
    await listen({ onFinal, onGiveUp });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      fake.end();
      vi.advanceTimersByTime(RESTART_CAP_MS);
    }
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith("idle");
    expect(reportMobileError).not.toHaveBeenCalled();
    expect(onFinal).not.toHaveBeenCalled();
    expect(fake.abort).toHaveBeenCalled();
    fake.end();
    expect(onGiveUp).toHaveBeenCalledOnce();
  });

  it.each([
    "not-allowed",
    "service-not-allowed",
    "audio-capture",
    "language-not-supported",
    "bad-grammar",
  ])("notifies the caller when recognition fails with %s", async (error) => {
    const onFinal = vi.fn();
    const onGiveUp = vi.fn();
    await listen({ onFinal, onGiveUp });
    fake.fail(error);
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith("failed");
    expect(reportMobileError).toHaveBeenCalledExactlyOnceWith(
      new Error(`Speech recognition stopped: ${error}`),
      "voice.microphone",
      { source: "dictation" },
    );
    expect(onFinal).not.toHaveBeenCalled();
    fake.end();
    vi.advanceTimersByTime(RESTART_CAP_MS);
    expect(fake.start).toHaveBeenCalledOnce();
  });

  it.each(["no-speech", "speech-timeout", "interrupted", "aborted"])(
    "restarts after routine %s without disabling recognition",
    async (error) => {
      const onGiveUp = vi.fn();
      await listen({ onFinal: vi.fn(), onGiveUp });
      fake.fail(error);
      fake.end();
      vi.advanceTimersByTime(250);
      expect(fake.start).toHaveBeenCalledTimes(2);
      expect(onGiveUp).not.toHaveBeenCalled();
    },
  );

  it.each(["client", "busy", "network", "unknown", "too-many-requests"])(
    "delivers a turn after a transient %s error and restart",
    async (error) => {
      const onFinal = vi.fn();
      const onGiveUp = vi.fn();
      await listen({ onFinal, onGiveUp });
      fake.fail(error);
      fake.end();
      vi.advanceTimersByTime(250);
      expect(fake.start).toHaveBeenCalledTimes(2);
      fake.hear("status please");
      vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);
      expect(onFinal).toHaveBeenCalledExactlyOnceWith("status please");
      expect(onGiveUp).not.toHaveBeenCalled();
      expect(reportMobileError).not.toHaveBeenCalled();
    },
  );

  it.each(["network", "client", "busy", "unknown", "too-many-requests"])(
    "fails after empty restarts ending in transient %s errors",
    async (error) => {
      const onFinal = vi.fn();
      const onGiveUp = vi.fn();
      await listen({ onFinal, onGiveUp });
      for (let attempt = 0; attempt < 6; attempt += 1) {
        fake.fail(error);
        expect(onGiveUp).not.toHaveBeenCalled();
        fake.end();
        vi.advanceTimersByTime(RESTART_CAP_MS);
      }
      expect(fake.start).toHaveBeenCalledTimes(6);
      expect(onGiveUp).toHaveBeenCalledExactlyOnceWith("failed");
      expect(onFinal).not.toHaveBeenCalled();
      expect(reportMobileError).toHaveBeenCalledExactlyOnceWith(
        new Error("Speech recognition stopped: transient-restarts"),
        "voice.microphone",
        { source: "dictation" },
      );
    },
  );

  it.each(["no-speech", "speech-timeout"])(
    "stays idle after empty %s restarts even after an earlier transient error",
    async (error) => {
      const onGiveUp = vi.fn();
      await listen({ onFinal: vi.fn(), onGiveUp });
      fake.fail("network");
      fake.end();
      vi.advanceTimersByTime(RESTART_CAP_MS);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        fake.fail(error);
        fake.end();
        vi.advanceTimersByTime(RESTART_CAP_MS);
      }
      expect(fake.start).toHaveBeenCalledTimes(6);
      expect(onGiveUp).toHaveBeenCalledExactlyOnceWith("idle");
      expect(reportMobileError).not.toHaveBeenCalled();
    },
  );

  it("notifies the caller when start throws on restart", async () => {
    const onFinal = vi.fn();
    const onGiveUp = vi.fn();
    await listen({ onFinal, onGiveUp });
    fake.start.mockImplementationOnce(() => {
      throw new Error("recognizer unavailable");
    });
    fake.end();
    vi.advanceTimersByTime(RESTART_CAP_MS);
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith("failed");
    expect(onFinal).not.toHaveBeenCalled();
  });

  it("never starts the recognizer when the signal aborts during loading", async () => {
    const onFinal = vi.fn();
    const controller = new AbortController();
    const listening = listen({ onFinal, signal: controller.signal });
    controller.abort();
    await listening;

    expect(fake.start).not.toHaveBeenCalled();
    expect(onFinal).not.toHaveBeenCalled();
  });

  it("never finalizes an aborted session", async () => {
    const onFinal = vi.fn();
    const controller = new AbortController();
    await listen({ onFinal, signal: controller.signal });
    fake.hear("cancel this");

    controller.abort();
    expect(fake.abort).toHaveBeenCalled();
    fake.hear("and this", true);
    fake.end();
    vi.advanceTimersByTime(10_000);

    expect(onFinal).not.toHaveBeenCalled();
  });

  it("leaves a newer session running when a cancelled request arrives late", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal, signal: new AbortController().signal });
    const cancelled = new AbortController();
    cancelled.abort();

    await listen({ onFinal: vi.fn(), signal: cancelled.signal });
    expect(fake.abort).not.toHaveBeenCalled();
    fake.hear("still here");
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);

    expect(fake.start).toHaveBeenCalledOnce();
    expect(onFinal).toHaveBeenCalledWith("still here");
  });

  it("ends the turn on a permission error instead of hanging on the mic", async () => {
    const onFinal = vi.fn();
    await listen({ onFinal });
    fake.hear("open the door");
    fake.fail("not-allowed");
    expect(onFinal).toHaveBeenCalledWith("open the door");
    expect(reportMobileError).toHaveBeenCalledExactlyOnceWith(
      new Error("Speech recognition stopped: not-allowed"),
      "voice.microphone",
      { source: "dictation" },
    );
  });

  it("removes its abort listener from opts.signal when a turn stops", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    await listen({ onFinal: vi.fn(), signal: controller.signal });
    fake.hear("hello");
    vi.advanceTimersByTime(ENDPOINT_SILENCE_MS);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

type Payload = Record<string, unknown>;

function fakeNative(onStart = () => {}) {
  const listeners = new Map<string, (payload: Payload) => void>();
  return {
    emit: (event: string, payload: Payload) => listeners.get(event)?.(payload),
    module: {
      isNativeAvailable: true,
      decompressGzip: async () => {},
      loadModel: async () => {},
      start: async () => onStart(),
      stop: () => {},
      abort: () => {},
      addListener: (event: string, listener: (payload: Payload) => void) => {
        listeners.set(event, listener);
        return { remove: () => listeners.delete(event) };
      },
    },
  };
}

/** Like the Swift module, every result carries all the words of the running session. */
function appleSpeech() {
  let finals = "";
  const native = fakeNative(() => {
    finals = "";
  });
  vi.stubGlobal("expo", { modules: { RakazoAppleSpeech: native.module } });
  return {
    recognizer: getAppleSpeechRecognizer(),
    hear: (words: string, isFinal = false) => {
      const text = `${finals} ${words}`.trim();
      if (isFinal) finals = text;
      native.emit("onResult", { text, isFinal });
    },
  };
}

/** The TinyASR module reports words that are settled apart from words that may still change. */
function tinyAsr() {
  const native = fakeNative();
  vi.stubGlobal("expo", { modules: { RakazoTinyAsr: native.module } });
  const send = (...events: Payload[]) => native.emit("onEvents", { json: JSON.stringify(events) });
  return {
    recognizer: getTinyAsrRecognizer(),
    send,
    hear: (words: string, isFinal = false) =>
      send(
        isFinal
          ? { type: "commit", words: [{ text: words }] }
          : { type: "partial", open: [{ text: words }] },
      ),
  };
}

describe.each([
  ["Apple speech", appleSpeech],
  ["TinyASR", tinyAsr],
])("mobile dictation with %s", (_name, engine) => {
  it("writes each finalised sentence once", async () => {
    const { recognizer, hear } = engine();
    setSpeechRecognizer(recognizer);
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    hear("Book a table for to");
    hear("Book a table for two.", true);
    hear("");
    hear("Friday at");
    hear("Friday at eight.", true);
    // Live words that the recognizer takes back.
    hear("Um");
    hear("");
    finishListening();
    expect(onFinal).toHaveBeenCalledWith("Book a table for two. Friday at eight.");
  });

  it("keeps hearing after a quiet restart", async () => {
    const { recognizer, hear } = engine();
    setSpeechRecognizer(recognizer);
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    hear("Book a table for two.", true);
    await vi.advanceTimersByTimeAsync(QUIET_RESTART_MS + 1_000);
    hear("Friday at eight.", true);
    finishListening();
    expect(onFinal).toHaveBeenCalledWith("Book a table for two. Friday at eight.");
  });

  it("ends an aborted session once, and never a newer one", async () => {
    const { recognizer } = engine();
    const onEnd = vi.fn();
    const sub = recognizer.addListener("end", onEnd);
    const options = { lang: "en-US", interimResults: true, continuous: true };
    recognizer.start(options);
    recognizer.abort();
    expect(onEnd).not.toHaveBeenCalled();
    await Promise.resolve();
    recognizer.abort();
    await Promise.resolve();
    expect(onEnd).toHaveBeenCalledTimes(1);
    recognizer.start(options);
    recognizer.abort();
    recognizer.start(options);
    await Promise.resolve();
    expect(onEnd).toHaveBeenCalledTimes(1);
    sub.remove();
    recognizer.abort();
  });
});

describe("mobile dictation with TinyASR", () => {
  it("downloads its files once when a restart comes before they are there", async () => {
    const { recognizer } = tinyAsr();
    const options = { lang: "en-US", interimResults: true, continuous: true };
    models.downloaded = false;
    recognizer.start(options);
    recognizer.abort();
    recognizer.start(options);
    await vi.dynamicImportSettled();
    recognizer.abort();
    models.downloaded = true;
    // The model and the voice detector.
    expect(models.download).toHaveBeenCalledTimes(2);
  });

  it("leaves words that may still change out of the final", async () => {
    const { recognizer, send, hear } = tinyAsr();
    setSpeechRecognizer(recognizer);
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    send(
      { type: "commit", words: [{ text: "Book it." }] },
      { type: "partial", open: [{ text: "Fry" }] },
    );
    hear("Friday.");
    finishListening();
    expect(onFinal).toHaveBeenCalledWith("Book it. Friday.");
  });

  it("keeps the new words of a result that also revises earlier ones", async () => {
    const { recognizer, send, hear } = tinyAsr();
    setSpeechRecognizer(recognizer);
    const onFinal = vi.fn();
    await listen({ onFinal, endpointMs: 30_000 });
    hear("book", true);
    hear("friday");
    send({ type: "replace", words: [{ text: "Book" }, { text: "Friday." }] });
    finishListening();
    expect(onFinal).toHaveBeenCalledWith("book Friday.");
  });
});
