import { deferred } from "@rakazo/core/test-async";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), subscribeThread: vi.fn() }));
vi.mock("../api/api", () => ({
  rpc: mocks.rpc,
  captureApiRequestContext: async () => ({ sessionGeneration: 1 }),
}));
vi.mock("../api/api-live", () => ({ subscribeThread: mocks.subscribeThread }));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../i18n/i18n", () => ({
  deviceLanguage: async () => "en",
  getActiveUiLocale: () => "en",
}));
vi.mock("../voice/dictation", () => ({}));
vi.mock("../voice/voice", () => ({
  createSpeechOwner: () => ({}),
  ensureVoiceConsent: vi.fn(),
  queueSpeech: vi.fn(),
  setCallAudio: vi.fn(),
  speakText: vi.fn(),
  stopSpeaking: vi.fn(),
}));
vi.mock("../voice/voice-clip", () => ({ recordClip: vi.fn(), transcribeClip: vi.fn() }));
vi.mock("./call-sounds", () => ({
  playCallCue: vi.fn(),
  preloadWaitSound: vi.fn(),
  releaseWaitSound: vi.fn(),
  startWaitSound: vi.fn(),
  stopWaitSound: vi.fn(),
}));

const { productionDeps } = await import("./call-deps");

beforeEach(() => vi.clearAllMocks());

it("sends each turn to the chat the call began in, and hangs up once the bot moves it", async () => {
  const loaded = deferred();
  const stream = deferred();
  mocks.subscribeThread.mockImplementation(() => {
    loaded.resolve();
    return stream.promise;
  });
  mocks.rpc.mockImplementation(async (path: string) => {
    if (path === "threads/get") return { threadId: "thread-private", cursor: 1, messages: [] };
    throw Object.assign(new Error("This chat changed. Open it again to send."), {
      status: 409,
      code: "CHAT_MOVED",
    });
  });
  const onFeedLost = vi.fn();
  const deps = productionDeps({
    callId: "call-1",
    autoLanguage: false,
    generation: 1,
    onUnauthorized: vi.fn(),
    onFeedLost,
  });
  const stop = deps.watch("bot-1", vi.fn(), vi.fn(), vi.fn());
  await loaded.promise;

  await expect(deps.send("bot-1", "hello", "nonce-1")).rejects.toThrow("This chat changed");

  expect(mocks.rpc).toHaveBeenCalledWith(
    "threads/send",
    expect.objectContaining({ botId: "bot-1", expectedThreadId: "thread-private" }),
    expect.anything(),
  );
  expect(onFeedLost).toHaveBeenCalledOnce();
  stop();
  stream.resolve();
});

it("holds a call to the chat it was placed from, before and after that chat loads", async () => {
  const loaded = deferred();
  const stream = deferred();
  mocks.subscribeThread.mockImplementation(() => {
    loaded.resolve();
    return stream.promise;
  });
  mocks.rpc.mockImplementation(async (path: string) => {
    if (path === "threads/get") return { threadId: "thread-shared", cursor: 1, messages: [] };
    return { runId: "run-1", taskId: "task-1" };
  });
  const deps = productionDeps({
    callId: "call-1",
    autoLanguage: false,
    generation: 1,
    onUnauthorized: vi.fn(),
    onFeedLost: vi.fn(),
    threadId: "thread-private",
  });
  const sentTo = () =>
    (
      mocks.rpc.mock.calls.findLast(([path]) => path === "threads/send")?.[1] as {
        expectedThreadId?: string;
      }
    )?.expectedThreadId;

  await deps.send("bot-1", "before it loads", "nonce-1");
  expect(sentTo()).toBe("thread-private");
  const stop = deps.watch("bot-1", vi.fn(), vi.fn(), vi.fn());
  await loaded.promise;
  await deps.send("bot-1", "after it loads", "nonce-2");
  expect(sentTo()).toBe("thread-private");
  stop();
  stream.resolve();
});
