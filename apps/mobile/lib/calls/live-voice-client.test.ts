import { AiConsentBlocked } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveServerHeaders } from "../api/server-headers";
import type { NativeLiveAudioModule } from "./live-voice-client";
import { liveVoiceWsUrl, startMobileLiveVoiceSession } from "./live-voice-client";

function createFakeNative() {
  let onAudio: ((payload: { base64: string; voiced?: boolean }) => void) | null = null;
  let onStarted: (() => void) | null = null;
  let onDrained: (() => void) | null = null;
  let onGap: ((payload: { ms: number; lateMs: number }) => void) | null = null;
  let onFailed: (() => void) | null = null;
  const native: NativeLiveAudioModule = {
    start: vi.fn(async () => undefined),
    play: vi.fn(),
    flush: vi.fn(),
    setMuted: vi.fn(),
    stop: vi.fn(async () => undefined),
    addListener: ((event: string, listener: (...args: unknown[]) => void) => {
      if (event === "onAudio")
        onAudio = listener as (payload: { base64: string; voiced?: boolean }) => void;
      if (event === "onPlaybackStarted") onStarted = listener as () => void;
      if (event === "onPlaybackDrained") onDrained = listener as () => void;
      if (event === "onPlaybackGap") onGap = listener as typeof onGap;
      if (event === "onFailed") onFailed = listener as () => void;
      return {
        remove: () => {
          if (event === "onAudio") onAudio = null;
          if (event === "onPlaybackDrained") onDrained = null;
          if (event === "onFailed") onFailed = null;
        },
      };
    }) as NativeLiveAudioModule["addListener"],
  };
  return {
    native,
    emitAudio: (base64: string, voiced = false) => onAudio?.({ base64, voiced }),
    emitStarted: () => onStarted?.(),
    emitDrained: () => onDrained?.(),
    emitGap: (ms: number, lateMs: number) => onGap?.({ ms, lateMs }),
    emitFailed: () => onFailed?.(),
  };
}

function createFakeSocket() {
  const sent: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as (() => void) | null,
    onclose: null as (() => void) | null,
    send: vi.fn((data: string) => {
      sent.push(data);
    }),
    close: vi.fn(),
  };
  return { socket, sent };
}

describe("mobile live voice client", () => {
  it("builds a wss URL with space and language params", () => {
    expect(
      liveVoiceWsUrl({
        apiBase: "https://app.rakazo.com/",
        botId: "bot-1",
        callId: "call-1",
        spaceId: "space-1",
        language: "en-US",
      }),
    ).toBe(
      "wss://app.rakazo.com/api/voice/live?botId=bot-1&callId=call-1&spaceId=space-1&language=en-US",
    );
  });

  it.each([
    {
      able: true,
      played: [["AAEC", 300], ["AAEC", 0], ["AAEC"]],
      player: "ios",
      gaps: [{ type: "gap", ms: 180, lateMs: 30 }],
    },
    // A module of an older app refuses an argument it does not know, and reports no gaps.
    { able: undefined, played: [["AAEC"], ["AAEC"], ["AAEC"]], player: null, gaps: [] },
  ])("tells the player of pauses and the server of gaps if it can: $able", async (row) => {
    const { native, emitGap, emitDrained } = createFakeNative();
    native.supportsPauses = row.able;
    native.reportsGaps = row.able;
    const { socket, sent } = createFakeSocket();
    const createWebSocket = vi.fn((_url: string) => socket as never);
    const client = startMobileLiveVoiceSession(
      {
        botId: "bot-1",
        callId: "call-1",
        requestContext: {
          apiBase: "https://api.rakazo.test",
          sessionGeneration: 0,
          headers: {},
        },
        isActive: () => true,
        isMuted: () => false,
        onUpdate: vi.fn(),
        onStarted: vi.fn(),
        onConsentBlocked: vi.fn(),
        onFallback: vi.fn(),
        onEnd: vi.fn(),
      },
      {
        loadNative: async () => native,
        ensureConsent: async () => undefined,
        requestMicPermission: async () => ({ granted: true }),
        callSoundsEnabled: async () => false,
        createWebSocket,
      },
    );
    await flush();
    socket.onmessage?.({
      data: JSON.stringify({ type: "ready", callId: "call-1", provider: "p" }),
    });
    await flush();
    for (const pauseMs of [300, 0, undefined]) {
      socket.onmessage?.({ data: JSON.stringify({ type: "audio", payload: "AAEC", pauseMs }) });
    }
    expect(vi.mocked(native.play).mock.calls).toEqual(row.played);
    emitGap(180, 30);
    // A reconnect cue ends a silence too, but not one in what the bot says.
    emitDrained();
    emitGap(5_000, 5_000);
    const messages = sent.map((raw) => JSON.parse(raw));
    expect(messages.filter(({ type }) => type === "gap")).toEqual(row.gaps);
    expect(new URL(createWebSocket.mock.calls[0]![0]).searchParams.get("player")).toBe(row.player);
    client.close();
  });

  it("streams native PCM audio, handles playback and barge-in, and tears down cleanly", async () => {
    const reportTiming = vi.fn();
    const fakeAudio = createFakeNative();
    const fakeWs = createFakeSocket();
    let capturedHeaders: Record<string, string> | undefined;
    const updates: unknown[] = [];
    const onFallback = vi.fn();
    const onEnd = vi.fn();
    const systemSound = deferred<void>();
    const onStarted = vi.fn();

    const client = startMobileLiveVoiceSession(
      {
        botId: "bot-1",
        callId: "call-1",
        requestContext: {
          apiBase: "https://app.rakazo.com",
          headers: {
            authorization: "Bearer tok-123",
            "x-rakazo-space-id": "space-1",
          },
        },
        isActive: () => true,
        isMuted: () => false,
        onUpdate: (patch) => updates.push(patch),
        audioReady: () => systemSound.promise,
        onStarted,
        onConsentBlocked: vi.fn(),
        onFallback,
        onEnd,
      },
      {
        warmMicrophone: true,
        reportTiming,
        loadNative: async () => fakeAudio.native,
        ensureConsent: async () => undefined,
        requestMicPermission: async () => ({ granted: true }),
        callSoundsEnabled: async () => true,
        createWebSocket: (_url, headers) => {
          capturedHeaders = headers;
          return fakeWs.socket;
        },
      },
    );

    await vi.waitFor(() => expect(capturedHeaders).toBeDefined());
    expect(capturedHeaders).toMatchObject({
      origin: "rakazo://",
      authorization: "Bearer tok-123",
      "x-rakazo-space-id": "space-1",
    });

    fakeWs.socket.onmessage?.({
      data: JSON.stringify({ type: "ready", callId: "call-1", provider: "google" }),
    });
    await flush();
    expect(fakeAudio.native.start).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
    expect(fakeWs.sent).toEqual([]);
    systemSound.resolve();
    await vi.waitFor(() => {
      expect(fakeAudio.native.start).toHaveBeenCalledWith(24_000);
      expect(fakeAudio.native.setMuted).toHaveBeenCalledWith(false);
    });
    expect(onStarted).toHaveBeenCalledOnce();
    expect(fakeWs.sent.shift()).toBe(JSON.stringify({ type: "playback_ready" }));

    expect(updates).toEqual([]);
    fakeAudio.emitAudio("AAAA");
    expect(updates).toContainEqual({ phase: "listening", caption: "" });
    expect(fakeWs.sent).toEqual([JSON.stringify({ type: "audio", payload: "AAAA" })]);

    fakeWs.socket.onmessage?.({ data: JSON.stringify({ type: "audio", payload: "BBBB" }) });
    expect(fakeAudio.native.play).toHaveBeenCalledWith("BBBB");
    expect(updates).toContainEqual({ phase: "speaking" });

    fakeWs.socket.onmessage?.({ data: JSON.stringify({ type: "speech_started" }) });
    expect(fakeAudio.native.flush).toHaveBeenCalledTimes(1);

    for (const text of ["Hel", "Hello"])
      fakeWs.socket.onmessage?.({
        data: JSON.stringify({ type: "caption", speaker: "bot", text }),
      });
    expect(updates.slice(-2)).toEqual([{ caption: "Hel" }, { caption: "Hello" }]);
    fakeWs.socket.onmessage?.({
      data: JSON.stringify({ type: "transcript", speaker: "bot", text: "Hello there" }),
    });
    expect(updates).toContainEqual({
      caption: "Hello there",
      exchange: { role: "bot", text: "Hello there" },
    });

    fakeWs.socket.onmessage?.({
      data: JSON.stringify({ type: "caption", speaker: "user", text: "Hey" }),
    });
    expect(updates.at(-1)).toEqual({ heard: "Hey", caption: "" });

    client.setMuted(true);
    expect(fakeAudio.native.setMuted).toHaveBeenCalledWith(true);
    fakeAudio.emitAudio("CCCC");
    expect(fakeWs.sent).toHaveLength(1);

    client.close();
    expect(reportTiming).toHaveBeenCalledExactlyOnceWith({
      mode: "live",
      outcome: "ended",
      readyMs: expect.any(Number),
      connectMs: expect.any(Number),
      micStartMs: expect.any(Number),
      micReadyMs: expect.any(Number),
      firstFrameMs: expect.any(Number),
      firstUploadMs: expect.any(Number),
      firstAudioReceivedMs: expect.any(Number),
      elapsedMs: expect.any(Number),
    });
    expect(fakeWs.sent).toContain(JSON.stringify({ type: "end" }));
    expect(fakeAudio.native.stop).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("sends saved server headers only for the matching server on the WebSocket upgrade", async () => {
    const server = "https://proxy.example.test";
    const proxyHeaders = {
      "CF-Access-Client-Id": "id.access",
      "CF-Access-Client-Secret": "secret",
    };
    await saveServerHeaders(server, proxyHeaders);
    try {
      const openHeaders = async (
        apiBase: string,
        requestHeaders: Record<string, string>,
      ): Promise<Record<string, string>> => {
        const fakeAudio = createFakeNative();
        const fakeWs = createFakeSocket();
        let capturedHeaders: Record<string, string> | undefined;
        const client = startMobileLiveVoiceSession(
          {
            botId: "bot-1",
            callId: "call-1",
            requestContext: { apiBase, headers: requestHeaders },
            isActive: () => true,
            isMuted: () => false,
            onUpdate: vi.fn(),
            onStarted: vi.fn(),
            onConsentBlocked: vi.fn(),
            onFallback: vi.fn(),
            onEnd: vi.fn(),
          },
          {
            loadNative: async () => fakeAudio.native,
            ensureConsent: async () => undefined,
            requestMicPermission: async () => ({ granted: true }),
            callSoundsEnabled: async () => false,
            createWebSocket: (_url, headers) => {
              capturedHeaders = headers;
              return fakeWs.socket;
            },
          },
        );
        await vi.waitFor(() => expect(capturedHeaders).toBeDefined());
        client.close();
        return capturedHeaders!;
      };

      expect(
        await openHeaders(server, {
          authorization: "Bearer tok-123",
          "x-rakazo-space-id": "space-1",
        }),
      ).toEqual({
        ...proxyHeaders,
        origin: "rakazo://",
        authorization: "Bearer tok-123",
        "x-rakazo-space-id": "space-1",
      });

      expect(
        await openHeaders("https://other.example.test", {
          authorization: "Bearer tok-other",
        }),
      ).toEqual({
        origin: "rakazo://",
        authorization: "Bearer tok-other",
      });
    } finally {
      await saveServerHeaders(server, {});
    }
  });

  it("says why the call is over when its sound does not come back", async () => {
    const fakeAudio = createFakeNative();
    const fakeWs = createFakeSocket();
    const onFallback = vi.fn();
    const onEnd = vi.fn();

    startMobileLiveVoiceSession(
      {
        botId: "bot-1",
        callId: "call-1",
        requestContext: { apiBase: "https://app.rakazo.com", headers: {} },
        isActive: () => true,
        isMuted: () => false,
        onUpdate: vi.fn(),
        onStarted: vi.fn(),
        onConsentBlocked: vi.fn(),
        onFallback,
        onEnd,
      },
      {
        loadNative: async () => fakeAudio.native,
        ensureConsent: async () => undefined,
        requestMicPermission: async () => ({ granted: true }),
        callSoundsEnabled: async () => true,
        createWebSocket: () => fakeWs.socket,
      },
    );
    await vi.waitFor(() => expect(fakeWs.socket.onmessage).toBeTypeOf("function"));
    fakeWs.socket.onmessage?.({
      data: JSON.stringify({ type: "ready", callId: "call-1", provider: "openai" }),
    });
    await vi.waitFor(() => expect(fakeAudio.native.setMuted).toHaveBeenCalled());

    fakeAudio.emitFailed();

    expect(onEnd).toHaveBeenCalledWith("The call ended because its sound was interrupted.");
    expect(onFallback).not.toHaveBeenCalled();
    expect(fakeWs.sent).toContain(JSON.stringify({ type: "end" }));
    expect(fakeAudio.native.stop).toHaveBeenCalledTimes(1);
  });
  it.each(["ready", "closed"])("warms up muted while connecting: %s", async (result) => {
    vi.useFakeTimers();
    try {
      const fake = createFakeNative();
      fake.native.supportsTurnTiming = true;
      const { socket, sent } = createFakeSocket();
      const reportTiming = vi.fn();
      const onStarted = vi.fn();
      const onFallback = vi.fn();
      const start = deferred<void>();
      vi.mocked(fake.native.start).mockReturnValue(start.promise);
      const client = startMobileLiveVoiceSession(
        {
          botId: "b",
          callId: "c",
          requestContext: { apiBase: "https://app.example.com", headers: {} },
          isActive: () => true,
          isMuted: () => false,
          onStarted,
          onFallback,
          onEnd: vi.fn(),
          onUpdate: vi.fn(),
          onConsentBlocked: vi.fn(),
        },
        {
          warmMicrophone: true,
          reportTiming,
          loadNative: async () => fake.native,
          ensureConsent: async () => undefined,
          requestMicPermission: async () => ({ granted: true }),
          callSoundsEnabled: () => deferred<boolean>().promise,
          createWebSocket: () => socket,
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.native.start).toHaveBeenCalledOnce();
      expect(fake.native.setMuted).toHaveBeenCalledWith(true);
      if (result === "closed") socket.onclose?.();
      expect(onFallback).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(900);
      start.resolve();
      await vi.advanceTimersByTimeAsync(3500);
      if (result === "closed") {
        expect(fake.native.stop).toHaveBeenCalledOnce();
        expect(onFallback).toHaveBeenCalledOnce();
        return;
      }
      fake.emitAudio("AAAA", true);
      expect(sent).toEqual([]);
      expect(onStarted).not.toHaveBeenCalled();
      expect(onFallback).not.toHaveBeenCalled();
      socket.onmessage?.({ data: JSON.stringify({ type: "ready", provider: "google" }) });
      expect(fake.native.setMuted).toHaveBeenLastCalledWith(false);
      expect(onStarted).toHaveBeenCalledOnce();
      fake.emitAudio("AAAA", true);
      vi.advanceTimersByTime(50);
      fake.emitAudio("AAAA", true);
      vi.advanceTimersByTime(600);
      fake.emitAudio("AAAA");
      socket.onmessage?.({ data: JSON.stringify({ type: "audio", payload: "BBBB" }) });
      vi.advanceTimersByTime(90);
      fake.emitStarted();
      fake.emitStarted();
      expect(reportTiming).toHaveBeenCalledExactlyOnceWith({
        mode: "live_turn",
        provider: "google",
        outcome: "playing",
        elapsedMs: 690,
        firstAudioReceivedMs: 600,
        playbackStartMs: 690,
      });
      client.close();
      expect(reportTiming).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: "live",
          micStartMs: 0,
          micReadyMs: 900,
          readyMs: 4400,
          firstUploadMs: 4400,
          playbackStartMs: 5140,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(["recovered", "stalled", "rejected", "backpressure", "hung up", "healthy"])(
    "restarts an empty iOS microphone once on the same socket: %s",
    async (scenario) => {
      vi.useFakeTimers();
      try {
        const fake = createFakeNative();
        const { socket, sent } = createFakeSocket();
        const onFallback = vi.fn();
        const client = startMobileLiveVoiceSession(
          {
            botId: "bot-1",
            callId: "call-1",
            requestContext: { apiBase: "https://app.example.com", headers: {} },
            isActive: () => true,
            isMuted: () => false,
            onStarted: vi.fn(),
            onUpdate: vi.fn(),
            onConsentBlocked: vi.fn(),
            onFallback,
            onEnd: vi.fn(),
          },
          {
            restartStalledCapture: true,
            callSoundsEnabled: async () => true,
            loadNative: async () => fake.native,
            ensureConsent: async () => undefined,
            requestMicPermission: async () => ({ granted: true }),
            createWebSocket: () => socket,
          },
        );
        await vi.advanceTimersByTimeAsync(0);
        socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
        await vi.advanceTimersByTimeAsync(0);
        client.setMuted(false);
        client.setMuted(false);
        expect(fake.native.setMuted).toHaveBeenCalledOnce();
        client.setMuted(true);
        await vi.advanceTimersByTimeAsync(3500);
        client.setMuted(false);
        socket.onmessage?.({ data: JSON.stringify({ type: "audio", payload: "AAAA" }) });
        await vi.advanceTimersByTimeAsync(3500);
        expect(fake.native.start).toHaveBeenCalledOnce();
        fake.emitDrained();
        if (scenario === "hung up") client.close();
        if (scenario === "rejected")
          vi.mocked(fake.native.start).mockRejectedValueOnce(new Error("No input"));
        if (scenario === "backpressure") Object.assign(socket, { bufferedAmount: 1_000_000 });
        if (scenario === "healthy" || scenario === "backpressure") fake.emitAudio("AAAA");
        await vi.advanceTimersByTimeAsync(1100);
        const retry = scenario === "recovered" || scenario === "stalled" || scenario === "rejected";
        expect(fake.native.start).toHaveBeenCalledTimes(retry ? 2 : 1);
        if (scenario === "rejected") expect(onFallback).toHaveBeenCalledOnce();
        if (scenario === "recovered") {
          fake.emitAudio("BBBB");
          expect(sent).toEqual([
            JSON.stringify({ type: "playback_ready" }),
            JSON.stringify({ type: "audio", payload: "BBBB" }),
          ]);
        }
        await vi.advanceTimersByTimeAsync(1900);
        expect(onFallback).toHaveBeenCalledTimes(
          scenario === "stalled" || scenario === "backpressure" || scenario === "rejected" ? 1 : 0,
        );
        client.close();
        expect(fake.native.stop).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["no frames", "greeting", "first frame", "hang up", "hang up during stop"])(
    "only hands off an unmuted, empty stream after releasing the microphone: %s",
    async (scenario) => {
      vi.useFakeTimers();
      try {
        const fake = createFakeNative();
        const { socket } = createFakeSocket();
        const reportTiming = vi.fn();
        const stopped = deferred<void>();
        fake.native.stop = vi.fn(() => stopped.promise);
        const onFallback = vi.fn();
        let active = true;
        let held = true;
        const client = startMobileLiveVoiceSession(
          {
            botId: "bot-1",
            callId: "call-1",
            requestContext: { apiBase: "https://app.example.com", headers: {} },
            isActive: () => active,
            isMuted: () => held,
            onUpdate: vi.fn(),
            onStarted: vi.fn(),
            onConsentBlocked: vi.fn(),
            onFallback,
            onEnd: vi.fn(),
          },
          {
            reportTiming,
            loadNative: async () => fake.native,
            ensureConsent: async () => undefined,
            requestMicPermission: async () => ({ granted: true }),
            callSoundsEnabled: async () => true,
            createWebSocket: () => socket,
          },
        );
        await vi.advanceTimersByTimeAsync(0);
        socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
        if (scenario === "greeting") {
          socket.onmessage?.({ data: JSON.stringify({ type: "audio", payload: "AAAA" }) });
          expect(fake.native.play).not.toHaveBeenCalled();
        }
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(5000);
        expect(fake.native.stop).not.toHaveBeenCalled();
        held = false;
        client.setMuted(false);
        await vi.advanceTimersByTimeAsync(2000);
        client.setMuted(true);
        await vi.advanceTimersByTimeAsync(5000);
        expect(fake.native.stop).not.toHaveBeenCalled();
        client.setMuted(false);
        if (scenario === "greeting") {
          socket.onmessage?.({ data: JSON.stringify({ type: "audio", payload: "AAAA" }) });
          await vi.advanceTimersByTimeAsync(4000);
          expect(fake.native.stop).not.toHaveBeenCalled();
          fake.emitDrained();
        }
        if (scenario === "first frame") fake.emitAudio("AAAA");
        if (scenario === "hang up") client.close();
        await vi.advanceTimersByTimeAsync(3500);
        expect(onFallback).not.toHaveBeenCalled();
        if (scenario === "hang up during stop") active = false;
        stopped.resolve();
        await vi.advanceTimersByTimeAsync(0);
        if (scenario === "no frames" || scenario === "greeting")
          expect(onFallback).toHaveBeenCalledWith(expect.any(String));
        else expect(onFallback).not.toHaveBeenCalled();
        client.close();
        expect(reportTiming).toHaveBeenCalledOnce();
        if (scenario === "greeting") {
          expect(reportTiming.mock.calls[0]?.[0]).toMatchObject({ firstAudioReceivedMs: 0 });
        }
        if (scenario === "no frames" || scenario === "greeting") {
          expect(reportTiming.mock.calls[0]?.[0]).toMatchObject({ outcome: "no_audio" });
          expect(reportTiming.mock.calls[0]?.[0]).not.toHaveProperty("firstUploadMs");
        }
        expect(fake.native.stop).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("falls back when the socket closes before ready and surfaces consent refusal", async () => {
    const fakeAudio = createFakeNative();
    const fakeWs = createFakeSocket();
    const onFallback = vi.fn();

    startMobileLiveVoiceSession(
      {
        botId: "bot-1",
        callId: "call-1",
        requestContext: { apiBase: "https://app.rakazo.com", headers: {} },
        isActive: () => true,
        isMuted: () => false,
        onUpdate: vi.fn(),
        onStarted: vi.fn(),
        onConsentBlocked: vi.fn(),
        onFallback,
        onEnd: vi.fn(),
      },
      {
        loadNative: async () => fakeAudio.native,
        ensureConsent: async () => undefined,
        requestMicPermission: async () => ({ granted: true }),
        callSoundsEnabled: async () => true,
        createWebSocket: () => fakeWs.socket,
      },
    );

    await vi.waitFor(() => expect(fakeWs.socket.onclose).toBeTypeOf("function"));
    fakeWs.socket.onclose?.();
    expect(onFallback).toHaveBeenCalledTimes(1);

    const onConsentBlocked = vi.fn();
    const consentErr = new AiConsentBlocked("Allow voice sharing.");
    const reportTiming = vi.fn();
    const blocked = startMobileLiveVoiceSession(
      {
        botId: "bot-1",
        callId: "call-2",
        requestContext: { apiBase: "https://app.rakazo.com", headers: {} },
        isActive: () => true,
        isMuted: () => false,
        onUpdate: vi.fn(),
        onStarted: vi.fn(),
        onConsentBlocked,
        onFallback: vi.fn(),
        onEnd: vi.fn(),
      },
      {
        loadNative: async () => fakeAudio.native,
        reportTiming,
        ensureConsent: async () => {
          throw consentErr;
        },
        requestMicPermission: async () => ({ granted: true }),
        callSoundsEnabled: async () => true,
        createWebSocket: () => fakeWs.socket,
      },
    );
    await vi.waitFor(() => expect(onConsentBlocked).toHaveBeenCalledWith(consentErr));
    blocked.close();
    expect(reportTiming).toHaveBeenCalledExactlyOnceWith({
      mode: "live",
      outcome: "consent_blocked",
      elapsedMs: expect.any(Number),
    });
  });

  describe("after a lost connection", () => {
    afterEach(() => vi.useRealTimers());

    /** A call that has started, with the microphone's beat as its only clock, as when locked. */
    async function startLockedCall({ callSounds = true } = {}) {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const fakeAudio = createFakeNative();
      const sockets: ReturnType<typeof createFakeSocket>[] = [];
      const urls: string[] = [];
      const updates: unknown[] = [];
      const onEnd = vi.fn();
      const client = startMobileLiveVoiceSession(
        {
          botId: "bot-1",
          callId: "call-1",
          requestContext: { apiBase: "https://app.rakazo.com", headers: {} },
          isActive: () => true,
          isMuted: () => false,
          onUpdate: (patch) => updates.push(patch),
          onStarted: vi.fn(),
          onConsentBlocked: vi.fn(),
          onFallback: vi.fn(),
          onEnd,
        },
        {
          loadNative: async () => fakeAudio.native,
          ensureConsent: async () => undefined,
          requestMicPermission: async () => ({ granted: true }),
          callSoundsEnabled: async () => callSounds,
          createWebSocket: (url) => {
            const fake = createFakeSocket();
            urls.push(url);
            sockets.push(fake);
            return fake.socket;
          },
        },
      );
      const receive = (message: Record<string, unknown>) =>
        sockets.at(-1)?.socket.onmessage?.({ data: JSON.stringify(message) });
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      receive({
        type: "ready",
        callId: "call-1",
        provider: "openai",
        resume: { token: "token-1", holdMs: 30_000 },
      });
      await vi.waitFor(() => expect(fakeAudio.native.setMuted).toHaveBeenCalled());
      return {
        client,
        fakeAudio,
        sockets,
        urls,
        updates,
        onEnd,
        receive,
        /** Time passes with the timers stopped; only the microphone goes on. */
        passLocked: (ms: number, base64 = "") => {
          for (let at = 0; at < ms; at += 100) {
            vi.setSystemTime(Date.now() + 100);
            fakeAudio.emitAudio(base64);
          }
        },
      };
    }

    it("notices it and takes the call back on a locked phone, muted", async () => {
      const call = await startLockedCall();
      const { play } = call.fakeAudio.native;
      call.client.setMuted(true);

      call.passLocked(2_100);
      expect(call.updates).toContainEqual({ reconnecting: true });
      expect(call.urls.at(-1)).toContain("resume=return");
      expect(play).not.toHaveBeenCalled();
      call.passLocked(1_000);
      expect(play).toHaveBeenCalledTimes(1);

      call.sockets.at(-1)?.socket.onopen?.();
      call.receive({ type: "returned", received: 0 });
      expect(call.updates.at(-1)).toEqual({ reconnecting: false });
      expect(play).toHaveBeenCalledTimes(2);
      // The cues are not the bot's turn.
      const before = call.updates.length;
      call.fakeAudio.emitDrained();
      expect(call.updates).toHaveLength(before);
      expect(call.sockets.flatMap(({ sent }) => sent).join()).not.toContain('"audio"');
      call.client.close();
    });

    it("lets the bot's speech play out before the cue", async () => {
      const call = await startLockedCall();
      const { play } = call.fakeAudio.native;
      call.receive({ type: "audio", payload: "BBBB", seq: 1 });
      call.sockets[0]?.socket.onclose?.();
      call.passLocked(1_500);
      expect(play).toHaveBeenCalledTimes(1);

      call.fakeAudio.emitDrained();
      call.passLocked(100);
      expect(play).toHaveBeenCalledTimes(2);
      call.client.close();
    });

    it("stays quiet with call sounds off", async () => {
      const call = await startLockedCall({ callSounds: false });
      call.sockets[0]?.socket.onclose?.();
      call.passLocked(1_500);
      call.receive({ type: "returned", received: 0 });
      expect(call.updates.at(-1)).toEqual({ reconnecting: false });
      expect(call.fakeAudio.native.play).not.toHaveBeenCalled();
      call.client.close();
    });

    it("ends with a reason when the sound is lost too, or the call does not come back", async () => {
      const interrupted = await startLockedCall();
      interrupted.sockets[0]?.socket.onclose?.();
      interrupted.fakeAudio.emitFailed();
      expect(interrupted.onEnd).toHaveBeenCalledWith(
        "The call ended because its sound was interrupted.",
      );
      const opened = interrupted.sockets.length;
      interrupted.passLocked(5_000);
      expect(interrupted.sockets).toHaveLength(opened);

      const gone = await startLockedCall();
      gone.sockets[0]?.socket.onclose?.();
      gone.passLocked(31_000);
      expect(gone.onEnd).toHaveBeenCalledWith("The connection to the call was lost");
      expect(gone.fakeAudio.native.stop).toHaveBeenCalledTimes(1);
    });
  });
});
