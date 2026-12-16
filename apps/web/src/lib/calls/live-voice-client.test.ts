import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { startLiveVoiceSession } from "./live-voice-client.js";
import { speechRate } from "./speech-rate-preference.js";

afterEach(() => vi.unstubAllGlobals());

it("accepts typed control while microphone permission is pending and releases a late stream", async () => {
  vi.stubGlobal("window", { location: new URL("https://example.test") });
  const grant = deferred<MediaStream>();
  const getUserMedia = vi.fn(() => grant.promise);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal(
    "AudioContext",
    class {
      async close() {}
    },
  );
  const send = vi.fn();
  let disconnect!: () => void;
  let receive!: (data: unknown) => void;
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 1;
      send = send;
      onclose?: () => void;
      onmessage?: (event: { data: string }) => void;
      constructor() {
        disconnect = () => this.onclose?.();
        receive = (data) => this.onmessage?.({ data: JSON.stringify(data) });
      }
      close() {}
    },
  );
  const onEnd = vi.fn();
  const onUpdate = vi.fn();
  const onTextAccepted = vi.fn();
  const client = startLiveVoiceSession({
    callId: "call",
    botId: "bot",
    screen: { app: "Notes", deviceId: "desktop", liveGrant: "grant" },
    isActive: () => true,
    isMuted: () => false,
    onUpdate,
    onTextAccepted,
    onFallback: vi.fn(),
    onEnd,
  });
  receive({ type: "select_screen" });
  expect(getUserMedia).not.toHaveBeenCalled();
  receive({ type: "ready", screen: true });
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(onUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ connectedAt: expect.any(Number) }),
  );
  client.sendText("Show me the toolbar");
  expect(JSON.parse(send.mock.calls.at(-1)![0])).toEqual({
    type: "text",
    text: "Show me the toolbar",
  });
  expect(onTextAccepted).not.toHaveBeenCalled();
  receive({ type: "text_accepted", text: "Show me the toolbar" });
  expect(onTextAccepted).toHaveBeenCalledExactlyOnceWith("Show me the toolbar");
  disconnect();
  expect(onEnd).toHaveBeenCalledWith(expect.any(String));
  const stop = vi.fn();
  grant.resolve({ getTracks: () => [{ stop }] } as unknown as MediaStream);
  await flush();
  expect(stop).toHaveBeenCalledOnce();
});

it.each([
  { paced: undefined, rate: 2 },
  { paced: true, rate: 1 },
])("plays all speech at $rate× when its pace is fixed: $paced", async ({ paced, rate }) => {
  vi.stubGlobal("window", { location: new URL("https://example.test") });
  const microphone = { getTracks: () => [] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => microphone } });
  const node = () => ({ gain: {}, connect() {}, start() {}, stop() {}, disconnect() {} });
  const rates: { value: number }[] = [];
  vi.stubGlobal(
    "AudioContext",
    class {
      currentTime = 0;
      createMediaStreamSource = node;
      createScriptProcessor = node;
      createGain = node;
      createBuffer = (_channels: number, length: number, sampleRate: number) => ({
        duration: length / sampleRate,
        getChannelData: () => new Float32Array(length),
      });
      createBufferSource() {
        const playbackRate = { value: 1 };
        rates.push(playbackRate);
        return { ...node(), playbackRate };
      }
      async close() {}
    },
  );
  let receive!: (data: unknown) => void;
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      onmessage?: (event: { data: string }) => void;
      constructor() {
        receive = (data) => this.onmessage?.({ data: JSON.stringify(data) });
      }
      close() {}
    },
  );
  speechRate.set(2);
  const client = startLiveVoiceSession({
    callId: "call",
    botId: "bot",
    isActive: () => true,
    isMuted: () => false,
    onUpdate: vi.fn(),
    onFallback: vi.fn(),
    onEnd: vi.fn(),
  });
  try {
    receive({ type: "ready", callId: "call", provider: "any", paced });
    await flush();
    const halfSecond = btoa("\0".repeat(24_000));
    receive({ type: "audio", payload: halfSecond });
    receive({ type: "audio", payload: halfSecond });
    expect(rates.map(({ value }) => value)).toEqual([rate, rate]);
  } finally {
    client.close();
    speechRate.set(1);
  }
});
