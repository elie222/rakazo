// @vitest-environment jsdom

import type * as CoreModule from "@rakazo/core";
import { runThreadSubscription } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  answerCallApproval,
  endCall,
  forgetSignedInUser,
  getSnapshot,
  startCall,
  syncCallIdentity,
} from "./call-session";
import { callDictation } from "./dictation.js";
import { startLiveVoiceSession } from "./live-voice-client.js";
import { speaker } from "./tts.js";
import { invalidateVoiceConsent } from "./voice-consent.js";

vi.mock("@rakazo/core", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreModule>()),
  runThreadSubscription: vi.fn(async () => undefined),
}));
vi.mock("./call-pickup.js", () => ({ pickUp: vi.fn(async () => undefined) }));
vi.mock("./dictation.js", () => ({
  recognitionLanguage: () => "en-US",
  usesServerDictation: vi.fn(() => false),
  dictation: { state: { status: "idle" }, stop: vi.fn() },
  callDictation: {
    recording: false,
    recordingOrStarting: false,
    listen: vi.fn(async () => undefined),
    stop: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
  },
}));
vi.mock("./live-voice-client.js", () => ({
  startLiveVoiceSession: vi.fn(() => ({ setMuted: vi.fn(), sendText: vi.fn(), close: vi.fn() })),
}));
vi.mock("./tts.js", () => ({
  speaker: {
    speak: vi.fn(async () => undefined),
    queue: vi.fn(async () => undefined),
    relabel: vi.fn(),
    stop: vi.fn(),
    unlock: vi.fn(),
    isSpeaking: vi.fn(() => false),
    subscribe: vi.fn(() => () => undefined),
    state: { status: "idle" },
  },
}));

const baseSnapshot = {
  botId: "bot",
  threadId: "thread",
  cursor: 1,
  messages: [],
  olderCursor: null,
  run: null,
};

/** Each request as `[procedure, the Space its header names]`. */
let sent: Array<[string, string | null]>;
let currentSnapshot: Record<string, unknown>;

function stubRpcFetch(overrides: Partial<Record<string, () => Promise<Response> | Response>> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (request: Request, init?: RequestInit) => {
      const procedure = new URL(request.url).pathname.slice("/rpc/".length);
      sent.push([
        procedure,
        new Headers(init?.headers ?? request.headers).get("x-rakazo-space-id"),
      ]);
      const custom = overrides[procedure];
      if (custom) return custom();
      if (procedure === "threads/subscribe") {
        return new Response("", { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({
        json: {
          "aiConsent/status": { scope: "space", version: "1", recipients: [] },
          "threads/get": currentSnapshot,
          "threads/head": { threadId: "thread", cursor: 1 },
          "threads/send": { runId: "run-1", taskId: "task-1" },
          "threads/followUp": { runId: "run-2", taskId: "task-2" },
          "threads/answer": { ok: true },
          "threads/endCall": { ok: true },
        }[procedure],
      });
    }),
  );
}

beforeEach(() => {
  localStorage.setItem("rakazo:space-id", "space-x");
  sent = [];
  currentSnapshot = baseSnapshot;
  stubRpcFetch();
});

afterEach(async () => {
  endCall();
  await flush();
  forgetSignedInUser();
  invalidateVoiceConsent();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([
  {
    label: "explicit Space",
    initialStorage: "space-other",
    spaceId: "space-x",
    expected: "space-x",
  },
  {
    label: "explicit default Space (null)",
    initialStorage: "space-other",
    spaceId: null,
    expected: null,
  },
  {
    label: "unset Space captured at startCall",
    initialStorage: "space-x",
    spaceId: undefined,
    expected: "space-x",
  },
])(
  "keeps every thread RPC, dictation and reply speech in $label after another tab switches",
  async ({ initialStorage, spaceId, expected }) => {
    localStorage.setItem("rakazo:space-id", initialStorage);
    startCall({ botId: "bot", botName: "Ada", transcribe: false, spaceId });
    await flush();
    // Another tab switches Spaces mid-call.
    localStorage.setItem("rakazo:space-id", "space-y");

    const sub = vi.mocked(runThreadSubscription).mock.calls.at(-1)![0];
    await sub.loadInitial();
    await sub.loadHead();
    const events = await sub.subscribe(1, new AbortController().signal);
    for await (const _event of events) {
      // Drain empty stream.
    }

    const listen = vi.mocked(callDictation.listen);
    expect(listen).toHaveBeenLastCalledWith(expect.objectContaining({ spaceId: expected }));

    // 1) Normal turn -> threads/send, followed by threads/get and spoken reply.
    currentSnapshot = {
      ...baseSnapshot,
      cursor: 2,
      messages: [
        {
          id: "msg-reply",
          role: "bot",
          runId: "run-1",
          createdAt: "2026-12-19T00:00:00.000Z",
          blocks: [{ kind: "text", text: "Hello from Space." }],
        },
      ],
    };
    await listen.mock.calls.at(-1)![0].onFinal("are you there");
    await flush();
    expect(speaker.speak).toHaveBeenCalledWith(
      "Hello from Space.",
      expect.objectContaining({ spaceId: expected }),
    );

    // 2) Turn while a run is active -> threads/followUp.
    currentSnapshot = {
      ...baseSnapshot,
      cursor: 3,
      run: { id: "run-2", status: "running" },
      messages: [],
    };
    await sub.refresh();
    await listen.mock.calls.at(-1)![0].onFinal("one more thing");
    await flush();

    // 3) Spoken answer to a pending question -> threads/answer.
    currentSnapshot = {
      ...baseSnapshot,
      cursor: 4,
      run: { id: "run-3", status: "waiting_input" },
      messages: [
        {
          id: "msg-ask",
          role: "bot",
          runId: "run-3",
          createdAt: "2026-12-19T00:00:00.000Z",
          blocks: [{ kind: "ask", text: "Should I proceed?", status: "pending" }],
        },
      ],
    };
    await sub.refresh();
    await listen.mock.calls.at(-1)![0].onFinal("yes please");
    await flush();

    endCall();
    await vi.waitFor(() =>
      expect(sent.map(([procedure]) => procedure)).toContain("threads/endCall"),
    );

    expect(sent).toContainEqual(["threads/get", expected]);
    expect(sent).toContainEqual(["threads/head", expected]);
    expect(sent).toContainEqual(["threads/subscribe", expected]);
    expect(sent).toContainEqual(["threads/send", expected]);
    expect(sent).toContainEqual(["threads/followUp", expected]);
    expect(sent).toContainEqual(["threads/answer", expected]);
    expect(sent).toContainEqual(["threads/endCall", expected]);
    expect(sent.every(([, header]) => header === expected)).toBe(true);
  },
);

it.each([
  { label: "explicit Space", spaceId: "space-x", expected: "space-x" },
  { label: "explicit default Space (null)", spaceId: null, expected: null },
])("speaks the bot's opening in $label", async ({ spaceId, expected }) => {
  localStorage.setItem("rakazo:space-id", "space-y");
  startCall({
    botId: "bot",
    botName: "Ada",
    spaceId,
    answered: { callId: "call", opening: "Hello there." },
  });
  await flush();
  expect(speaker.speak).toHaveBeenCalledWith(
    "Hello there.",
    expect.objectContaining({ spaceId: expected }),
  );
});

it("answers an approval card in the call's Space after another tab switches", async () => {
  syncCallIdentity("user-1");
  currentSnapshot = {
    ...baseSnapshot,
    run: { id: "run-1", status: "waiting_input", userId: "user-1" },
    messages: [
      {
        id: "msg-1",
        role: "bot",
        runId: "run-1",
        createdAt: "2026-12-19T00:00:00.000Z",
        blocks: [
          {
            kind: "ask",
            text: "Request example.test?",
            approvalEffectId: "effect-1",
            status: "pending",
            actions: [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ],
          },
        ],
      },
    ],
  };
  startCall({ botId: "bot", botName: "Ada", transcribe: false, spaceId: "space-x" });
  await flush();
  localStorage.setItem("rakazo:space-id", "space-y");
  await vi.mocked(runThreadSubscription).mock.calls.at(-1)![0].loadInitial();
  const approval = getSnapshot()?.approval;
  expect(approval).toBeDefined();
  await answerCallApproval(approval!, "deny");
  expect(sent).toContainEqual(["threads/answer", "space-x"]);
});

it.each([
  {
    label: "explicit Space",
    initialStorage: "space-other",
    spaceId: "space-x",
    expected: "space-x",
  },
  {
    label: "explicit default Space (null)",
    initialStorage: "space-other",
    spaceId: null,
    expected: null,
  },
  {
    label: "unset Space captured at startCall",
    initialStorage: "space-x",
    spaceId: undefined,
    expected: "space-x",
  },
])(
  "pins live voice consent and session to $label even if storage switches before connect",
  async ({ initialStorage, spaceId, expected }) => {
    localStorage.setItem("rakazo:space-id", initialStorage);
    const consentReady = deferred<Response>();
    stubRpcFetch({
      "aiConsent/status": () => consentReady.promise,
    });

    startCall({
      botId: "bot",
      botName: "Ada",
      realtime: true,
      liveFallbacks: true,
      spaceId,
    });
    // Another tab switches Spaces while consent is in flight.
    localStorage.setItem("rakazo:space-id", "space-y");
    consentReady.resolve(Response.json({ json: { scope: "space", version: "1", recipients: [] } }));

    await vi.waitFor(() => expect(startLiveVoiceSession).toHaveBeenCalledOnce());
    expect(sent).toContainEqual(["aiConsent/status", expected]);
    expect(startLiveVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot", spaceId: expected }),
    );
  },
);

it("hangs up the first call in its own Space even if a second call starts in another Space", async () => {
  const sendPending = deferred<Response>();
  stubRpcFetch({
    "threads/send": () => sendPending.promise,
  });

  startCall({ botId: "bot-a", botName: "Ada", transcribe: false, spaceId: "space-a" });
  await flush();
  const firstOnFinal = vi.mocked(callDictation.listen).mock.calls.at(-1)![0].onFinal;
  void firstOnFinal("hold on");
  await flush();

  // Starting a second call in Space B ends the first call, whose hang-up waits for its pending send.
  startCall({ botId: "bot-b", botName: "Bea", transcribe: false, spaceId: "space-b" });
  await flush();
  localStorage.setItem("rakazo:space-id", "space-c");

  sendPending.resolve(Response.json({ json: { runId: "run-a", taskId: "task-a" } }));
  await vi.waitFor(() => expect(sent).toContainEqual(["threads/endCall", "space-a"]));
});
