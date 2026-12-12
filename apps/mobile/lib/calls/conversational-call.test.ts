import type { VoiceConversationEvent } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { beforeEach, expect, it, vi } from "vitest";
import type { ApiRequestContext } from "../api/api";
import { setCallAudio } from "../voice/voice";
import { microphonePermission } from "../voice/voice-clip";
import { conversationalCall } from "./conversational-call";

const fixture = vi.hoisted(() => ({
  events: [] as VoiceConversationEvent[],
  capture: undefined as Promise<unknown> | undefined,
  captureRequested: undefined as (() => void) | undefined,
  audioStart: vi.fn(async (_id: string) => {}),
  audioStop: vi.fn(async (_id: string) => {}),
  audioRoute: vi.fn(async (_id: string) => {}),
  interrupt: undefined as ((event: { callId: string }) => void) | undefined,
  remove: vi.fn(),
  enabled: true,
  stop: vi.fn(),
  release: vi.fn(),
  close: vi.fn(),
  peer: undefined as
    | {
        connectionState: string;
        onconnectionstatechange: (() => void) | null;
        ontrack: (() => void) | null;
      }
    | undefined,
}));
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: () => ({
    startLiveCallAudio: fixture.audioStart,
    stopLiveCallAudio: fixture.audioStop,
    routeLiveCallAudio: fixture.audioRoute,
    addListener: (_name: string, listener: (event: { callId: string }) => void) => {
      fixture.interrupt = listener;
      return { remove: fixture.remove };
    },
  }),
}));
vi.mock("../voice/voice", () => ({ setCallAudio: vi.fn(async () => {}) }));
vi.mock("../voice/voice-clip", () => ({
  microphonePermission: vi.fn(async () => ({ granted: true })),
  ExpectedTurnFailure: class extends Error {},
}));
vi.mock("../settings/ai-consent", () => ({ promptAiConsent: vi.fn() }));
vi.mock("../api/api", () => ({
  rpc: async () => ({
    recipients: [],
    version: "fixture",
    scope: "space",
    privacyUrl: "https://example.test/privacy",
  }),
  allowPromptedAiConsent: vi.fn(),
  aiConsentCoalesceKey: () => "native-call-fixture",
}));
vi.mock("../api/api-live", () => ({
  voiceConversationEvents: async function* (_input: unknown, signal: AbortSignal) {
    for (const event of fixture.events) yield event;
    if (signal.aborted) return;
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
  },
}));
vi.mock("react-native-webrtc", () => ({
  mediaDevices: {
    getUserMedia: async () => {
      fixture.captureRequested?.();
      return (
        fixture.capture ?? {
          getTracks: () => [
            {
              get enabled() {
                return fixture.enabled;
              },
              set enabled(value: boolean) {
                fixture.enabled = value;
              },
              stop: fixture.stop,
            },
          ],
          release: fixture.release,
        }
      );
    },
  },
  RTCPeerConnection: class {
    localDescription = { sdp: "offer" };
    connectionState = "new";
    onconnectionstatechange: (() => void) | null = null;
    ontrack: (() => void) | null = null;
    constructor() {
      fixture.peer = this;
    }
    createDataChannel() {
      return { close: vi.fn() };
    }
    addTrack() {}
    async createOffer() {
      return { sdp: "offer" };
    }
    async setLocalDescription() {}
    async setRemoteDescription() {
      this.connectionState = "connected";
      this.onconnectionstatechange?.();
    }
    close() {
      fixture.close();
    }
  },
}));
const context = {
  apiBase: "https://example.test",
  headers: { authorization: "Bearer fake-session" },
  sessionGeneration: 1,
} as ApiRequestContext;
const input = {
  botId: "bot",
  expectedThreadId: "thread",
  model: "fixture-live",
  callId: "local-call",
};
beforeEach(() => {
  vi.clearAllMocks();
  fixture.events = [
    { type: "connected", answerSdp: "answer" },
    { type: "ready" },
    { type: "transcript", id: "out", role: "bot", text: "I'm working.", startMs: 10, endMs: 30 },
    { type: "transcript", id: "in", role: "user", text: "Actually", startMs: 15, endMs: 40 },
  ];
  fixture.capture = undefined;
  fixture.captureRequested = undefined;
  fixture.enabled = true;
  fixture.interrupt = undefined;
  fixture.peer = undefined;
});

it("keeps native capture enabled through overlapping speech and releases the peer and audio on hang-up", async () => {
  const received: VoiceConversationEvent[] = [];
  const connected = deferred();
  const error = vi.fn();
  const media = conversationalCall(
    input,
    async () => context,
    (event) => {
      received.push(event);
      if (event.type === "transcript" && event.role === "user") connected.resolve();
    },
    error,
  );
  const started = media.start();
  try {
    await connected.promise;
    expect(received.filter((event) => event.type === "ready")).toHaveLength(1);
    expect(fixture.enabled).toBe(true);
    expect(fixture.stop).not.toHaveBeenCalled();
    media.mute(true);
    expect(fixture.enabled).toBe(false);
    media.mute(false);
    expect(fixture.enabled).toBe(true);
  } finally {
    media.close();
    await started;
  }
  expect(fixture.stop).toHaveBeenCalledOnce();
  expect(fixture.release).toHaveBeenCalledOnce();
  expect(fixture.close).toHaveBeenCalledOnce();
  expect(fixture.audioStop).toHaveBeenCalledExactlyOnceWith("local-call");
  expect(error).not.toHaveBeenCalled();
});

it("releases a late native microphone result after hang-up", async () => {
  const permission = deferred<{
    getTracks(): Array<{ enabled: boolean; stop(): void }>;
    release(): void;
  }>();
  fixture.capture = permission.promise;
  const capturing = deferred();
  fixture.captureRequested = () => capturing.resolve();
  const error = vi.fn();
  const media = conversationalCall(input, async () => context, vi.fn(), error);
  const started = media.start();
  await capturing.promise;
  media.close();
  permission.resolve({
    getTracks: () => [{ enabled: true, stop: fixture.stop }],
    release: fixture.release,
  });
  await started;
  expect(fixture.stop).toHaveBeenCalledOnce();
  expect(fixture.release).toHaveBeenCalledOnce();
  expect(fixture.peer).toBeUndefined();
  expect(fixture.audioStop).toHaveBeenCalledExactlyOnceWith("local-call");
  expect(error).not.toHaveBeenCalled();
});

it("ends interrupted calls and ignores interruption events belonging to another call", async () => {
  const connected = deferred();
  const error = vi.fn();
  const media = conversationalCall(
    input,
    async () => context,
    (event) => {
      if (event.type === "ready") connected.resolve();
    },
    error,
  );
  const started = media.start();
  await connected.promise;
  fixture.interrupt?.({ callId: "another-call" });
  expect(fixture.stop).not.toHaveBeenCalled();
  fixture.interrupt?.({ callId: "local-call" });
  await started;
  expect(error).toHaveBeenCalledOnce();
  expect(fixture.stop).toHaveBeenCalledOnce();
  expect(fixture.release).toHaveBeenCalledOnce();
  expect(fixture.audioStop).toHaveBeenCalledExactlyOnceWith("local-call");
  expect(fixture.remove).toHaveBeenCalledOnce();
});

it("cleans up media when its authenticated request context becomes unavailable", async () => {
  const error = vi.fn();
  const load = vi
    .fn()
    .mockResolvedValueOnce(context)
    .mockRejectedValueOnce(new Error("session changed"));
  const media = conversationalCall(input, load, vi.fn(), error);
  await media.start();
  expect(error).toHaveBeenCalledOnce();
  expect(fixture.stop).toHaveBeenCalledOnce();
  expect(fixture.release).toHaveBeenCalledOnce();
  expect(fixture.audioStop).toHaveBeenCalledExactlyOnceWith("local-call");
});

it("releases shared audio ownership when hung up during audio-mode setup", async () => {
  const audioReady = deferred();
  const began = deferred();
  vi.mocked(setCallAudio).mockImplementationOnce(async () => {
    began.resolve();
    await audioReady.promise;
  });
  const error = vi.fn();
  const media = conversationalCall(input, async () => context, vi.fn(), error);
  const running = media.start();
  await began.promise;
  media.close();
  expect(setCallAudio).toHaveBeenLastCalledWith(false);
  audioReady.resolve();
  await running;
  expect(fixture.audioStart).not.toHaveBeenCalled();
  expect(fixture.peer).toBeUndefined();
  expect(error).not.toHaveBeenCalled();
});

it("keeps capture during a brief network interruption and ends a prolonged disconnect", async () => {
  vi.useFakeTimers();
  const connected = deferred();
  const error = vi.fn();
  const media = conversationalCall(
    input,
    async () => context,
    (event) => {
      if (event.type === "ready") connected.resolve();
    },
    error,
  );
  const running = media.start();
  try {
    await connected.promise;
    const peer = fixture.peer!;
    peer.connectionState = "disconnected";
    peer.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fixture.stop).not.toHaveBeenCalled();
    peer.connectionState = "connected";
    peer.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(2000);
    expect(error).not.toHaveBeenCalled();
    peer.connectionState = "disconnected";
    peer.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(6000);
    await running;
    expect(error).toHaveBeenCalledOnce();
    expect(fixture.stop).toHaveBeenCalledOnce();
    expect(fixture.audioStop).toHaveBeenCalledExactlyOnceWith("local-call");
  } finally {
    media.close();
    vi.useRealTimers();
  }
});

it("does not acquire native audio when microphone permission is denied", async () => {
  vi.mocked(microphonePermission).mockResolvedValueOnce({ granted: false });
  const error = vi.fn();
  const media = conversationalCall(input, async () => context, vi.fn(), error);
  await media.start();
  expect(error).toHaveBeenCalledOnce();
  expect(fixture.audioStart).not.toHaveBeenCalled();
  expect(fixture.peer).toBeUndefined();
  expect(setCallAudio).not.toHaveBeenCalled();
});
