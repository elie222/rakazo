import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { startLiveVoiceSession } from "./live-voice-client.js";

afterEach(() => vi.unstubAllGlobals());

/** The page, with a microphone whose sound comes from the returned processor. */
function stubBrowser(getUserMedia: () => Promise<unknown>) {
  vi.stubGlobal("window", { location: new URL("https://example.test") });
  vi.stubGlobal("navigator", { language: "en-US", mediaDevices: { getUserMedia } });
  const processor = { connect() {}, disconnect() {}, onaudioprocess: (_event: unknown) => {} };
  vi.stubGlobal(
    "AudioContext",
    class {
      sampleRate = 24000;
      createScriptProcessor() {
        return processor;
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createGain() {
        return { gain: { value: 1 }, connect() {} };
      }
      async close() {}
    },
  );
  return processor;
}

it.each([
  "disconnect",
  "voice stop",
  "local failure",
  "local mute",
  "local stop",
  "local command",
  "local follow-up",
  "local overload",
  "local decision",
  "local decision replaced",
  "local decision yes",
  "local decision cancel",
  "local decision allow once",
  "local decision correction",
])("handles Live microphone input on %s", async (end) => {
  const grant = deferred<MediaStream>();
  const getUserMedia = vi.fn(() => grant.promise);
  const processor = stubBrowser(getUserMedia);
  const recognition = deferred<string | null>();
  const transcribe = vi
    .fn()
    .mockReturnValueOnce(recognition.promise)
    .mockResolvedValue("Stop live control.");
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
      constructor(url: string) {
        expect(new URL(url).searchParams.has("botId")).toBe(false);
        disconnect = () => this.onclose?.();
        receive = (data) => this.onmessage?.({ data: JSON.stringify(data) });
      }
      close() {}
    },
  );
  const onApp = vi.fn();
  const onEnd = vi.fn();
  const onUpdate = vi.fn();
  const onTextAccepted = vi.fn();
  const onApproval = vi.fn();
  const client = startLiveVoiceSession({
    onApproval,
    callId: "call",
    transcribe: end.startsWith("local") ? transcribe : undefined,
    screen: { app: "Notes", deviceId: "desktop", liveGrant: "grant" },
    isActive: () => true,
    isMuted: () => false,
    onApp,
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
  receive({ type: "active_app", name: "Mail" });
  expect(onApp).toHaveBeenCalledExactlyOnceWith("Mail");
  client.sendText("Show me the toolbar");
  expect(JSON.parse(send.mock.calls.at(-1)![0])).toEqual({
    type: "text",
    text: "Show me the toolbar",
  });
  expect(onTextAccepted).not.toHaveBeenCalled();
  receive({ type: "text_accepted", text: "Show me the toolbar" });
  expect(onTextAccepted).toHaveBeenCalledExactlyOnceWith("Show me the toolbar");
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
  if (end.startsWith("local")) {
    grant.resolve(stream);
    await flush();
    send.mockClear();
    function speak() {
      for (let i = 0; i < 32; i++) {
        processor.onaudioprocess({
          inputBuffer: { getChannelData: () => new Float32Array(512).fill(i < 10 ? 0.1 : 0) },
        });
      }
    }
    if (end.startsWith("local decision")) {
      receive({ type: "approval", action: { id: "first", control: "Open" } });
      expect(onApproval).toHaveBeenCalledWith({ id: "first", control: "Open" });
      speak();
      if (end.endsWith("replaced"))
        receive({ type: "approval", action: { id: "second", control: "Save" } });
      if (end.endsWith("correction")) {
        const text = "No, open Notes instead.";
        recognition.resolve(text);
        await flush();
        expect(send.mock.calls.map(([data]) => JSON.parse(data))).toEqual([
          { type: "text", text, turn: expect.any(Number) },
        ]);
        client.close();
        return;
      }
      const cancel = end.endsWith("cancel");
      recognition.resolve(
        cancel || end.endsWith("replaced")
          ? "Cancel action."
          : end.endsWith("yes")
            ? "Yes."
            : end.endsWith("allow once")
              ? "Allow once."
              : "Allow 42.",
      );
      await flush();
      expect(send.mock.calls.map(([data]) => JSON.parse(data))).toEqual(
        cancel ? [{ type: "decision", id: "first", allow: false }] : [],
      );
      if (end === "local decision") {
        client.decide?.("first", true);
        expect(send.mock.calls.map(([data]) => JSON.parse(data))).toEqual([
          { type: "decision", id: "first", allow: true },
        ]);
      }
      client.close();
      return;
    }
    speak();
    if (end === "local follow-up" || end === "local mute") speak();
    if (end === "local overload") {
      speak();
      speak();
      speak();
    }
    expect(transcribe).toHaveBeenCalledOnce();
    if (end === "local mute") client.setMuted(true);
    recognition.resolve(
      end === "local failure" ? null : end === "local stop" ? "Stop live control." : "Open Notes",
    );
    await flush();
    const messages = send.mock.calls.map(([data]) => JSON.parse(data));
    expect(messages[0]).toEqual({ type: "recognizing", turn: expect.any(Number) });
    if (end === "local follow-up") {
      expect(transcribe).toHaveBeenCalledTimes(2);
      expect(messages.slice(1)).toEqual([
        { type: "text", text: "Open Notes", turn: messages[0].turn },
        { type: "recognizing", turn: messages[0].turn + 1 },
        { type: "end" },
      ]);
      expect(stop).toHaveBeenCalledOnce();
      return;
    }
    expect(transcribe).toHaveBeenCalledOnce();
    expect(messages.slice(1)).toEqual(
      end === "local stop"
        ? [{ type: "end" }]
        : end === "local command"
          ? [{ type: "text", text: "Open Notes", turn: messages[0].turn }]
          : [],
    );
    if (end === "local failure" || end === "local overload") {
      expect(onUpdate).toHaveBeenCalledWith({ muted: true, microphoneError: expect.any(String) });
      expect(stop).toHaveBeenCalledOnce();
    }
    client.close();
    expect(stop).toHaveBeenCalledOnce();
    return;
  }
  if (end === "disconnect") {
    disconnect();
    expect(onEnd).toHaveBeenCalledWith(expect.any(String));
  } else {
    receive({ type: "transcript", speaker: "bot", text: "Stop live control." });
    receive({ type: "transcript", speaker: "user", text: "How do I stop live control?" });
    expect(onEnd).not.toHaveBeenCalled();
    receive({ type: "transcript", speaker: "user", text: "Stop live control." });
    expect(onEnd).toHaveBeenCalledWith(undefined);
    expect(JSON.parse(send.mock.calls.at(-1)![0])).toEqual({ type: "end" });
  }
  grant.resolve(stream);
  await flush();
  expect(stop).toHaveBeenCalledOnce();
});

it.each([
  ["sends what the caller said while the call connected", false],
  ["keeps the microphone shut until a call from the bot connects", true],
])("%s", async (_name, botSpeaksFirst) => {
  const stop = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
  const processor = stubBrowser(getUserMedia);
  const sent: { type: string }[] = [];
  let receive!: (data: unknown) => void;
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 1;
      onmessage?: (event: { data: string }) => void;
      constructor() {
        receive = (data) => this.onmessage?.({ data: JSON.stringify(data) });
      }
      send(data: string) {
        sent.push(JSON.parse(data));
      }
      close() {}
    },
  );
  let muted = true;
  const onUpdate = vi.fn();
  const client = startLiveVoiceSession({
    botId: "bot",
    callId: "call",
    botSpeaksFirst,
    isActive: () => true,
    isMuted: () => muted,
    onUpdate,
    onFallback: vi.fn(),
    onEnd: vi.fn(),
  });
  const speak = () =>
    processor.onaudioprocess({
      inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.1) },
    });
  await flush();
  expect(getUserMedia).toHaveBeenCalledTimes(botSpeaksFirst ? 0 : 1);
  speak();
  expect(onUpdate).not.toHaveBeenCalled();
  muted = false;
  speak();
  speak();
  expect(sent).toEqual([]);
  receive({ type: "ready", callId: "call", provider: "p" });
  await flush();
  speak();
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(sent.filter(({ type }) => type === "audio")).toHaveLength(botSpeaksFirst ? 1 : 3);
  expect(onUpdate.mock.calls.filter(([patch]) => patch.microphoneReady)).toHaveLength(
    botSpeaksFirst ? 0 : 1,
  );
  client.close();
  expect(stop).toHaveBeenCalledOnce();
});
