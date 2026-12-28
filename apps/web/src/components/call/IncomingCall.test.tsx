// @vitest-environment jsdom

import type { Bot } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { voiceWorkInProgress } from "../../lib/calls/call-activity";
import { callAutoLanguage } from "../../lib/calls/call-language-preference";
import { getSnapshot, isLeavingSession, startCall } from "../../lib/calls/call-session";
import type { CallState } from "../../lib/calls/call-state";
import { rpc } from "../../lib/query/rpc";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { IncomingCall } from "./IncomingCall";

vi.mock("@rakazo/ui-web", () => ({
  BotAvatar: () => null,
  defaultBotAvatarValue: () => "",
  Button: ({ children, ...props }: { children: ReactNode }) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("../../lib/calls/call-session", () => ({
  getSnapshot: vi.fn(() => null),
  isLeavingSession: vi.fn(() => false),
  prepareCallAudio: vi.fn(),
  startCall: vi.fn(),
  useCallSession: () => null,
  useCallEndedNotice: () => null,
}));
const selection = vi.hoisted(() => ({ spaceId: "space-1" as string | null }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: {
    threads: {
      answerCall: vi.fn(),
      confirmCallAnswer: vi.fn(),
      endCall: vi.fn(),
      releaseCallAnswer: vi.fn(),
    },
    notifications: { declineIncomingCall: vi.fn() },
  },
  selectedSpaceId: () => selection.spaceId,
  createSpaceRpc: () => ({}),
  rpcForSpace: () => ({}),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const close = vi.fn();
const notify = vi.fn();
let visibility: DocumentVisibilityState = "hidden";
const start = Date.parse("2026-10-15T00:00:00Z");
function bot(callId: string, expiresAt: number): Bot {
  return {
    id: "bot-1",
    name: "Test bot",
    incomingCall: {
      callId,
      reason: "Review",
      opening: "Ready?",
      expiresAt: new Date(expiresAt).toISOString(),
    },
  } as Bot;
}
/** Below md the call view covers the app. */
function viewport(width: number) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("matchMedia", () => ({
    matches: width < 768,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}
/** Base UI moves focus a microtask and an animation frame after a change. */
async function flushFocus() {
  await act(() => vi.advanceTimersByTimeAsync(50));
}
function render(bots: Bot[]) {
  act(() => root.render(<IncomingCall ready bots={bots} onAnswered={vi.fn()} />));
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  viewport(1024);
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      close = close;
      constructor(...args: unknown[]) {
        notify(...args);
      }
    },
  );
  visibility = "hidden";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.clearAllMocks();
  selection.spaceId = "space-1";
  vi.mocked(rpc.threads.answerCall).mockReset();
  vi.mocked(rpc.notifications.declineIncomingCall).mockReset();
  vi.mocked(rpc.threads.endCall).mockReset();
  vi.mocked(isLeavingSession).mockReturnValue(false);
  vi.mocked(getSnapshot).mockReturnValue(null);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("uses current time after idle and rejects already expired calls", () => {
  render([]);
  vi.setSystemTime(start + 300_000);
  render([bot("old", start + 45_000)]);
  expect(container.querySelector('[data-testid="incoming-call"]')).toBeNull();
  render([bot("new", start + 315_000)]);
  expect(container.querySelector('[data-testid="incoming-call"]')).not.toBeNull();
  act(() => vi.advanceTimersByTime(1000));
  expect(container.querySelector('[data-testid="incoming-call"]')).not.toBeNull();
});

it("keeps the notification across roster refreshes and closes it on remote answer", () => {
  render([bot("call-1", start + 45_000)]);
  render([bot("call-1", start + 45_000)]);
  expect(notify).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  render([]);
  expect(close).toHaveBeenCalledOnce();
});

it("notifies when a visible call's tab becomes hidden", () => {
  visibility = "visible";
  render([bot("call-1", start + 45_000)]);
  expect(notify).not.toHaveBeenCalled();
  visibility = "hidden";
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(notify).toHaveBeenCalledOnce();
});

it("keeps the notification alive when the bot is renamed", () => {
  render([bot("call-1", start + 45_000)]);
  const renamed = bot("call-1", start + 45_000);
  renamed.name = "Renamed bot";
  render([renamed]);
  expect(container.textContent).toContain("Renamed bot");
  expect(notify).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
});

it("closes the notification on expiry", () => {
  render([bot("call-1", start + 1000)]);
  act(() => vi.advanceTimersByTime(1000));
  expect(container.querySelector('[data-testid="incoming-call"]')).toBeNull();
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  ["Answer", "CONFLICT"],
  ["Answer", "SERVICE_UNAVAILABLE"],
  ["Decline", "CONFLICT"],
  ["Decline", "SERVICE_UNAVAILABLE"],
])("handles a %s %s without losing transient retries", async (action, code) => {
  vi.mocked(rpc.threads.answerCall).mockRejectedValueOnce({ code });
  vi.mocked(rpc.notifications.declineIncomingCall).mockRejectedValueOnce({ code });
  render([bot("call-1", start + 45_000)]);
  await act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === action)!
      .click();
  });
  expect(Boolean(container.querySelector('[data-testid="incoming-call"]'))).toBe(
    code !== "CONFLICT",
  );
  expect(close).toHaveBeenCalledTimes(code === "CONFLICT" ? 1 : 0);
});

it.each(["Answer", "Decline"])("keeps a failed %s retryable", async (action) => {
  vi.mocked(rpc.threads.answerCall).mockRejectedValue(new Error("Connection failed"));
  vi.mocked(rpc.notifications.declineIncomingCall).mockRejectedValue(
    new Error("Connection failed"),
  );
  render([bot("call-1", start + 45_000)]);
  const button = () =>
    [...container.querySelectorAll("button")].find((element) => element.textContent === action)!;
  await act(async () => button().click());
  expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Connection failed");
  expect(button().disabled).toBe(false);
});

it.each(["Answer", "Decline"])(
  "sends no %s while the page is leaving its session",
  async (action) => {
    // Another tab switched accounts and this page is reloading: its cookie is no longer the caller's.
    vi.mocked(isLeavingSession).mockReturnValue(true);
    render([bot("call-1", start + 45_000)]);
    const button = [...container.querySelectorAll("button")].find(
      (element) => element.textContent === action,
    )!;
    await act(async () => button.click());
    expect(rpc.threads.answerCall).not.toHaveBeenCalled();
    expect(rpc.notifications.declineIncomingCall).not.toHaveBeenCalled();
  },
);

it("keeps private call content out of notifications", () => {
  const caller = bot("call-1", start + 45_000);
  caller.incomingCall!.reason = "Private reason";
  caller.incomingCall!.opening = "Private opening";
  render([caller]);
  expect(notify).toHaveBeenCalledOnce();
  expect(JSON.stringify(notify.mock.calls)).not.toContain("Private");
});

it("hangs up an answer that lands after the call view is gone", async () => {
  const deliver = deferred<{ opening: string; reason: string }>();
  vi.mocked(rpc.threads.answerCall).mockReturnValue(deliver.promise);
  vi.mocked(rpc.threads.endCall).mockResolvedValue({ ok: true });
  const onAnswered = vi.fn();
  act(() =>
    root.render(
      <IncomingCall ready bots={[bot("call-1", start + 45_000)]} onAnswered={onAnswered} />,
    ),
  );
  act(() =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Answer")!
      .click(),
  );
  act(() => root.render(null));
  expect(voiceWorkInProgress()).toBe(true);
  await act(async () => deliver.resolve({ opening: "Ready?", reason: "Review" }));
  expect(voiceWorkInProgress()).toBe(false);
  expect(startCall).not.toHaveBeenCalled();
  expect(onAnswered).not.toHaveBeenCalled();
  expect(rpc.threads.endCall).toHaveBeenCalledWith(
    { botId: "bot-1", callId: "call-1" },
    { context: { spaceId: "space-1" } },
  );
});

it.each([false, true])(
  "keeps the chosen language mode when answering (newer call: %s)",
  async (newerCall) => {
    const answerResult = deferred<{ opening: string; reason: string }>();
    vi.mocked(rpc.threads.answerCall).mockReturnValueOnce(answerResult.promise);
    vi.mocked(rpc.threads.endCall).mockResolvedValue({ ok: true });
    callAutoLanguage.set(true);
    try {
      render([bot("call-1", start + 45_000)]);
      const answer = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Answer",
      )!;
      await act(async () => answer.click());
      expect(rpc.threads.answerCall).toHaveBeenCalledOnce();
      expect(startCall).not.toHaveBeenCalled();
      if (newerCall) vi.mocked(getSnapshot).mockReturnValue({ botId: "other-bot" } as CallState);
      await act(async () => answerResult.resolve({ opening: "Ready?", reason: "Review" }));
      if (newerCall) {
        expect(startCall).not.toHaveBeenCalled();
        expect(rpc.threads.endCall).toHaveBeenCalledWith(
          { botId: "bot-1", callId: "call-1" },
          { context: { spaceId: "space-1" } },
        );
        vi.mocked(getSnapshot).mockReturnValue(null);
        render([bot("call-1", start + 45_000)]);
        expect(container.querySelector('[data-testid="incoming-call"]')).toBeNull();
      } else {
        expect(startCall).toHaveBeenCalledWith(
          expect.objectContaining({ autoLanguage: true, transcribe: undefined }),
        );
      }
    } finally {
      callAutoLanguage.set(false);
    }
  },
);

it("starts the call in the language mode chosen while it was being answered", async () => {
  const answerResult = deferred<{ opening: string; reason: string }>();
  vi.mocked(rpc.threads.answerCall).mockReturnValueOnce(answerResult.promise);
  callAutoLanguage.set(true);
  try {
    render([bot("call-1", start + 45_000)]);
    const answer = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Answer",
    )!;
    await act(async () => answer.click());
    callAutoLanguage.set(false);
    await act(async () => answerResult.resolve({ opening: "Ready?", reason: "Review" }));
    expect(startCall).toHaveBeenCalledWith(expect.objectContaining({ autoLanguage: false }));
  } finally {
    callAutoLanguage.set(false);
  }
});

it("tells the server whether an answered live call went on", async () => {
  const answerKey = "3f0f3f0e-0d5c-4c52-9a53-0d7a4a3b9c11";
  vi.mocked(rpc.threads.answerCall).mockResolvedValue({
    opening: "Ready?",
    reason: "Review",
    answerKey,
  });
  act(() =>
    root.render(
      <IncomingCall
        ready
        realtime
        realtimeOnly
        bots={[bot("call-1", start + 45_000)]}
        onAnswered={vi.fn()}
      />,
    ),
  );
  const answer = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Answer",
  )!;
  await act(async () => answer.click());
  const started = vi.mocked(startCall).mock.calls[0]![0];
  expect(started).toMatchObject({ realtime: true, realtimeOnly: true });
  const told = [
    { botId: "bot-1", callId: "call-1", answerKey },
    { context: { spaceId: "space-1" } },
  ];
  started.answered!.settle!(false);
  expect(rpc.threads.releaseCallAnswer).toHaveBeenCalledWith(...told);
  expect(rpc.threads.confirmCallAnswer).not.toHaveBeenCalled();
  started.answered!.settle!(true);
  expect(rpc.threads.confirmCallAnswer).toHaveBeenCalledWith(...told);
});

it("sends nothing for an answer that lands while the page reloads for another session", async () => {
  const deliver = deferred<{ opening: string; reason: string }>();
  vi.mocked(rpc.threads.answerCall).mockReturnValue(deliver.promise);
  const onAnswered = vi.fn();
  act(() =>
    root.render(
      <IncomingCall ready bots={[bot("call-1", start + 45_000)]} onAnswered={onAnswered} />,
    ),
  );
  act(() =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Answer")!
      .click(),
  );
  act(() => root.render(null));
  // Another tab switched accounts: a hang-up now would carry the other user's cookie.
  vi.mocked(isLeavingSession).mockReturnValue(true);
  await act(async () => deliver.resolve({ opening: "Ready?", reason: "Review" }));
  expect(rpc.threads.endCall).not.toHaveBeenCalled();
  expect(startCall).not.toHaveBeenCalled();
  expect(onAnswered).not.toHaveBeenCalled();
});

it("hangs up an answer that lands while a lazy route hides the call view", async () => {
  const deliver = deferred<{ opening: string; reason: string }>();
  vi.mocked(rpc.threads.answerCall).mockReturnValue(deliver.promise);
  vi.mocked(rpc.threads.endCall).mockResolvedValue({ ok: true });
  const onAnswered = vi.fn();
  const pendingRoute = new Promise<never>(() => undefined);
  function Route({ loading }: { loading: boolean }) {
    if (loading) throw pendingRoute;
    return null;
  }
  const view = (loading: boolean) => (
    <Suspense fallback={null}>
      <IncomingCall ready bots={[bot("call-1", start + 45_000)]} onAnswered={onAnswered} />
      <Route loading={loading} />
    </Suspense>
  );
  act(() => root.render(view(false)));
  act(() =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Answer")!
      .click(),
  );
  // Navigating to a lazy page hides the shell without unmounting it.
  act(() => root.render(view(true)));
  await act(async () => deliver.resolve({ opening: "Ready?", reason: "Review" }));
  expect(startCall).not.toHaveBeenCalled();
  expect(onAnswered).not.toHaveBeenCalled();
  expect(rpc.threads.endCall).toHaveBeenCalledWith(
    { botId: "bot-1", callId: "call-1" },
    { context: { spaceId: "space-1" } },
  );
});

it("takes focus on a phone screen, shuts out the app behind it, and gives focus back", async () => {
  viewport(375);
  const composer = document.createElement("textarea");
  document.body.append(composer);
  composer.focus();
  render([bot("call-1", start + 45_000)]);
  await flushFocus();
  const view = document.querySelector('[role="alertdialog"]');
  expect(view?.contains(document.activeElement)).toBe(true);
  expect(composer.closest('[aria-hidden="true"]')).not.toBeNull();
  render([]);
  await flushFocus();
  expect(document.activeElement).toBe(composer);
  expect(composer.closest('[aria-hidden="true"]')).toBeNull();
  composer.remove();
});

it("leaves focus in the app beside the desktop card", async () => {
  const composer = document.createElement("textarea");
  document.body.append(composer);
  composer.focus();
  render([bot("call-1", start + 45_000)]);
  await flushFocus();
  expect(document.activeElement).toBe(composer);
  expect(composer.closest('[aria-hidden="true"]')).toBeNull();
  composer.remove();
});

it("answers, declines and starts the call in the Space the shell is pinned to", async () => {
  const answering = deferred<{ opening: string; reason: string }>();
  vi.mocked(rpc.threads.answerCall).mockReturnValueOnce(answering.promise);
  vi.mocked(rpc.notifications.declineIncomingCall).mockResolvedValueOnce({ ok: true } as never);
  // The global selection ("space-1") is another tab's; this shell shows space-x.
  const pinned = (bots: Bot[]) =>
    act(() =>
      root.render(
        <SpaceRpcProvider spaceId="space-x">
          <IncomingCall ready bots={bots} onAnswered={vi.fn()} />
        </SpaceRpcProvider>,
      ),
    );
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;

  pinned([bot("call-1", start + 45_000)]);
  await act(async () => button("Decline").click());
  expect(rpc.notifications.declineIncomingCall).toHaveBeenCalledWith(
    { callId: "call-1" },
    { context: { spaceId: "space-x" } },
  );

  pinned([bot("call-2", start + 45_000)]);
  await act(async () => button("Answer").click());
  // Another tab switches Spaces while answerCall is in flight.
  selection.spaceId = "space-other";
  await act(async () => answering.resolve({ opening: "Ready?", reason: "Review" }));
  expect(rpc.threads.answerCall).toHaveBeenCalledWith(
    { botId: "bot-1", callId: "call-2", answerKey: expect.any(String) },
    { context: { spaceId: "space-x" } },
  );
  expect(rpc.threads.endCall).not.toHaveBeenCalled();
  expect(startCall).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "space-x" }));
});

it("answers and declines outside the shell in the ringing bot's Space when another tab switches", async () => {
  const answering = deferred<{ opening: string; reason: string }>();
  vi.mocked(rpc.threads.answerCall).mockReturnValueOnce(answering.promise);
  vi.mocked(rpc.notifications.declineIncomingCall).mockResolvedValueOnce({ ok: true } as never);
  const ringing = (callId: string) => ({ ...bot(callId, start + 45_000), spaceId: "space-call" });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;

  const onAnswered = vi.fn();
  const show = (callId: string) =>
    act(() => root.render(<IncomingCall ready bots={[ringing(callId)]} onAnswered={onAnswered} />));
  show("call-1");
  selection.spaceId = "space-other";
  await act(async () => button("Decline").click());
  expect(rpc.notifications.declineIncomingCall).toHaveBeenCalledWith(
    { callId: "call-1" },
    { context: { spaceId: "space-call" } },
  );

  selection.spaceId = "space-1";
  show("call-2");
  await act(async () => button("Answer").click());
  selection.spaceId = "space-other";
  await act(async () => answering.resolve({ opening: "Ready?", reason: "Review" }));
  expect(rpc.threads.answerCall).toHaveBeenCalledWith(
    { botId: "bot-1", callId: "call-2", answerKey: expect.any(String) },
    { context: { spaceId: "space-call" } },
  );
  expect(rpc.threads.endCall).not.toHaveBeenCalled();
  expect(startCall).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "space-call" }));
  expect(onAnswered).toHaveBeenCalledWith("bot-1", "space-call");
});

it("keeps explicit default Space (null) isolated from another tab's selection", async () => {
  const answering = deferred<{ opening: string; reason: string }>();
  vi.mocked(rpc.threads.answerCall).mockReturnValueOnce(answering.promise);
  vi.mocked(rpc.notifications.declineIncomingCall).mockResolvedValueOnce({ ok: true } as never);
  selection.spaceId = "space-other";
  const onAnswered = vi.fn();
  const renderPinned = (bots: (Bot & { spaceId?: string })[]) =>
    act(() =>
      root.render(
        <SpaceRpcProvider spaceId={null}>
          <IncomingCall ready bots={bots} onAnswered={onAnswered} />
        </SpaceRpcProvider>,
      ),
    );
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;

  // Without a caller spaceId, explicit null stays null instead of reading selectedSpaceId().
  renderPinned([bot("call-null-1", start + 45_000)]);
  await act(async () => button("Decline").click());
  expect(rpc.notifications.declineIncomingCall).toHaveBeenCalledWith(
    { callId: "call-null-1" },
    { context: { spaceId: null } },
  );

  renderPinned([bot("call-null-2", start + 45_000)]);
  await act(async () => button("Answer").click());
  selection.spaceId = "space-third";
  await act(async () => answering.resolve({ opening: "Ready?", reason: "Review" }));
  expect(rpc.threads.answerCall).toHaveBeenCalledWith(
    { botId: "bot-1", callId: "call-null-2", answerKey: expect.any(String) },
    { context: { spaceId: null } },
  );
  expect(rpc.threads.endCall).not.toHaveBeenCalled();
  expect(startCall).toHaveBeenCalledWith(expect.objectContaining({ spaceId: null }));
  expect(onAnswered).toHaveBeenCalledWith("bot-1", null);

  // With a resolved caller spaceId, explicit null prefers it over shared selection.
  vi.mocked(rpc.threads.answerCall).mockResolvedValueOnce({ opening: "Ready?", reason: "Review" });
  renderPinned([{ ...bot("call-default", start + 45_000), spaceId: "space-default" }]);
  await act(async () => button("Answer").click());
  expect(rpc.threads.answerCall).toHaveBeenLastCalledWith(
    { botId: "bot-1", callId: "call-default", answerKey: expect.any(String) },
    { context: { spaceId: "space-default" } },
  );
  expect(startCall).toHaveBeenLastCalledWith(expect.objectContaining({ spaceId: "space-default" }));
  expect(onAnswered).toHaveBeenLastCalledWith("bot-1", "space-default");
});

it("hangs up an answer that lands after the bound Space changes in place", async () => {
  const answering = deferred<{ opening: string; reason: string }>();
  vi.mocked(rpc.threads.answerCall).mockReturnValueOnce(answering.promise);
  vi.mocked(rpc.threads.endCall).mockResolvedValue({ ok: true });
  const caller = bot("call-1", start + 45_000);
  const renderInSpace = (spaceId: string) =>
    act(() =>
      root.render(
        <SpaceRpcProvider spaceId={spaceId}>
          <IncomingCall ready bots={[caller]} onAnswered={vi.fn()} />
        </SpaceRpcProvider>,
      ),
    );
  renderInSpace("space-1");
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((item) => item.textContent === "Answer")!
      .click(),
  );
  renderInSpace("space-2");
  await act(async () => answering.resolve({ opening: "Ready?", reason: "Review" }));
  expect(startCall).not.toHaveBeenCalled();
  expect(rpc.threads.endCall).toHaveBeenCalledWith(
    { botId: "bot-1", callId: "call-1" },
    { context: { spaceId: "space-1" } },
  );
});
