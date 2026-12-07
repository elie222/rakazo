// @vitest-environment jsdom

import { COMPUTER_ALLOWANCE_USED_ERROR } from "@rakazo/contracts";
import { SCREEN_RECONNECT_STABLE_MS } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCREEN_FRAME_LOAD_TIMEOUT_MS, screenFrames } from "../../../lib/computers/computer-screen";
import {
  recallOpenComputer,
  recallScreenView,
  rememberScreenView,
} from "../../../lib/computers/computer-session";
import { resetPointerKindForTests } from "../../../lib/computers/pointer-kind";
import {
  SCREEN_GESTURES_STORAGE_KEY,
  screenGesturesPreference,
} from "../../../lib/computers/screen-gestures";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) => String.raw(parts, ...values),
  }),
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: (props: ComponentProps<"button">) => <button type="button" {...props} />,
  Spinner: () => null,
}));
vi.mock("../../../components/computers/ComputerMaintenanceActions", () => ({
  ComputerMaintenanceActions: () => <button type="button">Restore last save</button>,
}));

import type { ComputerState } from "./use-computer";
import { useComputerControls, useComputerState } from "./use-computer";

let container: HTMLDivElement;
let root: Root;
let state: ComputerState;
let codes = 0;
type ScreenAnswer = { url: string; singleUseSignIn?: { screen: string } };
/** What the server answers for a screen whose sign-in works once: it says so beside the URL. */
const singleUseScreen = (signIn: string, view: "view" | "control" = "view"): ScreenAnswer => ({
  url: `embedded-screen://desktop?code=${signIn}&view_only=${view === "view"}`,
  singleUseSignIn: { screen: `desktop-1:${view}` },
});
const nextSingleUseScreen = () => singleUseScreen(`code-${++codes}`);
let screenAnswer: () => ScreenAnswer = nextSingleUseScreen;
const screenUrl = vi.fn(async () => screenAnswer());
/** The bot whose chat is open, and the screen each render drew for it. */
let activeId = "bot-1";
const activeBotId = { current: activeId };
let drawn: Array<{ botId: string; url: string | null }> = [];

/** The hook with the frame the panel draws: gone while an error replaces the screen. */
function Harness() {
  state = useComputerState({
    rpc: { computer: { screenUrl } } as never,
    panel: "settings",
    activeId,
    activeBotId,
  });
  drawn.push({ botId: activeId, url: state.screenUrl });
  if (!state.screenUrl || state.screenLoadError) return null;
  // Drawn as the panel and overlay draw it: a held predecessor first, then the live frame.
  return screenFrames(state.screenFrameKey, state.screenUrl, state.heldScreen).map((frame) => (
    <iframe
      key={frame.key}
      ref={frame.held ? undefined : state.setScreenFrame}
      data-src={frame.url}
      aria-hidden={frame.held || undefined}
      title="screen"
    />
  ));
}

const code = () => /[?&]code=([^&]+)/.exec(state.screenUrl ?? "")?.[1] ?? null;

async function read() {
  await act(async () => {
    await state.refreshComputerScreen("bot-1");
  });
}

async function report(rakazoScreen: string) {
  const frame = container.querySelector("iframe");
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", { data: { rakazoScreen }, source: frame?.contentWindow }),
    );
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  resetPointerKindForTests();
  codes = 0;
  activeId = "bot-1";
  activeBotId.current = activeId;
  drawn = [];
  screenAnswer = nextSingleUseScreen;
  screenUrl.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
  // The screen is read only while the full computer window is open.
  await act(async () => state.setComputerOpen(true));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows a single-use screen's failure and waits for Retry rather than spend another code", async () => {
  await read();
  expect(code()).toBe("code-1");
  await report("connecting");
  await report("failed");
  expect(state.screenLoadError).toBe("Could not connect to the computer screen");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  await read();
  expect(state.screenUrl).toBeNull();
  expect(container.querySelector("iframe")).toBeNull();
});

it("keeps a live single-use frame's code, and reconnects every drop with a fresh code", async () => {
  await read();
  await report("connected");
  await read();
  expect(code()).toBe("code-1");
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(code()).toBe("code-3");
  await report("connected");
  // The connection stays up; the next drop is a new restart, with the first delay again.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SCREEN_RECONNECT_STABLE_MS);
  });
  await report("disconnected");
  expect(state.screenLoadError).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(code()).toBe("code-4");
  expect(screenUrl).toHaveBeenCalledTimes(4);
});

it("shows a single-use screen's error only after its reloads stop connecting", async () => {
  await read();
  await report("connected");
  await report("disconnected");
  // The reload races the restart and never connects; each failure loads a fresh code, waiting
  // longer each time, until the retries run out and the error waits for Retry.
  for (const wait of [1_000, 2_000, 4_000]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(wait);
    });
    expect(state.screenLoadError).toBeNull();
    await report("failed");
  }
  expect(state.screenLoadError).toBe("Could not connect to the computer screen");
});

it("never caches a single-use screen URL", async () => {
  await read();
  expect(state.computerCacheRef.current.get("bot-1")?.screenUrl).toBeNull();
});

it("never draws the previous bot's screen for the bot switched to", async () => {
  // The panel shows the screen; the full window is closed, and its bot follows the chat.
  await act(async () => {
    state.setComputerOpen(false);
    state.setComputerBotId("bot-1");
  });
  screenAnswer = () => ({ url: "embedded-screen://first-bot" });
  await read();
  expect(state.screenUrl).toBe("embedded-screen://first-bot");
  // The chat changes first. The new bot's screen is set after that render, while the opened
  // computer's bot still names the previous one, as the app does.
  activeId = "bot-2";
  activeBotId.current = activeId;
  drawn = [];
  await act(async () => root.render(<Harness />));
  await act(async () => state.showCachedComputer("bot-2"));
  await act(async () => state.setComputerBotId("bot-2"));
  expect(drawn.length).toBeGreaterThan(0);
  expect(drawn.every((render) => render.botId === "bot-2" && render.url === null)).toBe(true);
  screenAnswer = () => ({ url: "embedded-screen://second-bot" });
  await act(async () => {
    await state.refreshComputerScreen("bot-2");
  });
  expect(state.screenUrl).toBe("embedded-screen://second-bot");
  // Going back shows the first bot's own cached screen again.
  activeId = "bot-1";
  activeBotId.current = activeId;
  drawn = [];
  await act(async () => root.render(<Harness />));
  await act(async () => state.showCachedComputer("bot-1"));
  expect(drawn.some((render) => render.url === "embedded-screen://second-bot")).toBe(false);
  // Its cached screen shows at once, before the opened computer's bot has caught up.
  expect(state.screenUrl).toBe("embedded-screen://first-bot");
  await act(async () => state.setComputerBotId("bot-1"));
  expect(state.screenUrl).toBe("embedded-screen://first-bot");
});

it("replaces a live single-use frame once the server names another screen", async () => {
  await read();
  await report("connected");
  screenAnswer = () => singleUseScreen("takeover", "control");
  await read();
  expect(code()).toBe("takeover");
});

it("treats a screen as single-use on the server's word, whatever its URL looks like", async () => {
  let tickets = 0;
  screenAnswer = () => ({
    url: `https://screens.example/session?ticket=${++tickets}`,
    singleUseSignIn: { screen: "desktop-1:view" },
  });
  const ticket = () => new URL(state.screenUrl ?? "").searchParams.get("ticket");
  await read();
  expect(state.computerCacheRef.current.get("bot-1")?.screenUrl).toBeNull();
  // Each frame loads exactly one sign-in.
  expect(state.screenFrameKey).toContain(state.screenUrl);
  await report("connected");
  await read();
  expect(ticket()).toBe("1");
  // A drop comes back through a fresh read, never by loading the spent sign-in again.
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(ticket()).toBe("3");
  // Once the reconnects run out, the error waits for Retry rather than spend another sign-in.
  await report("failed");
  for (const wait of [2_000, 4_000]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(wait);
    });
    await report("failed");
  }
  expect(state.screenLoadError).toBe("Could not connect to the computer screen");
  await read();
  expect(state.screenUrl).toBeNull();
});

it("reloads a dropped screen the server did not call single-use, whatever its URL looks like", async () => {
  screenAnswer = () => ({ url: nextSingleUseScreen().url });
  await read();
  expect(state.computerCacheRef.current.get("bot-1")?.screenUrl).toBe(state.screenUrl);
  expect(state.screenFrameKey).not.toContain(state.screenUrl);
  await report("connected");
  await read();
  expect(code()).toBe("code-2");
  const frameKey = state.screenFrameKey;
  await report("connected");
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  // The same URL loads again in a new frame; no fresh read is spent on it.
  expect(code()).toBe("code-2");
  expect(state.screenFrameKey).not.toBe(frameKey);
  expect(screenUrl).toHaveBeenCalledTimes(2);
});

it("reconnects a proxied screen whose reload raced a restart, without the error", async () => {
  screenAnswer = () => ({ url: "/novnc/session/view/1.restart/vnc.html" });
  await read();
  await report("connected");
  // The screen restarts under the viewer: the proxy closes the socket, the app reloads the
  // page, and the screen server refuses that reload's connection once.
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  await report("failed");
  expect(state.screenLoadError).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  await report("connected");
  expect(state.screenLoadError).toBeNull();
  expect(container.querySelector("iframe")).not.toBeNull();
});

it("shows a proxied screen's error only after its reloads stop connecting", async () => {
  screenAnswer = () => ({ url: "/novnc/session/view/1.stuck/vnc.html" });
  await read();
  await report("connected");
  await report("disconnected");
  for (const wait of [1_000, 2_000, 4_000]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(wait);
    });
    expect(state.screenLoadError).toBeNull();
    await report("failed");
  }
  expect(state.screenLoadError).toBe("Could not connect to the computer screen");
  expect(container.querySelector("iframe")).toBeNull();
});

/** The frame a viewer sees: the held predecessor is drawn aria-hidden beneath the live one. */
const liveFrame = () => container.querySelector<HTMLIFrameElement>("iframe:not([aria-hidden])");

/** A message from the live frame's page, or from `source` when given. */
async function post(
  data: unknown,
  source: MessageEventSource | null = liveFrame()?.contentWindow ?? null,
) {
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  });
}

it("keeps the Scroll settings a screen reports, and gives each new frame that asks them", async () => {
  screenGesturesPreference.set(null);
  screenAnswer = () => ({ url: "/novnc/session/view/1.gestures/vnc.html" });
  await read();
  const first = liveFrame()?.contentWindow;
  if (!first) throw new Error("no frame");
  const toFirst = vi.spyOn(first, "postMessage");
  // Nothing kept yet, so the frame keeps its own.
  await post({ rakazoScreenGesturesSupported: true });
  expect(toFirst).not.toHaveBeenCalled();
  await post({ rakazoScreenGestures: { mode: "three", gapPx: 120 } });
  expect(JSON.parse(localStorage.getItem(SCREEN_GESTURES_STORAGE_KEY) ?? "null")).toEqual({
    mode: "three",
    gapPx: 120,
  });
  // A bad report, or one from a page that is not the screen, changes nothing.
  await post({ rakazoScreenGestures: { mode: "four", gapPx: 80 } });
  await post({ rakazoScreenGestures: { mode: "gap", gapPx: 80 } }, window);
  expect(screenGesturesPreference.get()).toEqual({ mode: "three", gapPx: 120 });
  // A reconnect draws a new frame, which gets them back as it says it can take them.
  await report("connected");
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  const next = liveFrame()?.contentWindow;
  if (!next) throw new Error("no frame");
  const toNext = vi.spyOn(next, "postMessage");
  await post({ rakazoScreenGesturesSupported: true });
  expect(toNext).toHaveBeenCalledWith(
    { rakazoScreenGesturesRestore: { mode: "three", gapPx: 120 } },
    "*",
  );
  // Restores reach only the frame that asked.
  toNext.mockClear();
  await post({ rakazoScreenGesturesSupported: true }, window);
  expect(toNext).not.toHaveBeenCalled();
  screenGesturesPreference.set(null);
});

it("reads a fresh screen URL when a reconnect probe refuses the stale one", async () => {
  screenAnswer = () => ({ url: "/novnc/session/view/1.stale/vnc.html" });
  await read();
  await report("connected");
  // The screen rotated its sign-in: the stale page is refused, and the screen now names another.
  screenAnswer = () => ({ url: "/novnc/session/view/2.fresh/vnc.html" });
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(screenUrl).toHaveBeenCalledTimes(2);
  expect(liveFrame()?.dataset.src).toContain("2.fresh");
});

it("remounts a dropped screen whose probe loads, without a fresh read", async () => {
  screenAnswer = () => ({ url: "/novnc/session/view/1.restart/vnc.html" });
  await read();
  await report("connected");
  const before = liveFrame();
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(screenUrl).toHaveBeenCalledTimes(1);
  expect(liveFrame()).not.toBe(before);
  expect(liveFrame()?.dataset.src).toContain("1.restart");
});

it("remounts the stale screen when a refused reconnect reads the same URL", async () => {
  screenAnswer = () => ({ url: "/novnc/session/view/1.stale/vnc.html" });
  await read();
  await report("connected");
  const before = liveFrame();
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(screenUrl).toHaveBeenCalledTimes(2);
  expect(liveFrame()).not.toBe(before);
  expect(liveFrame()?.dataset.src).toContain("1.stale");
});

it("remounts the stale screen when a refused reconnect's fresh read never settles", async () => {
  screenAnswer = () => ({ url: "/novnc/session/view/1.stale/vnc.html" });
  await read();
  await report("connected");
  const before = liveFrame();
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 403 }));
  screenUrl.mockImplementationOnce(() => new Promise<ScreenAnswer>(() => undefined));
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000 + SCREEN_FRAME_LOAD_TIMEOUT_MS);
  });
  expect(liveFrame()).not.toBe(before);
  // A later drop reconnects again rather than waiting on the hung read: the same link loads
  // in a new frame once its probe answers.
  const remounted = liveFrame();
  await report("connected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SCREEN_RECONNECT_STABLE_MS);
  });
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(liveFrame()).not.toBe(remounted);
  expect(screenUrl).toHaveBeenCalledTimes(2);
});

it("keeps one reconnect while its screen read is still pending", async () => {
  await read();
  await report("connected");
  // The drop's screen read answers slowly; the dying page reports the same drop again, and
  // that second read would fail.
  let release: (() => void) | undefined;
  screenUrl.mockImplementationOnce(
    () =>
      new Promise<ScreenAnswer>((resolve) => {
        release = () => resolve(screenAnswer());
      }),
  );
  screenUrl.mockImplementationOnce(async () => {
    throw new Error("screen read failed");
  });
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  await report("failed");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(screenUrl).toHaveBeenCalledTimes(2);
  expect(state.screenLoadError).toBeNull();
  // The one pending read completes with a fresh code, and the screen keeps it.
  await act(async () => {
    release?.();
  });
  expect(state.screenLoadError).toBeNull();
  expect(code()).toBe("code-2");
});

it("reconnects again after a reconnection cancels a queued retry", async () => {
  await read();
  await report("connected");
  await report("disconnected");
  // The SDK rejoined by itself, so the queued retry is cancelled without a read.
  await report("connected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(screenUrl).toHaveBeenCalledTimes(1);
  // A later drop still reconnects rather than waiting in a stuck hold.
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(screenUrl).toHaveBeenCalledTimes(2);
  expect(code()).toBe("code-2");
  expect(state.screenLoadError).toBeNull();
});

it("reconnects again after its read ends on an already rejoined screen", async () => {
  await read();
  await report("connected");
  let release: (() => void) | undefined;
  screenUrl.mockImplementationOnce(
    () =>
      new Promise<ScreenAnswer>((resolve) => {
        release = () => resolve(screenAnswer());
      }),
  );
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  // The provider rejoined the same session while the read was out; the completed read
  // keeps the live URL, so nothing re-runs the effect.
  await report("connected");
  await act(async () => {
    release?.();
  });
  expect(code()).toBe("code-1");
  // A later drop still reconnects.
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(screenUrl).toHaveBeenCalledTimes(3);
  expect(code()).toBe("code-3");
  expect(state.screenLoadError).toBeNull();
});

it("shows the error when a reconnect read never settles", async () => {
  await read();
  await report("connected");
  const settle = deferred<ScreenAnswer>();
  screenUrl.mockImplementationOnce(() => settle.promise);
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(state.screenLoadError).toBeNull();
  // The read gets the same silence budget a framed screen has; past it the dropped screen
  // shows the error with Retry instead of waiting forever.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SCREEN_FRAME_LOAD_TIMEOUT_MS);
  });
  expect(state.screenLoadError).toBe("Could not connect to the computer screen");
  // An answer that arrives after the deadline does not commit: the screen keeps waiting
  // for Retry.
  await act(async () => {
    settle.resolve(screenAnswer());
  });
  expect(code()).toBeNull();
  expect(state.screenLoadError).toBe("Could not connect to the computer screen");
});

it("leaves a reconnected screen showing when its hung read runs out of time", async () => {
  await read();
  await report("connected");
  screenUrl.mockImplementationOnce(() => new Promise<ScreenAnswer>(() => undefined));
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  // The provider rejoined while the read hung; the screen keeps showing, and the deadline
  // releases the hold without an error.
  await report("connected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SCREEN_FRAME_LOAD_TIMEOUT_MS);
  });
  expect(state.screenLoadError).toBeNull();
  // A later drop reconnects again.
  screenUrl.mockImplementationOnce(async () => screenAnswer());
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(screenUrl).toHaveBeenCalledTimes(3);
  expect(code()).toBe("code-2");
  expect(state.screenLoadError).toBeNull();
});

it("keeps a newer read's answer when the hung reconnect read runs out of time", async () => {
  await read();
  await report("connected");
  screenUrl.mockImplementationOnce(() => new Promise<ScreenAnswer>(() => undefined));
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  await report("connected");
  // A newer read, such as a takeover's, starts just before the hung read's deadline and is
  // itself slow.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(14_000);
  });
  const takeover = singleUseScreen("takeover", "control");
  let answerB: ((value: ScreenAnswer) => void) | undefined;
  screenUrl.mockImplementationOnce(
    () =>
      new Promise<ScreenAnswer>((resolve) => {
        answerB = (value) => resolve(value);
      }),
  );
  await act(async () => {
    void state.refreshComputerScreen("bot-1");
  });
  // The hung read's deadline fires while the newer read is still out.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  await act(async () => {
    answerB?.(takeover);
  });
  expect(state.screenUrl).toBe(takeover.url);
  expect(state.screenLoadError).toBeNull();
});

const proxied = (policy: "view" | "control", token: string) =>
  `/novnc/session/${policy}/9999999999999.${token}/embed.html`;

async function reportFrom(frame: HTMLIFrameElement, rakazoScreen: string) {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", { data: { rakazoScreen }, source: frame.contentWindow }),
    );
  });
}

it("keeps the replaced screen over its successor until that one connects", async () => {
  screenAnswer = () => ({ url: proxied("view", "v1") });
  await read();
  const viewFrame = container.querySelector("iframe")!;
  screenAnswer = () => ({ url: proxied("control", "c1") });
  await read();
  let frames = [...container.querySelectorAll("iframe")];
  expect(frames).toHaveLength(2);
  // The same element stays, so its page does not reload.
  expect(frames[0]).toBe(viewFrame);
  expect(frames[0]!.getAttribute("aria-hidden")).toBe("true");
  expect(frames[1]!.dataset.src).toContain("/control/");
  await reportFrom(frames[1]!, "connecting");
  expect(container.querySelectorAll("iframe")).toHaveLength(2);
  await reportFrom(frames[1]!, "connected");
  frames = [...container.querySelectorAll("iframe")];
  expect(frames).toHaveLength(1);
  expect(frames[0]!.dataset.src).toContain("/control/");
});

it("lets this tab's own take or release skip one matching live event", () => {
  state.expectOwnControlEvent("bot-1", "computer.takeover.granted");
  expect(state.isOwnControlEvent("bot-2", "computer.takeover.granted")).toBe(false);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.released")).toBe(false);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted")).toBe(true);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted")).toBe(false);
  state.expectOwnControlEvent("bot-1", "computer.takeover.released");
  vi.advanceTimersByTime(10_001);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.released")).toBe(false);
  // A takeover that returned an existing lease sent no event; a later lease's event still reads.
  state.expectOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1");
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-2")).toBe(false);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1")).toBe(true);
  // A release that sent no event is forgotten once someone else's grant arrives.
  state.expectOwnControlEvent("bot-1", "computer.takeover.released");
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-3")).toBe(false);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.released", "lease-3")).toBe(false);
});

it("keeps a quick release expectation when the take response arrives", async () => {
  await act(async () => {
    state.expectOwnControlEvent("bot-1", "computer.takeover.granted");
    state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1");
    expect(state.ownControlLease("bot-1")).toBe("lease-1");
    state.expectOwnControlEvent("bot-1", "computer.takeover.released", "lease-1");
    state.expectOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1");
    expect(state.isOwnControlEvent("bot-1", "computer.takeover.released", "lease-1")).toBe(true);
  });
});

it("reuses the early grant screen read after the takeover response", async () => {
  screenUrl.mockClear();
  await act(async () => {
    state.expectOwnControlEvent("bot-1", "computer.takeover.granted");
    state.expectOwnControlEvent("bot-2", "computer.takeover.released", "lease-2");
    expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1")).toBe(true);
    state.expectOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1");
    await state.refreshOwnControlScreen("bot-1");
  });
  expect(screenUrl).toHaveBeenCalledTimes(1);
  await act(async () => {
    state.expectOwnControlEvent("bot-1", "computer.takeover.granted");
    await state.refreshOwnControlScreen("bot-1");
  });
  expect(screenUrl).toHaveBeenCalledTimes(2);
});

it("still reads the screen when the refresh after this tab's release fails", async () => {
  const release = vi.fn(async () => ({ ok: true as const }));
  let controls!: ReturnType<typeof useComputerControls>;
  function Controls() {
    controls = useComputerControls({
      rpc: { computer: { release, screenUrl } } as never,
      state,
      panel: "settings",
      active: undefined,
      bots: [],
      botsRef: { current: [] },
      activeBotId: { current: "bot-1" },
      activeGroupId: { current: undefined },
      runStatus: undefined,
      sandboxProvider: undefined,
      refreshThread: vi.fn(async () => {
        throw new Error("offline");
      }),
      refreshGroupThread: vi.fn(),
      onUpgrade: vi.fn(),
      onSendError: vi.fn(),
    });
    return null;
  }
  await act(async () =>
    root.render(
      <>
        <Harness />
        <Controls />
      </>,
    ),
  );
  // Mounting the controls closes the window, as switching bots does; open it again.
  await act(async () => state.setComputerOpen(true));
  screenUrl.mockClear();
  await act(async () => {
    await controls.releaseComputer();
  });
  expect(release).toHaveBeenCalledWith({ botId: "bot-1", reason: undefined });
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.released")).toBe(false);
  expect(screenUrl).toHaveBeenCalledTimes(1);
});

it("reads the new screen beside the thread refresh after this tab releases control", async () => {
  const release = vi.fn(async () => ({ ok: true as const }));
  let finishThread!: () => void;
  const refreshThread = vi.fn(
    () =>
      new Promise<never>((resolve) => {
        finishThread = () => resolve({} as never);
      }),
  );
  let controls!: ReturnType<typeof useComputerControls>;
  function Controls() {
    controls = useComputerControls({
      rpc: { computer: { release, screenUrl } } as never,
      state,
      panel: "settings",
      active: undefined,
      bots: [],
      botsRef: { current: [] },
      activeBotId: { current: "bot-1" },
      activeGroupId: { current: undefined },
      runStatus: undefined,
      sandboxProvider: undefined,
      refreshThread,
      refreshGroupThread: vi.fn(),
      onUpgrade: vi.fn(),
      onSendError: vi.fn(),
    });
    return null;
  }
  await act(async () =>
    root.render(
      <>
        <Harness />
        <Controls />
      </>,
    ),
  );
  // Mounting the controls closes the window, as switching bots does; open it again.
  await act(async () => state.setComputerOpen(true));
  screenUrl.mockClear();
  let released!: Promise<void>;
  await act(async () => {
    released = controls.releaseComputer();
  });
  // The thread refresh is still out, and it was told to leave the screen alone.
  expect(refreshThread).toHaveBeenCalledWith("bot-1", undefined, { readScreen: false });
  expect(screenUrl).toHaveBeenCalledTimes(1);
  await act(async () => {
    finishThread();
    await released;
  });
  expect(screenUrl).toHaveBeenCalledTimes(1);
});

it("does not recover the active chat screen over another computer pane", async () => {
  act(() => {
    state.computerBotIdRef.current = "bot-other";
  });
  screenUrl.mockClear();
  await act(async () => {
    await state.forgetOwnControlEvent("bot-1");
  });
  expect(screenUrl).not.toHaveBeenCalled();
});

it("reads no screen for a failed control call of a bot that is no longer shown", async () => {
  state.expectOwnControlEvent("bot-2", "computer.takeover.granted");
  screenUrl.mockClear();
  await act(async () => state.forgetOwnControlEvent("bot-2"));
  expect(state.isOwnControlEvent("bot-2", "computer.takeover.granted")).toBe(false);
  expect(screenUrl).not.toHaveBeenCalled();
});

it("reads a running computer's screen for the bot panel without keeping it awake or waking it", async () => {
  const rpc = {
    computer: {
      screenUrl: vi.fn(async () => ({ url: "https://screen.example.test/" })),
      heartbeat: vi.fn(async () => ({ ok: true })),
      boot: vi.fn(),
    },
  };
  const bot = { id: "bot-1" } as never;
  function Controls({ panel }: { panel: "settings" | null }) {
    state = useComputerState({
      rpc: rpc as never,
      panel,
      activeId: "bot-1",
      activeBotId: { current: "bot-1" },
    });
    useComputerControls({
      rpc: rpc as never,
      state,
      panel,
      active: bot,
      bots: [bot],
      botsRef: { current: [bot] },
      activeBotId: { current: "bot-1" },
      activeGroupId: { current: undefined },
      runStatus: undefined,
      sandboxProvider: undefined,
      refreshThread: vi.fn(),
      refreshGroupThread: vi.fn(),
      onUpgrade: vi.fn(),
      onSendError: vi.fn(),
    });
    return null;
  }
  await act(async () => root.render(<Controls panel={null} />));
  await act(async () => state.commitComputer({ botId: "bot-1", state: "stopped" } as never));
  await act(async () => root.render(<Controls panel="settings" />));
  expect(rpc.computer.screenUrl).not.toHaveBeenCalled();
  await act(async () => state.commitComputer({ botId: "bot-1", state: "running" } as never));
  expect(rpc.computer.screenUrl).toHaveBeenCalledWith({ botId: "bot-1", preview: true });
  expect(state.screenUrl).toBe("https://screen.example.test/");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });
  expect(rpc.computer.heartbeat).not.toHaveBeenCalled();
  expect(rpc.computer.boot).not.toHaveBeenCalled();
});

/** Renders the computer controls for bot-1 with a running computer this page can take. */
async function renderTakingControl(
  takeover: () => Promise<{ leaseId: string; expiresAt: string }> = async () => ({
    leaseId: "lease-1",
    expiresAt: "",
  }),
) {
  const held = {
    botId: "bot-1",
    state: "running",
    controlHolder: "user",
    controlBotId: "bot-1",
    controlLeaseId: "lease-1",
  } as never;
  const release = vi.fn(async () => ({ ok: true }));
  const heartbeat = vi.fn(async () => ({ ok: true }));
  const rpc = {
    computer: {
      release,
      heartbeat,
      boot: vi.fn(async () => held),
      takeover: vi.fn(takeover),
      screenUrl: vi.fn(async () => ({ url: null })),
    },
  } as never;
  const bot = { id: "bot-1" } as never;
  let controls!: ReturnType<typeof useComputerControls>;
  function Controls() {
    state = useComputerState({
      rpc,
      panel: null,
      activeId: "bot-1",
      activeBotId: { current: "bot-1" },
    });
    controls = useComputerControls({
      rpc,
      state,
      panel: null,
      active: bot,
      bots: [bot],
      botsRef: { current: [bot] },
      activeBotId: { current: "bot-1" },
      activeGroupId: { current: undefined },
      runStatus: undefined,
      sandboxProvider: undefined,
      refreshThread: vi.fn(async () => {
        state.commitComputer(held);
        return {} as never;
      }),
      refreshGroupThread: vi.fn(),
      onUpgrade: vi.fn(),
      onSendError: vi.fn(),
    });
    return null;
  }
  await act(async () => root.render(<Controls />));
  return {
    release,
    heartbeat,
    held,
    takeControl: () => controls.openComputer("bot-1", true),
    openView: () => controls.openComputer("bot-1", false),
    handBack: (reason?: "done" | "skipped") => controls.releaseComputer(reason),
  };
}

it("takes control when a view-only boot is already in progress", async () => {
  const takeover = vi.fn(async () => ({ leaseId: "lease-1", expiresAt: "" }));
  const { openView, takeControl } = await renderTakingControl(takeover);
  await act(async () => {
    const opening = openView();
    const taking = takeControl();
    await Promise.all([opening, taking]);
  });
  expect(takeover).toHaveBeenCalledTimes(1);
});

it("ignores a second take while the first control request is pending", async () => {
  const finish = deferred<{ leaseId: string; expiresAt: string }>();
  const takeover = vi.fn(() => finish.promise);
  const { takeControl } = await renderTakingControl(takeover);
  let first!: Promise<boolean>;
  await act(async () => {
    first = takeControl();
  });
  await act(async () => {
    await takeControl();
  });
  expect(takeover).toHaveBeenCalledTimes(1);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1")).toBe(true);
  await act(async () => {
    finish.resolve({ leaseId: "lease-1", expiresAt: "" });
    await first;
  });
});

it("closes the screen after Exit, Skip or Done, so the person is back with the agent", async () => {
  for (const reason of [undefined, "skipped", "done"] as const) {
    const { takeControl, handBack, release } = await renderTakingControl();
    await act(async () => {
      await takeControl();
    });
    expect(state.computerOpen).toBe(true);
    await act(async () => {
      await handBack(reason);
    });
    expect(release).toHaveBeenCalledWith({ botId: "bot-1", reason });
    expect(state.computerOpen, String(reason)).toBe(false);
  }
});

it("keeps the screen open with the error when Exit fails, so it can be retried", async () => {
  const { takeControl, handBack, release } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  release.mockRejectedValueOnce(new Error("release unavailable"));
  await act(async () => {
    await handBack();
  });
  expect(state.computerOpen).toBe(true);
  expect(state.computerError).toBe("Could not continue");
  // The retry works: the person is back with the agent, and its panel shows no old error.
  await act(async () => {
    await handBack();
  });
  expect(state.computerOpen).toBe(false);
  expect(state.computerError).toBeNull();
});

it("leaves another computer open when a slow Exit for the first one ends", async () => {
  const { takeControl, handBack, release } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  const finish = deferred<{ ok: boolean }>();
  release.mockImplementationOnce(() => finish.promise);
  let pending!: Promise<void>;
  await act(async () => {
    pending = handBack();
  });
  await act(async () => state.setComputerBotId("bot-2"));
  await act(async () => {
    finish.resolve({ ok: true });
    await pending;
  });
  expect(release).toHaveBeenCalledWith({ botId: "bot-1", reason: undefined });
  expect(state.computerOpen).toBe(true);
});

it("matches a delayed release only to the lease handed back", async () => {
  const { takeControl, handBack } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  await act(async () => {
    await handBack();
  });
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.released", "other-lease")).toBe(false);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.released", "lease-1")).toBe(true);
});

it("hands its lease back when the computer closes, and keeps it while open", async () => {
  const { release, heartbeat, takeControl } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  expect(heartbeat).toHaveBeenCalledWith({ botId: "bot-1" });
  expect(release).not.toHaveBeenCalled();
  await act(async () => state.setComputerOpen(false));
  expect(release).toHaveBeenCalledWith(
    { botId: "bot-1", leaseId: "lease-1" },
    { context: { keepalive: true } },
  );
});

it("keeps a computer's zoom after it closes, so it opens again as it was left", async () => {
  const { takeControl } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  const view = { scale: 2, centerX: 0.25, centerY: 0.75, free: true };
  rememberScreenView("bot-1", view);
  await act(async () => state.setComputerOpen(false));
  expect(recallOpenComputer()).toBeNull();
  expect(recallScreenView("bot-1")).toEqual(view);
});

it("hands its lease back when the app leaves an open computer", async () => {
  const { release, takeControl } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  await act(async () => root.render(null));
  expect(release).toHaveBeenCalledWith(
    { botId: "bot-1", leaseId: "lease-1" },
    { context: { keepalive: true } },
  );
});

describe("leaving the page", () => {
  const visibility = (value: DocumentVisibilityState) =>
    act(async () => {
      Object.defineProperty(document, "visibilityState", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
  const stayAway = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const leave = () => act(async () => window.dispatchEvent(new Event("pagehide")));
  const keepalive = { context: { keepalive: true } };
  const onPhone = () =>
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));

  async function holdControl() {
    const taking = await renderTakingControl();
    await act(async () => {
      await taking.takeControl();
    });
    expect(recallOpenComputer()).toBe("bot-1");
    return taking;
  }

  it("hands back on a desktop when a background tab is closed", async () => {
    const { release } = await holdControl();
    await visibility("hidden");
    await stayAway(30_000);
    await leave();
    expect(release).toHaveBeenCalledWith({ botId: "bot-1", leaseId: "lease-1" }, keepalive);
    expect(recallOpenComputer()).toBeNull();
  });

  it("hands back on a phone when the page closes as it hides", async () => {
    onPhone();
    const { release } = await holdControl();
    await visibility("hidden");
    await leave();
    expect(release).toHaveBeenCalledWith({ botId: "bot-1", leaseId: "lease-1" }, keepalive);
    expect(recallOpenComputer()).toBeNull();
  });

  it("hands back on a touchscreen laptop once a mouse moved, as on a desktop", async () => {
    onPhone();
    const { release } = await holdControl();
    await act(async () =>
      window.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" })),
    );
    await visibility("hidden");
    await stayAway(30_000);
    await leave();
    expect(release).toHaveBeenCalledWith({ botId: "bot-1", leaseId: "lease-1" }, keepalive);
    expect(recallOpenComputer()).toBeNull();
  });

  it("keeps control when a phone with a mouse plugged in throws away a background page", async () => {
    onPhone();
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131.0 Mobile Safari/537.36",
      configurable: true,
    });
    try {
      const { release } = await holdControl();
      await act(async () =>
        window.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" })),
      );
      await visibility("hidden");
      await stayAway(30_000);
      await leave();
      expect(release).not.toHaveBeenCalled();
      expect(recallOpenComputer()).toBe("bot-1");
    } finally {
      Reflect.deleteProperty(navigator, "userAgent");
    }
  });

  it("keeps control and the open computer when a phone throws away a background page", async () => {
    onPhone();
    const { release } = await holdControl();
    await visibility("hidden");
    await stayAway(30_000);
    await leave();
    expect(release).not.toHaveBeenCalled();
    expect(recallOpenComputer()).toBe("bot-1");
  });
});

it("keeps control when the server refuses I'm done, and hands it back on close", async () => {
  const { release, takeControl, handBack } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  release.mockRejectedValueOnce(new Error("The bot is waiting for someone else"));
  await act(async () => {
    await handBack("done");
  });
  // Nothing changed locally: the screen is still this person's, under the server's lease.
  expect(state.computer).toMatchObject({ controlHolder: "user", controlLeaseId: "lease-1" });
  await act(async () => state.setComputerOpen(false));
  expect(release).toHaveBeenLastCalledWith(
    { botId: "bot-1", leaseId: "lease-1" },
    { context: { keepalive: true } },
  );
});

it("hands back a teaching lease the server granted when the screen closes", async () => {
  const { release, held } = await renderTakingControl();
  // Teaching took control on the server; this page learns the lease from the computer's status.
  await act(async () => {
    state.commitComputer(held);
    state.setComputerOpen(true);
  });
  await act(async () => state.setComputerOpen(false));
  expect(release).toHaveBeenCalledWith(
    { botId: "bot-1", leaseId: "lease-1" },
    { context: { keepalive: true } },
  );
});

it("checks in only while the page is visible, so a forgotten tab lets control lapse", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    const { heartbeat, held } = await renderTakingControl();
    await act(async () => {
      state.commitComputer(held);
      state.setComputerOpen(true);
    });
    expect(heartbeat).not.toHaveBeenCalled();

    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(heartbeat).toHaveBeenCalledWith({ botId: "bot-1" });
  } finally {
    visibility.mockRestore();
  }
});

it("hands back whatever control the person holds when Hand back is pressed", async () => {
  const { release, takeControl, handBack } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  await act(async () => {
    await handBack();
  });
  // Not scoped to this page's lease: the control may have come from another tab or teaching.
  expect(release).toHaveBeenCalledWith({ botId: "bot-1", reason: undefined });
});

it("skips only the live event of the lease this tab's takeover got", async () => {
  const { takeControl } = await renderTakingControl();
  await act(async () => {
    await takeControl();
  });
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-2")).toBe(false);
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1")).toBe(true);
});

it("reads the screen for the live event of a takeover that failed", async () => {
  const { takeControl } = await renderTakingControl(async () => {
    throw new Error("offline");
  });
  await act(async () => {
    await takeControl();
  });
  expect(state.isOwnControlEvent("bot-1", "computer.takeover.granted", "lease-1")).toBe(false);
  expect(state.computerErrorFromScreen).toBe(false);
  expect(state.computerError).toBeTruthy();
});

it("offers Upgrade instead of a retry once the computer hours are spent", async () => {
  const onUpgrade = vi.fn();
  function Controls() {
    state = useComputerState({
      rpc: {} as never,
      panel: null,
      activeId: undefined,
      activeBotId: { current: undefined },
    });
    const controls = useComputerControls({
      rpc: {} as never,
      state,
      panel: null,
      active: undefined,
      bots: [],
      botsRef: { current: [] },
      activeBotId: { current: undefined },
      activeGroupId: { current: undefined },
      runStatus: undefined,
      sandboxProvider: undefined,
      refreshThread: vi.fn(),
      refreshGroupThread: vi.fn(),
      onUpgrade,
      onSendError: vi.fn(),
    });
    return <>{controls.computerScreenError}</>;
  }
  await act(async () => root.render(<Controls />));
  await act(async () => state.setComputerError(COMPUTER_ALLOWANCE_USED_ERROR));
  const buttons = [...container.querySelectorAll("button")].map((button) => button.textContent);
  expect(buttons).toEqual(["Upgrade"]);
  await act(async () => container.querySelector("button")!.click());
  expect(onUpgrade).toHaveBeenCalledOnce();
  await act(async () => state.commitComputer({ state: "running", kind: "browser" } as never));
  expect(container.textContent).not.toContain("Upgrade");
});

it("names the bot using the computer when a boot is refused as busy", async () => {
  const bot = { id: "bot-1", name: "Atlas" } as never;
  const rpc = {
    computer: {
      boot: vi.fn(async () => {
        throw Object.assign(new Error("Computer is busy"), { code: "COMPUTER_BUSY" });
      }),
    },
  } as never;
  let controls!: ReturnType<typeof useComputerControls>;
  function Controls() {
    state = useComputerState({
      rpc,
      panel: null,
      activeId: "bot-1",
      activeBotId: { current: "bot-1" },
    });
    controls = useComputerControls({
      rpc,
      state,
      panel: null,
      active: bot,
      bots: [bot],
      botsRef: { current: [bot] },
      activeBotId: { current: "bot-1" },
      activeGroupId: { current: undefined },
      runStatus: undefined,
      sandboxProvider: undefined,
      refreshThread: vi.fn(async () => {
        state.commitComputer({ botId: "bot-1", state: "stopped", busyBotName: "Atlas" } as never);
        return {} as never;
      }),
      refreshGroupThread: vi.fn(),
      onUpgrade: vi.fn(),
      onSendError: vi.fn(),
    });
    return <>{controls.computerScreenError}</>;
  }
  await act(async () => root.render(<Controls />));
  await act(async () => {
    await controls.openComputer("bot-1", true);
  });
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Atlas is using it");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("offers Recover for a computer that failed to boot", async () => {
  const bot = { id: "bot-fixture", name: "Fixture" } as never;
  function Controls() {
    state = useComputerState({
      rpc: {} as never,
      panel: null,
      activeId: "bot-fixture",
      activeBotId: { current: "bot-fixture" },
    });
    const controls = useComputerControls({
      rpc: {} as never,
      state,
      panel: null,
      active: bot,
      bots: [bot],
      botsRef: { current: [bot] },
      activeBotId: { current: "bot-fixture" },
      activeGroupId: { current: undefined },
      runStatus: undefined,
      sandboxProvider: undefined,
      refreshThread: vi.fn(),
      refreshGroupThread: vi.fn(),
      onUpgrade: vi.fn(),
      onSendError: vi.fn(),
    });
    return <>{controls.computerScreenError}</>;
  }
  await act(async () => root.render(<Controls />));
  await act(async () => state.commitComputer({ state: "error", kind: "browser" } as never));
  const buttons = [...container.querySelectorAll("button")].map((button) => button.textContent);
  expect(buttons).toEqual(["Restart computer", "Restore last save"]);
});
