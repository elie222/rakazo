import { AiConsentBlocked } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { LiveVoiceSocket, NativeLiveAudioModule } from "./live-voice-client";
import { liveVoiceWsUrl, startMobileLiveVoiceSession } from "./live-voice-client";

function createFakeNative() {
  let onAudio: ((payload: { base64: string }) => void) | null = null;
  let onDrained: (() => void) | null = null;
  let onFailed: (() => void) | null = null;
  const native: NativeLiveAudioModule = {
    start: vi.fn(async () => undefined),
    play: vi.fn(),
    flush: vi.fn(),
    setMuted: vi.fn(),
    stop: vi.fn(async () => undefined),
    addListener: ((event: string, listener: (...args: unknown[]) => void) => {
      if (event === "onAudio") onAudio = listener as (payload: { base64: string }) => void;
      if (event === "onPlaybackDrained") onDrained = listener as () => void;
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
    emitAudio: (base64: string) => onAudio?.({ base64 }),
    emitDrained: () => onDrained?.(),
    emitFailed: () => onFailed?.(),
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
      expect(updates).toContainEqual({ phase: "listening", caption: "" });
    });

    fakeAudio.emitAudio("AAAA");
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
    expect(fakeWs.sent).toContain(JSON.stringify({ type: "end" }));
    expect(fakeAudio.native.stop).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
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
        onConsentBlocked: vi.fn(),
        onFallback,
        onEnd,
      },
      {
        loadNative: async () => fakeAudio.native,
        ensureConsent: async () => undefined,
        requestMicPermission: async () => ({ granted: true }),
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
    startMobileLiveVoiceSession(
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
        ensureConsent: async () => {
          throw consentErr;
        },
        requestMicPermission: async () => ({ granted: true }),
        createWebSocket: () => fakeWs.socket,
      },
    );
    await vi.waitFor(() => expect(onConsentBlocked).toHaveBeenCalledWith(consentErr));
  });
});
