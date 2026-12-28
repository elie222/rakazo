// @vitest-environment jsdom

import type { IncomingBotCall } from "@rakazo/contracts";
import type * as CoreModule from "@rakazo/core";
import { CALL_ENDED_HOLD_MS } from "@rakazo/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  subscribeCalls: vi.fn(),
  voiceStatus: vi.fn(),
  answerCall: vi.fn(),
  createSpaceRpc: vi.fn(),
  endCall: vi.fn(),
  declineIncomingCall: vi.fn(),
  callInputReady: false,
  selectedSpaceId: null as string | null,
}));

vi.mock("@rakazo/ui-web", () => ({
  BotAvatar: () => null,
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  defaultBotAvatarValue: () => "",
  Button: ({ children, ...props }: { children: ReactNode }) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("@rakazo/core", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreModule>()),
  runThreadSubscription: vi.fn(async () => undefined),
}));
vi.mock("./lib/calls/call-pickup.js", () => ({ pickUp: () => new Promise(() => undefined) }));
vi.mock("./lib/calls/dictation.js", () => ({
  dictation: { state: { status: "idle" }, stop: vi.fn() },
  callDictation: { listen: vi.fn(), stop: vi.fn(), subscribe: () => () => undefined },
  callInputAvailable: () => mocks.callInputReady,
  usesServerDictation: () => false,
}));
vi.mock("./lib/calls/tts.js", () => ({
  speaker: {
    speak: vi.fn(),
    stop: vi.fn(),
    unlock: vi.fn(),
    isSpeaking: () => false,
    subscribe: () => () => {},
  },
}));
vi.mock("./lib/auth/auth", () => ({
  authClient: {
    useSession: () => ({
      isPending: false,
      data: { user: { id: "user-1" } },
      error: null,
      refetch: vi.fn(),
    }),
  },
}));
vi.mock("./lib/bootstrap", () => ({
  getLabs: () => [],
  subscribeLabs: () => () => {},
}));
vi.mock("./lib/query/rpc", () => {
  const client = {
    me: mocks.me,
    voice: { status: mocks.voiceStatus },
    collections: { list: vi.fn(async () => []) },
  };
  const rpc = {
    ...client,
    analytics: { screen: vi.fn(async () => ({ ok: true })) },
    threads: { answerCall: mocks.answerCall, endCall: mocks.endCall },
    notifications: {
      declineIncomingCall: mocks.declineIncomingCall,
      subscribeCalls: mocks.subscribeCalls,
    },
  };
  return {
    clearSpaceSelection: vi.fn(),
    createSpaceRpc: (spaceId: string | null) => {
      mocks.createSpaceRpc(spaceId);
      return rpc;
    },
    recheckSessionOnUnauthorized: vi.fn(),
    rpc,
    rpcForSpace: () => client,
    selectedSpaceId: () => mocks.selectedSpaceId,
  };
});
vi.mock("./lib/platform/performance", () => ({ markOnce: () => {}, markAfterPaint: () => {} }));
vi.mock("./components/billing/SubscriptionGate", () => ({
  SubscriptionGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./components/messages/markdown-link-prompt", () => ({
  MarkdownLinkPrompt: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./pages/Shell", () => ({
  ShellPage: () => <Link to="/app/artifacts">Artifacts</Link>,
}));
vi.mock("./pages/space/Artifacts", () => ({ ArtifactsPage: () => <div>Artifacts page</div> }));

import { App } from "./App";
import { useIncomingCalls } from "./components/call/use-incoming-calls";
import { endCall, getEndedNotice, getSnapshot, startCall } from "./lib/calls/call-session";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function find(selector: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(selector);
}

function button(name: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
}

async function settle() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await act(async () => {
      await flush();
    });
  }
}

/** The server's call stream: each push replaces the ringing calls, as its frames do. */
let pushCalls: (calls: IncomingBotCall[]) => void = () => {};
function callStream(signal: AbortSignal) {
  const frames: IncomingBotCall[][] = [];
  let wake: Deferred | undefined;
  pushCalls = (calls) => {
    frames.push(calls);
    wake?.resolve();
  };
  signal.addEventListener("abort", () => wake?.resolve());
  return (async function* () {
    while (!signal.aborted) {
      const calls = frames.shift();
      if (calls) yield { type: "incoming.calls" as const, payload: { calls } };
      else {
        wake = deferred();
        await wake.promise;
      }
    }
  })();
}

async function render(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.clearAllMocks();
  mocks.callInputReady = false;
  mocks.selectedSpaceId = null;
  mocks.me.mockImplementation(async () => ({ phoneCallsEnabled: true, spaceId: "space-1" }));
  mocks.subscribeCalls.mockImplementation(async (_input, { signal }) => callStream(signal));
  mocks.voiceStatus.mockImplementation(async () => ({ ready: true, transcribe: false }));
  mocks.answerCall.mockResolvedValue({ opening: "Ready?", reason: "Review" });
  mocks.endCall.mockResolvedValue(undefined);
  mocks.declineIncomingCall.mockResolvedValue({ ok: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  endCall();
  await flush();
  if (getEndedNotice()) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, CALL_ENDED_HOLD_MS + 20));
    });
  }
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps an ongoing call in reach after leaving the shell", async () => {
  startCall({ botId: "bot-1", botName: "Test bot" });
  await render("/app/bot-1");
  await act(async () => find('a[href="/app/artifacts"]')?.click());
  await settle();
  expect(container.textContent).toContain("Artifacts page");
  expect(find('[data-testid="call-view"]')).not.toBeNull();
  expect(button("Mute")).not.toBeNull();

  await act(async () => button("Minimize call")?.click());
  expect(find('[data-testid="call-view"]')).toBeNull();
  await act(async () => find('[data-testid="call-return-bar"]')?.click());
  expect(find('[data-testid="call-view"]')).not.toBeNull();

  await act(async () => button("Hang up")?.click());
  await settle();
  expect(find('[data-testid="call-view"]')).not.toBeNull();
  expect(container.textContent).toContain("Call ended");
  expect(mocks.endCall).toHaveBeenCalledOnce();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, CALL_ENDED_HOLD_MS + 20));
  });
  expect(find('[data-testid="call-view"]')).toBeNull();
});

const ringing = (callId: string, spaceId = "space-1") =>
  ({
    id: "bot-1",
    spaceId,
    name: "Test bot",
    incomingCall: {
      callId,
      reason: "Review",
      opening: "Ready?",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  }) as IncomingBotCall;

it.each([undefined, "space-2"])("drops prior rings on the first commit for %s", async (spaceId) => {
  const commits: IncomingBotCall[][] = [];
  function Probe({ scope }: { scope?: string }) {
    const calls = useIncomingCalls(scope);
    useLayoutEffect(() => {
      commits.push(calls);
    });
    return null;
  }

  await act(async () => root.render(<Probe scope="space-1" />));
  const call = ringing("call-1");
  await act(async () => pushCalls([call]));
  expect(commits.at(-1)).toEqual([call]);

  commits.length = 0;
  await act(async () => root.render(<Probe scope={spaceId} />));
  expect(commits[0]).toEqual([]);
});

it("rings for an incoming call on a page outside the shell", async () => {
  await render("/app/artifacts");
  expect(container.textContent).toContain("Artifacts page");
  expect(find('[data-testid="incoming-call"]')).toBeNull();
  await act(async () => pushCalls([ringing("call-1")]));
  await settle();
  expect(find('[data-testid="incoming-call"]')?.getAttribute("aria-label")).toBe(
    "Test bot is calling you",
  );

  const answer = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Answer",
  );
  expect(answer?.disabled).toBe(true);
  const decline = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Decline",
  );
  await act(async () => decline?.click());
  await settle();
  expect(mocks.declineIncomingCall).toHaveBeenCalledWith(
    { callId: "call-1" },
    { context: { spaceId: "space-1" } },
  );
  expect(find('[data-testid="incoming-call"]')).toBeNull();
});

it("stops ringing when the call stream says the call ended, and ignores other Spaces", async () => {
  await render("/app/artifacts");
  await act(async () => pushCalls([ringing("call-1", "space-2")]));
  await settle();
  expect(find('[data-testid="incoming-call"]')).toBeNull();
  await act(async () => pushCalls([ringing("call-2")]));
  await settle();
  expect(find('[data-testid="incoming-call"]')).not.toBeNull();
  await act(async () => pushCalls([]));
  await settle();
  expect(find('[data-testid="incoming-call"]')).toBeNull();
  expect(mocks.subscribeCalls).toHaveBeenCalledOnce();
});

it("keeps an answered call alive on the current page when another tab switched Spaces", async () => {
  mocks.callInputReady = true;
  mocks.selectedSpaceId = "space-1";
  const answering = deferred<{ opening: string; reason: string }>();
  mocks.answerCall.mockReturnValueOnce(answering.promise);

  await render("/app/artifacts");
  await act(async () => pushCalls([ringing("call-1", "space-1")]));
  await settle();

  const answer = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Answer",
  );
  expect(answer?.disabled).toBe(false);
  await act(async () => answer?.click());

  // Another tab switches Spaces while the answer settles.
  mocks.selectedSpaceId = "space-2";
  await act(async () => answering.resolve({ opening: "Ready?", reason: "Review" }));
  await settle();

  expect(container.textContent).toContain("Artifacts page");
  expect(find('[data-testid="call-view"]')).not.toBeNull();
  expect(getSnapshot()?.botId).toBe("bot-1");
  expect(mocks.answerCall).toHaveBeenCalledWith(
    { botId: "bot-1", callId: "call-1", answerKey: expect.any(String) },
    { context: { spaceId: "space-1" } },
  );
  expect(mocks.createSpaceRpc).toHaveBeenLastCalledWith("space-1");
});
