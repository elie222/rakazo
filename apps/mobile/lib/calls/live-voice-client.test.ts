import { AiConsentBlocked } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { LiveVoiceSocket, NativeLiveAudioModule } from "./live-voice-client";
import { liveVoiceWsUrl, startMobileLiveVoiceSession } from "./live-voice-client";

function createFakeNative() {
  let onAudio: ((payload: { base64: string }) => void) | null = null;
  let onDrained: (() => void) | null = null;
  const native: NativeLiveAudioModule = {
    start: vi.fn(async () => undefined),
    play: vi.fn(),
    flush: vi.fn(),
    setMuted: vi.fn(),
    stop: vi.fn(async () => undefined),
    addListener: ((event: string, listener: (...args: unknown[]) => void) => {
      if (event === "onAudio") onAudio = listener as (payload: { base64: string }) => void;
      if (event === "onPlaybackDrained") onDrained = listener as () => void;
      return {
        remove: () => {
          if (event === "onAudio") onAudio = null;
          if (event === "onPlaybackDrained") onDrained = null;
        },
      };
    }) as NativeLiveAudioModule["addListener"],
  };
  return {
    native,
    emitAudio: (base64: string) => onAudio?.({ base64 }),
    emitDrained: () => onDrained?.(),
  };
}

function createFakeSocket() {
  const sent: string[] = [];
  const socket: LiveVoiceSocket = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    onmessage: null,
    onerror: null,
    onclose: null,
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

  it("streams native PCM audio, handles playback and barge-in, and tears down cleanly", async () => {
    const reportTiming = vi.fn();
    const fakeAudio = createFakeNative();
    const fakeWs = createFakeSocket();
    let capturedHeaders: Record<string, string> | undefined;
    const updates: unknown[] = [];
    const onFallback = vi.fn();
    const onEnd = vi.fn();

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
        onConsentBlocked: vi.fn(),
        onFallback,
        onEnd,
      },
      {
        reportTiming,
        loadNative: async () => fakeAudio.native,
        ensureConsent: async () => undefined,
        requestMicPermission: async () => ({ granted: true }),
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
    await vi.waitFor(() => {
      expect(fakeAudio.native.start).toHaveBeenCalledWith(24_000);
      expect(fakeAudio.native.setMuted).toHaveBeenCalledWith(false);
    });

    expect(updates).toEqual([]);
    fakeAudio.emitAudio("AAAA");
    expect(updates).toContainEqual({ phase: "listening", caption: "" });
    expect(fakeWs.sent).toEqual([JSON.stringify({ type: "audio", payload: "AAAA" })]);

    fakeWs.socket.onmessage?.({ data: JSON.stringify({ type: "audio", payload: "BBBB" }) });
    expect(fakeAudio.native.play).toHaveBeenCalledWith("BBBB");
    expect(updates).toContainEqual({ phase: "speaking" });

    fakeWs.socket.onmessage?.({ data: JSON.stringify({ type: "speech_started" }) });
    expect(fakeAudio.native.flush).toHaveBeenCalledTimes(1);

    fakeWs.socket.onmessage?.({
      data: JSON.stringify({ type: "transcript", speaker: "bot", text: "Hello there" }),
    });
    expect(updates).toContainEqual({
      caption: "Hello there",
      exchange: { role: "bot", text: "Hello there" },
    });

    client.setMuted(true);
    expect(fakeAudio.native.setMuted).toHaveBeenCalledWith(true);
    fakeAudio.emitAudio("CCCC");
    expect(fakeWs.sent).toHaveLength(1);

    client.close();
    expect(reportTiming).toHaveBeenCalledExactlyOnceWith({
      mode: "live",
      outcome: "ended",
      readyMs: expect.any(Number),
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
            onUpdate: vi.fn(),
            onConsentBlocked: vi.fn(),
            onFallback,
            onEnd: vi.fn(),
          },
          {
            restartStalledCapture: true,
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
          expect(sent).toEqual([JSON.stringify({ type: "audio", payload: "BBBB" })]);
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
            onConsentBlocked: vi.fn(),
            onFallback,
            onEnd: vi.fn(),
          },
          {
            reportTiming,
            loadNative: async () => fake.native,
            ensureConsent: async () => undefined,
            requestMicPermission: async () => ({ granted: true }),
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
        onConsentBlocked: vi.fn(),
        onFallback,
        onEnd: vi.fn(),
      },
      {
        loadNative: async () => fakeAudio.native,
        ensureConsent: async () => undefined,
        requestMicPermission: async () => ({ granted: true }),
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
});
