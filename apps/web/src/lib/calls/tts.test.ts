import { MAX_VOICE_AUDIO_BYTES, VOICE_RESPONSE_TIMEOUT_MS } from "@rakazo/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canUseDeviceOutput, localVoice } from "./device-voice.js";
import { speechRate } from "./speech-rate-preference.js";
import { Speaker } from "./tts.js";
import { invalidateVoiceConsent } from "./voice-consent.js";

vi.mock("./voice-consent.js", () => ({
  ensureVoiceConsent: vi.fn(async () => undefined),
  invalidateVoiceConsent: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubSelectedSpace(id: string) {
  const store = new Map<string, string>([["rakazo:space-id", id]]);
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  vi.stubGlobal("window", { localStorage });
  vi.stubGlobal("localStorage", localStorage);
  return (next: string) => store.set("rakazo:space-id", next);
}

function stubAudio(play: (audio: { onended: (() => void) | null }) => Promise<void>) {
  const elements: Array<{ src: string }> = [];
  vi.stubGlobal(
    "Audio",
    class {
      src = "";
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        elements.push(this);
      }
      play() {
        return play(this);
      }
      pause() {}
      removeAttribute() {
        this.src = "";
      }
      load() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () => new Response(new Blob(["audio"]), { headers: { "content-type": "audio/mpeg" } }),
    ),
  );
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  return elements;
}

describe("Speaker", () => {
  it("pairs included transcription with an installed voice only when synthesis is unavailable", () => {
    const status = {
      configured: true,
      provider: "example",
      transcribe: true,
      ready: false,
      voiceId: "default",
    };
    expect(canUseDeviceOutput(status, false)).toBe(true);
    expect(canUseDeviceOutput(status, true)).toBe(false);
    expect(canUseDeviceOutput({ ...status, voiceId: "" }, false)).toBe(false);
    expect(canUseDeviceOutput({ ...status, ready: true }, false)).toBe(false);
  });

  it("uses a local voice in the caller's language, never a remote or unrelated voice", () => {
    const remote = { lang: "en-US", localService: false, default: true } as SpeechSynthesisVoice;
    const local = { lang: "en-GB", localService: true, name: "Daniel" } as SpeechSynthesisVoice;
    const novelty = { ...local, name: "Bells", lang: "en-US" };
    const preferred = { ...local, default: true };
    expect(localVoice([remote, novelty, local, preferred], "en-US")).toBe(preferred);
    expect(localVoice([remote, local], "fr-FR")).toBeUndefined();
    expect(localVoice([remote], "en-US")).toBeUndefined();
  });

  it("speaks a call locally in order and cuts off queued speech on hang-up", async () => {
    const voice = { lang: "en-US", localService: true } as SpeechSynthesisVoice;
    const spoken: SpeechSynthesisUtterance[] = [];
    const cancel = vi.fn();
    vi.stubGlobal("window", {
      speechSynthesis: {
        speak: (utterance: SpeechSynthesisUtterance) => spoken.push(utterance),
        cancel,
      },
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        constructor(readonly text: string) {}
      },
    );
    vi.stubGlobal("fetch", vi.fn());
    const speaker = new Speaker();
    const first = speaker.speak("Hello there.", { callId: "call", deviceVoice: voice });
    const second = speaker.queue("How are you?");
    await vi.waitFor(() => expect(spoken).toHaveLength(1));
    expect(spoken[0]).toMatchObject({ voice, lang: "en-US", text: "Hello there." });
    speechRate.set(1.5);
    try {
      spoken[0]?.onend?.(new Event("end") as SpeechSynthesisEvent);
      await first;
      await vi.waitFor(() => expect(spoken).toHaveLength(2));
      expect(spoken[1]?.rate).toBe(1.5);
    } finally {
      speechRate.set(1);
    }
    const third = speaker.queue("Still here?");
    speaker.stop();
    await Promise.all([second, third]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(spoken).toHaveLength(2);
    expect(speaker.state.status).toBe("idle");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("releases stalled device playback when the engine never reports completion", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const speak = vi.fn();
    vi.stubGlobal("window", { speechSynthesis: { speak, cancel } });
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    const speaker = new Speaker();
    const result = speaker.speak("Hello there.", {
      deviceVoice: { lang: "en-US" } as SpeechSynthesisVoice,
    });
    await vi.advanceTimersByTimeAsync(VOICE_RESPONSE_TIMEOUT_MS);
    await result;
    expect(speak).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(speaker.state.status).toBe("idle");
  });

  it("says queued text after what is playing, rendering it meanwhile, without a gap", async () => {
    let finish: () => void = () => undefined;
    stubAudio((audio) => {
      finish = () => audio.onended?.();
      return Promise.resolve();
    });
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: (text: string) => Promise<string[]> },
      "prepare",
    ).mockImplementation(async (text) => [text]);
    const statuses: string[] = [];
    speaker.subscribe((state) => statuses.push(`${state.status}:${state.caption ?? ""}`));

    const first = speaker.queue("Booked.", { botId: "bot-1" });
    await vi.waitFor(() => expect(speaker.state.caption).toBe("Booked."));
    const second = speaker.queue("The hotel is close.");
    // The next clip renders while the first one plays.
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    finish();
    await expect(first).resolves.toBeUndefined();
    await vi.waitFor(() => expect(speaker.state.caption).toBe("The hotel is close."));
    finish();
    await expect(second).resolves.toBeUndefined();

    expect(statuses).toEqual([
      "idle:",
      "preparing:",
      "speaking:Booked.",
      "speaking:The hotel is close.",
      "idle:",
    ]);
  });

  it("starts over when speak replaces what is queued", async () => {
    stubAudio(() => new Promise(() => undefined));
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: (text: string) => Promise<string[]> },
      "prepare",
    ).mockImplementation(async (text) => [text]);

    const queued = speaker.queue("Booked.");
    await vi.waitFor(() => expect(speaker.state.caption).toBe("Booked."));
    const replaced = speaker.speak("Goodbye.");
    await expect(queued).resolves.toBeUndefined();
    await vi.waitFor(() => expect(speaker.state.caption).toBe("Goodbye."));
    speaker.stop();
    await expect(replaced).resolves.toBeUndefined();
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("names the message a queued speech reads once it lands, through the clips still to play", async () => {
    let finish: () => void = () => undefined;
    stubAudio((audio) => {
      finish = () => audio.onended?.();
      return Promise.resolve();
    });
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: (text: string) => Promise<string[]> },
      "prepare",
    ).mockImplementation(async (text) => [text]);

    void speaker.queue("Booked.", { botId: "bot-1", messageId: "progress:run-1" });
    const rest = speaker.queue("The hotel is close.");
    await vi.waitFor(() => expect(speaker.state.caption).toBe("Booked."));
    expect(speaker.isSpeaking("progress:run-1")).toBe(true);

    speaker.relabel("message-1");
    expect(speaker.isSpeaking("message-1")).toBe(true);
    finish();
    await vi.waitFor(() => expect(speaker.state.caption).toBe("The hotel is close."));
    expect(speaker.state.messageId).toBe("message-1");
    finish();
    await rest;
    speaker.relabel("message-2");
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("names the message of new queued speech once the speech before it played to the end", async () => {
    let finish: () => void = () => undefined;
    stubAudio((audio) => {
      finish = () => audio.onended?.();
      return Promise.resolve();
    });
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: (text: string) => Promise<string[]> },
      "prepare",
    ).mockImplementation(async (text) => [text]);

    const opening = speaker.speak("Hi, it's Ada.", { botId: "bot-1" });
    await vi.waitFor(() => expect(speaker.state.caption).toBe("Hi, it's Ada."));
    finish();
    await opening;
    expect(speaker.state).toEqual({ status: "idle" });

    void speaker.queue("Booked.", { botId: "bot-1", messageId: "progress:run-2" });
    await vi.waitFor(() => expect(speaker.state.caption).toBe("Booked."));
    expect(speaker.isSpeaking("progress:run-2")).toBe(true);
  });

  it("plays speech at the chosen speed, and a new speed reaches the clip already playing", async () => {
    let finish: () => void = () => undefined;
    const elements = stubAudio((audio) => {
      finish = () => audio.onended?.();
      return Promise.resolve();
    }) as unknown as Array<{ playbackRate?: number; defaultPlaybackRate?: number }>;
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: (text: string) => Promise<string[]> },
      "prepare",
    ).mockImplementation(async (text) => [text]);
    speechRate.set(1.5);
    try {
      const said = speaker.speak("Booked.");
      await vi.waitFor(() => expect(speaker.state.caption).toBe("Booked."));
      expect(elements[0]).toMatchObject({ playbackRate: 1.5, defaultPlaybackRate: 1.5 });

      speechRate.set(2);
      expect(elements[0]).toMatchObject({ playbackRate: 2, defaultPlaybackRate: 2 });
      expect(elements).toHaveLength(1);
      finish();
      await said;
    } finally {
      speechRate.set(1);
    }
  });

  it("forgets cached disclosure when the server requires current consent", async () => {
    stubAudio(async () => undefined);
    vi.mocked(fetch).mockResolvedValue(
      Response.json(
        { error: "Review voice data sharing before continuing.", code: "AI_CONSENT_REQUIRED" },
        { status: 403 },
      ),
    );
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Synthetic reply"]);
    await expect(speaker.speak("Synthetic reply")).resolves.toBe(
      "Review voice data sharing before continuing.",
    );
    expect(invalidateVoiceConsent).toHaveBeenCalledOnce();
  });
  it("plays every clip through the element a tap unlocked", async () => {
    const played: string[] = [];
    const elements = stubAudio((audio) => {
      played.push((audio as unknown as { src: string }).src);
      if (!(audio as unknown as { src: string }).src.startsWith("data:")) {
        queueMicrotask(() => audio.onended?.());
      }
      return Promise.resolve();
    });
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello.", "Again."]);

    speaker.unlock();
    await expect(speaker.speak("Hello. Again.")).resolves.toBeUndefined();

    expect(elements).toHaveLength(1);
    expect(played).toEqual([expect.stringMatching(/^data:audio\/wav/), "blob:voice", "blob:voice"]);
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("records the voice the server substituted, and clears it on the next clip", async () => {
    stubAudio((audio) => {
      if (!(audio as unknown as { src: string }).src.startsWith("data:")) {
        queueMicrotask(() => audio.onended?.());
      }
      return Promise.resolve();
    });
    const substituted = vi.fn().mockImplementation(
      async () =>
        new Response(new Blob(["audio"]), {
          headers: { "content-type": "audio/mpeg", "x-voice-id": "Vivian" },
        }),
    );
    const plain = vi.fn(
      async () => new Response(new Blob(["audio"]), { headers: { "content-type": "audio/mpeg" } }),
    );
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);

    vi.stubGlobal("fetch", substituted);
    await speaker.speak("Hello.", { voiceId: "alloy" });
    expect(speaker.substitutedVoice).toBe("Vivian");

    vi.stubGlobal("fetch", plain);
    await speaker.speak("Hello.", { voiceId: "Vivian" });
    expect(speaker.substitutedVoice).toBeNull();
  });

  it("does not report a substitution when the server echoes the requested voice", async () => {
    stubAudio((audio) => {
      if (!(audio as unknown as { src: string }).src.startsWith("data:")) {
        queueMicrotask(() => audio.onended?.());
      }
      return Promise.resolve();
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Blob(["audio"]), {
            headers: { "content-type": "audio/mpeg", "x-voice-id": "Vivian" },
          }),
      ),
    );
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);

    await speaker.speak("Hello.", { voiceId: "Vivian" });
    expect(speaker.substitutedVoice).toBeNull();
  });

  it("does not let a superseded clip report a later clip's voice", async () => {
    stubAudio((audio) => {
      if (!(audio as unknown as { src: string }).src.startsWith("data:")) {
        queueMicrotask(() => audio.onended?.());
      }
      return Promise.resolve();
    });
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);
    let releaseFirst: (() => void) | null = null;
    const fetchMock = vi.fn(async () => {
      if (fetchMock.mock.calls.length === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirst = () =>
            resolve(
              new Response(new Blob(["audio"]), {
                headers: { "content-type": "audio/mpeg", "x-voice-id": "Vivian" },
              }),
            );
        });
      }
      return new Response(new Blob(["audio"]), {
        headers: { "content-type": "audio/mpeg", "x-voice-id": "Serena" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = speaker.speak("Hello.", { voiceId: "alloy" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await speaker.speak("Hello.", { voiceId: "alloy" });
    expect(speaker.substitutedVoice).toBe("Serena");

    (releaseFirst as unknown as () => void)();
    await expect(first).resolves.toBeUndefined();
  });

  it("unlocks from a tap while other speech is still preparing, but never over a playing clip", async () => {
    const played: string[] = [];
    stubAudio((audio) => {
      played.push((audio as unknown as { src: string }).src);
      return new Promise(() => undefined);
    });
    const speaker = new Speaker();
    let prepared!: Deferred<string[]>;
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockImplementation(() => {
      prepared = deferred();
      return prepared.promise;
    });

    const pending = speaker.speak("Hello.");
    expect(speaker.state.status).toBe("preparing");
    speaker.unlock();
    expect(played).toEqual([expect.stringMatching(/^data:audio\/wav/)]);

    prepared.resolve(["Hello."]);
    await vi.waitFor(() => expect(speaker.state.status).toBe("speaking"));
    speaker.unlock();
    expect(played).toEqual([expect.stringMatching(/^data:audio\/wav/), "blob:voice"]);

    speaker.stop();
    await pending;
  });

  it("reports a clip the browser cannot play", async () => {
    stubAudio(() => Promise.reject(new DOMException("Unsupported", "NotSupportedError")));
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);

    await expect(speaker.speak("Hello.")).resolves.toBe("Could not play that clip.");
    expect(speaker.state.error).toBe("Could not play that clip.");
  });

  it("shows a blocked autoplay in the speech state without returning it for a toast", async () => {
    stubAudio(() => Promise.reject(new DOMException("Not allowed", "NotAllowedError")));
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);

    await expect(speaker.speak("Hello.")).resolves.toBeUndefined();
    expect(speaker.state.error).toBe("Could not play that clip.");
  });

  it("does not report a clip stopped while it plays", async () => {
    stubAudio(() => new Promise(() => undefined));
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);

    const pending = speaker.speak("Hello.");
    await vi.waitFor(() => expect(speaker.state.status).toBe("speaking"));
    speaker.stop();
    await expect(pending).resolves.toBeUndefined();
    expect(speaker.state).toEqual({ status: "idle" });
  });

  it("interrupting before audio arrives leaves the speaker idle", async () => {
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockImplementation(() => new Promise(() => undefined));
    const pending = speaker.speak("Hello there.", { messageId: "m1" });
    speaker.stop();
    await expect(pending).resolves.toBeUndefined();
    expect(speaker.state.status).toBe("idle");
  });

  it("does not report a failure for a request a newer one replaced", async () => {
    const speaker = new Speaker();
    const fail = deferred<string[]>();
    vi.spyOn(speaker as unknown as { prepare: () => Promise<string[]> }, "prepare")
      .mockImplementationOnce(() => fail.promise)
      .mockResolvedValueOnce([]);
    const first = speaker.speak("First.", { messageId: "m1" });
    await speaker.speak("Second.", { messageId: "m2" });
    fail.reject(new Error("Your voice provider is out of credit."));
    await expect(first).resolves.toBeUndefined();
    expect(speaker.state.error).toBeUndefined();
  });

  it("resolves with an error snapshot instead of rejecting", async () => {
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockRejectedValue(new Error("ElevenLabs rejected that key."));
    await expect(speaker.speak("Hi there.")).resolves.toBe("ElevenLabs rejected that key.");
    expect(speaker.state.error).toBe("ElevenLabs rejected that key.");
  });

  it.each([
    { spaceId: undefined, expectedSpaceId: "space-support" },
    { spaceId: "space-edited", expectedSpaceId: "space-edited" },
    { spaceId: null, expectedSpaceId: null },
  ])("keeps both speech requests in $expectedSpaceId", async ({ spaceId, expectedSpaceId }) => {
    const changeSelectedSpace = stubSelectedSpace("space-support");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      blob: async () => new Blob(["audio"]),
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal(
      "Audio",
      class {
        src = "";
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        play() {
          queueMicrotask(() => this.onended?.());
          return Promise.resolve();
        }
        pause() {}
        removeAttribute() {}
        load() {}
      },
    );
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const speaker = new Speaker();
    const prepare = vi
      .spyOn(
        speaker as unknown as {
          prepare: (
            text: string,
            opts: unknown,
            signal: AbortSignal,
            spaceId: string | null,
          ) => Promise<string[]>;
        },
        "prepare",
      )
      .mockImplementation(async () => {
        changeSelectedSpace("space-other");
        return ["Hello."];
      });
    await speaker.speak("Hello.", { messageId: "m1", spaceId });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/voice/speak",
      expect.objectContaining({ credentials: "include" }),
    );
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("x-rakazo-space-id")).toBe(expectedSpaceId);
    expect(headers.get("content-type")).toBe("application/json");
    expect(prepare.mock.calls[0]?.[3]).toBe(expectedSpaceId);
  });

  it("rejects oversized audio without waiting for response cancellation", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new ReadableStream({ cancel }), {
            headers: { "content-length": String(MAX_VOICE_AUDIO_BYTES + 1) },
          }),
      ),
    );
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);

    await expect(speaker.speak("Hello.")).resolves.toBe("Voice response is too large.");

    expect(speaker.state.error).toBe("Voice response is too large.");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ["VOICE_OUT_OF_CREDIT", 402, "Your voice provider is out of credit."],
    ["VOICE_KEY_REJECTED", 403, "Your voice provider key was rejected."],
  ])("shows its own copy for %s", async (code, status, copy) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "Insufficient API credit at fish.audio", code }), {
            status,
          }),
      ),
    );
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);

    await expect(speaker.speak("Hello.")).resolves.toBe(copy);

    expect(speaker.state.error).toBe(copy);
  });

  it("times out while a voice response body is stalled", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              pull: () => new Promise<void>(() => undefined),
            }),
          ),
      ),
    );
    const speaker = new Speaker();
    vi.spyOn(
      speaker as unknown as { prepare: () => Promise<string[]> },
      "prepare",
    ).mockResolvedValue(["Hello."]);

    const pending = speaker.speak("Hello.");
    await vi.advanceTimersByTimeAsync(VOICE_RESPONSE_TIMEOUT_MS);
    await pending;

    expect(speaker.state.error).toBe("Voice request timed out.");
  });
});
