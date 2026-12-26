// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CallEndedNotice } from "../../lib/calls/call-session";
import { endCall } from "../../lib/calls/call-session";
import type { CallState } from "../../lib/calls/call-state";
import { speechRate } from "../../lib/calls/speech-rate-preference";
import { CallCard, CallReturnBar } from "./CallCard";

vi.mock("@rakazo/ui-web", () => ({
  BotAvatar: () => null,
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  defaultBotAvatarValue: () => "",
  Button: ({ children, ...props }: { children: ReactNode }) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("react-router-dom", () => ({ useNavigate: () => vi.fn(), useParams: () => ({}) }));
let session: CallState | null = null;
let ended: CallEndedNotice | null = null;
vi.mock("../../lib/calls/call-session", () => ({
  answerCallApproval: vi.fn(),
  endCall: vi.fn(),
  setCallMinimized: vi.fn(),
  toggleMute: vi.fn(),
  toggleTranscript: vi.fn(),
  useCallEndedNotice: () => ended,
  useCallSession: () => session,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let composer: HTMLTextAreaElement;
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
function render(call: Partial<CallState> | null, notice: CallEndedNotice | null = null) {
  session = call
    ? ({
        botId: "bot-1",
        botName: "Test bot",
        phase: "listening",
        exchanges: [],
        ...call,
      } as CallState)
    : null;
  ended = notice;
  act(() => root.render(<CallCard onSettings={vi.fn()} />));
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  ended = null;
  container = document.createElement("div");
  composer = document.createElement("textarea");
  document.body.append(container, composer);
  composer.focus();
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  composer.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("changes the playback preference from the speaking call and reflects later changes", () => {
  viewport(375);
  render({ phase: "speaking" });
  const speed = () => document.querySelector<HTMLButtonElement>('[aria-label^="Playback speed:"]');
  try {
    expect(speed()?.textContent).toBe("1×");
    act(() => speed()!.click());
    expect(localStorage.getItem("rakazo.speech-rate")).toBe("1.25");
    act(() => {
      speechRate.set(2);
    });
    expect(speed()?.getAttribute("aria-label")).toBe("Playback speed: 2×");
  } finally {
    act(() => {
      speechRate.set(1);
    });
  }
});

it("takes focus on a phone screen, shuts out the app behind it, and gives focus back", async () => {
  viewport(375);
  render({});
  await flushFocus();
  const view = document.querySelector('[data-testid="call-view"]');
  expect(view?.getAttribute("role")).toBe("dialog");
  expect(view?.contains(document.activeElement)).toBe(true);
  expect(composer.closest('[aria-hidden="true"]')).not.toBeNull();
  render({ minimized: true });
  await flushFocus();
  expect(document.activeElement).toBe(composer);
  expect(composer.closest('[aria-hidden="true"]')).toBeNull();
});

it("still hangs up on Escape on a phone screen", async () => {
  viewport(375);
  render({});
  await flushFocus();
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  expect(endCall).toHaveBeenCalledOnce();
});

it("leaves focus in the app beside the desktop card", async () => {
  viewport(1024);
  render({});
  await flushFocus();
  expect(container.querySelector('[data-testid="call-view"]')).not.toBeNull();
  expect(document.activeElement).toBe(composer);
  expect(composer.closest('[aria-hidden="true"]')).toBeNull();
});

it("keeps the running clock readable without including ticks in the live status", async () => {
  viewport(1024);
  vi.setSystemTime(31_000);
  render({ phase: "thinking", connectedAt: 0 });
  const live = container.querySelector('[aria-live="polite"]');
  const clock = [...container.querySelectorAll("span")].find(
    (span) => span.childElementCount === 0 && span.textContent === "00:31",
  );
  expect(clock).toBeDefined();
  expect(clock?.closest('[aria-live], [aria-hidden="true"]')).toBeNull();
  expect(live?.textContent).toBe("Thinking");

  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(clock?.textContent).toBe("00:32");
  expect(live?.textContent).toBe("Thinking");

  render({ phase: "speaking", connectedAt: 0 });
  expect(container.querySelector('[aria-live="polite"]')).toBe(live);
  expect(live?.textContent).toBe("Speaking");
});

it("announces Calling without showing a clock before connection", () => {
  viewport(1024);
  render({ phase: "ringing", connectedAt: null });
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Calling…");
  expect(container.textContent).not.toMatch(/\d{2}:\d{2}/);
});

it("consumes call Escape before underlying document handlers", async () => {
  viewport(375);
  render({});
  await flushFocus();
  const underlyingClose = vi.fn();
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) underlyingClose();
  };
  document.addEventListener("keydown", onKey);
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  document.removeEventListener("keydown", onKey);
  expect(endCall).toHaveBeenCalledOnce();
  expect(underlyingClose).not.toHaveBeenCalled();
});

it("keeps Call ended on the panel after the live call is gone", () => {
  viewport(1024);
  render(null, {
    botId: "bot-1",
    botName: "Test bot",
    botColor: "",
    minimized: false,
  });
  expect(container.querySelector('[data-testid="call-view"]')).not.toBeNull();
  expect(container.textContent).toContain("Call ended");
  expect(container.querySelector('[aria-label="Hang up"]')).toBeNull();
});

it("keeps Call ended on the return bar when the ended call was minimized", () => {
  viewport(1024);
  ended = {
    botId: "bot-1",
    botName: "Test bot",
    botColor: "",
    minimized: true,
  };
  session = null;
  act(() => root.render(<CallReturnBar />));
  expect(container.querySelector('[data-testid="call-return-bar"]')?.textContent).toBe(
    "Call ended",
  );
});
