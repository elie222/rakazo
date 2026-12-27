// @vitest-environment jsdom

import type { ComputerStatus } from "@rakazo/contracts";
import { COMPUTER_ALLOWANCE_USED_ERROR } from "@rakazo/contracts";
import { SCREEN_RECONNECT_STABLE_MS } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import type { ComponentProps } from "react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCREEN_FRAME_LOAD_TIMEOUT_MS, screenFrames } from "../../../lib/computers/computer-screen";
import { createQueryRoot as createRoot } from "../../../lib/query/query-root.test-support";

vi.mock("@rakazo/ui-web", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/ui-web")>()),
  Button: (props: ComponentProps<"button">) => <button type="button" {...props} />,
  Spinner: () => null,
}));

import { ComposerReplyPreview } from "../chat/chat-context";

import type { ComputerState } from "./use-computer";
import { useComputerControls, useComputerState } from "./use-computer";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let state: ComputerState;
let codes = 0;
type ScreenAnswer = {
  url: string;
  singleUseSignIn?: { screen: string };
  screenTimeoutSeconds?: number;
};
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
const activeBotId: { current: string | undefined } = { current: activeId };
let drawn: Array<{ botId: string; url: string | null }> = [];

function drawScreenFrames() {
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

/** The hook with the frame the panel draws: gone while an error replaces the screen. */
function Harness() {
  state = useComputerState({
    rpc: { computer: { screenUrl } } as never,
    panel: "settings",
    activeId,
    activeBotId,
  });
  drawn.push({ botId: activeId, url: state.screenUrl });
  return drawScreenFrames();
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
  expect(state.screenLoadError).toBe("Screen not connected");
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
  expect(state.screenLoadError).toBe("Screen not connected");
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
  expect(state.screenLoadError).toBe("Screen not connected");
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
  expect(state.screenLoadError).toBe("Screen not connected");
  expect(container.querySelector("iframe")).toBeNull();
});

/** The frame a viewer sees: the held predecessor is drawn aria-hidden beneath the live one. */
const liveFrame = () => container.querySelector<HTMLIFrameElement>("iframe:not([aria-hidden])");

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
  expect(state.screenLoadError).toBe("Screen not connected");
  // An answer that arrives after the deadline does not commit: the screen keeps waiting
  // for Retry.
  await act(async () => {
    settle.resolve(screenAnswer());
  });
  expect(code()).toBeNull();
  expect(state.screenLoadError).toBe("Screen not connected");
});

it("gives a configured local screen its 60s connect deadline instead of the default 15s", async () => {
  screenAnswer = () => ({ ...nextSingleUseScreen(), screenTimeoutSeconds: 60 });
  await read();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SCREEN_FRAME_LOAD_TIMEOUT_MS);
  });
  expect(state.screenLoadError).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(44_000);
  });
  expect(state.screenLoadError).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(state.screenLoadError).toBe("Screen not connected");
});

it("gives a reconnect read a configured local screen's 60s deadline", async () => {
  screenAnswer = () => ({ ...nextSingleUseScreen(), screenTimeoutSeconds: 60 });
  await read();
  await report("connected");
  screenUrl.mockImplementationOnce(() => new Promise<ScreenAnswer>(() => undefined));
  await report("disconnected");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SCREEN_FRAME_LOAD_TIMEOUT_MS);
  });
  expect(state.screenLoadError).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(44_000);
  });
  expect(state.screenLoadError).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(state.screenLoadError).toBe("Screen not connected");
});

const proxied = (policy: "view" | "control", token: string) =>
  `/novnc/session/${policy}/9999999999999.${token}/embed.html`;

it("keeps a configured screen timeout with its bot across switches and the cache", async () => {
  screenAnswer = () => ({ url: proxied("view", "a1"), screenTimeoutSeconds: 60 });
  await read();
  expect(state.computerCacheRef.current.get("bot-1")?.screenTimeoutSeconds).toBe(60);

  activeId = "bot-2";
  activeBotId.current = activeId;
  await act(async () => root.render(<Harness />));
  await act(async () => state.showCachedComputer("bot-2"));
  screenAnswer = () => ({ url: proxied("view", "b1") });
  await act(async () => {
    await state.refreshComputerScreen("bot-2");
  });
  expect(state.screenUrl).toBe(proxied("view", "b1"));
  expect(state.computerCacheRef.current.get("bot-2")?.screenTimeoutSeconds).toBeUndefined();
  // Bot-2 has no configured timeout, so the default deadline still applies to it.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SCREEN_FRAME_LOAD_TIMEOUT_MS);
  });
  expect(state.screenLoadError).toBe("Screen not connected");

  activeId = "bot-1";
  activeBotId.current = activeId;
  await act(async () => root.render(<Harness />));
  await act(async () => {
    state.showCachedComputer("bot-1");
    state.setScreenLoadError(null);
  });
  expect(state.screenUrl).toBe(proxied("view", "a1"));
  // Back on bot-1, its cached 60s timeout applies again.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SCREEN_FRAME_LOAD_TIMEOUT_MS);
  });
  expect(state.screenLoadError).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(45_000);
  });
  expect(state.screenLoadError).toBe("Screen not connected");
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

it("closes the computer view on Escape, but not on the Escape that ends an IME composition", async () => {
  const dismissReply = vi.fn();
  function Controls() {
    state = useComputerState({
      rpc: {} as never,
      panel: null,
      activeId: undefined,
      activeBotId: { current: undefined },
    });
    useComputerControls({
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
      onUpgrade: vi.fn(),
      onSendError: vi.fn(),
    });
    // Stands in for the view's "Teach a task" goal box, whose popover lets a composing Escape bubble.
    return (
      <>
        <textarea aria-label="Goal" />
        <main data-beside-computer="true">
          <input />
        </main>
        <ComposerReplyPreview author="Helper" text="Quote" onDismiss={dismissReply} />
      </>
    );
  }
  await act(async () => root.render(<Controls />));
  await act(async () => state.setComputerOpen(true));
  const goal = container.querySelector("textarea")!;
  const press = (init: KeyboardEventInit = {}) =>
    act(async () => {
      goal.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, ...init }));
    });
  const consume = (event: Event) => event.preventDefault();
  goal.addEventListener("keydown", consume);
  await press({ cancelable: true });
  goal.removeEventListener("keydown", consume);
  expect(state.computerOpen).toBe(true);
  await press({ isComposing: true });
  await press({ keyCode: 229 });
  expect(state.computerOpen).toBe(true);
  await press({ cancelable: true });
  expect(state.computerOpen).toBe(false);
  expect(dismissReply).not.toHaveBeenCalled();
  await press({ cancelable: true });
  expect(dismissReply).toHaveBeenCalledOnce();

  // An Escape in the chat beside the computer is the chat's own, also when it removes its field.
  await act(async () => state.setComputerOpen(true));
  container.querySelector("main")!.addEventListener("keydown", (event) => {
    (event.target as HTMLElement).remove();
  });
  await act(async () => {
    container
      .querySelector("main input")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
  });
  expect(state.computerOpen).toBe(true);
  expect(dismissReply).toHaveBeenCalledTimes(2);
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
  held = {
    botId: "bot-1",
    state: "running",
    controlHolder: "user",
    controlBotId: "bot-1",
    controlLeaseId: "lease-1",
  } as never,
) {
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

it("opens to watch, without a status read first, when the server says this person may not take control", async () => {
  const takeover = vi.fn(async () => ({ leaseId: "lease-1", expiresAt: "" }));
  const watching = {
    botId: "bot-1",
    state: "running",
    controlHolder: "none",
    controlBotId: null,
    canControl: false,
  } as never;
  const { takeControl } = await renderTakingControl(takeover, watching);
  let opened!: boolean;
  await act(async () => {
    opened = await takeControl();
  });
  expect(opened).toBe(true);
  expect(takeover).not.toHaveBeenCalled();
  expect(state.computerError).toBeNull();
});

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

async function renderRetryControls() {
  const boot = vi.fn();
  const rpc = { computer: { boot } } as never;
  const bot = { id: "bot-fixture", name: "Fixture" } as never;
  function Controls() {
    state = useComputerState({
      rpc,
      panel: null,
      activeId: "bot-fixture",
      activeBotId: { current: "bot-fixture" },
    });
    const controls = useComputerControls({
      rpc,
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
    return (
      <>
        {controls.computerScreenError}
        {controls.computerBooting}
      </>
    );
  }
  await act(async () => root.render(<Controls />));
  return boot;
}

function buttonNamed(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === label,
  );
  if (!found) throw new Error(`No ${label} button`);
  return found;
}

const clickButton = (label: string) => act(async () => buttonNamed(label).click());

async function chooseRestart() {
  const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Computer actions"]');
  if (!trigger) return clickButton("Force restart computer");
  await act(async () => trigger.click());
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent === "Force restart computer",
  );
  if (!item) throw new Error("Missing force restart");
  await act(async () => item.click());
}

function stubRestartResponse(answer: () => Promise<Response> | Response) {
  const requests: Array<{ procedure: string; input: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (!(input instanceof Request)) return new Response(null, { status: 204 });
      const request = input;
      const path = new URL(request.url).pathname;
      if (!path.startsWith("/rpc/")) return new Response(null, { status: 204 });
      const { json } = await request.json();
      requests.push({ procedure: path.slice("/rpc/".length), input: json });
      return answer();
    }),
  );
  return requests;
}

it("starts a running computer with no screen only on explicit Reconnect", async () => {
  const boot = await renderRetryControls();
  await act(async () => {
    state.commitComputer({
      botId: "bot-fixture",
      computerId: "computer-1",
      state: "running",
      kind: "browser",
    } as never);
    state.setScreenUrlLoadedBotId("bot-fixture");
  });
  expect(boot).not.toHaveBeenCalled();
  await act(async () => container.querySelector("button")!.click());
  expect(boot).toHaveBeenCalledExactlyOnceWith({ botId: "bot-fixture" });
});

it("offers Recover and Force restart for a computer that failed to boot", async () => {
  const boot = await renderRetryControls();
  await act(async () =>
    state.commitComputer({
      botId: "bot-fixture",
      computerId: "computer-1",
      state: "error",
      kind: "browser",
    } as never),
  );
  const buttons = [...container.querySelectorAll("button")].map((button) => button.textContent);
  expect(buttons).toEqual(["Restart computer", ""]);
  await act(async () => buttonNamed("Restart computer").click());
  expect(boot).toHaveBeenCalledExactlyOnceWith({ botId: "bot-fixture" });
});

it.each(["error", "booting"] as const)(
  "force-restarts from the %s panel without starting a separate boot",
  async (computerState) => {
    vi.useRealTimers();
    const boot = await renderRetryControls();
    const requests = stubRestartResponse(() =>
      Response.json({
        json: { botId: "bot-fixture", computerId: "computer-1", state: "booting" },
      }),
    );
    await act(async () =>
      state.commitComputer({
        botId: "bot-fixture",
        computerId: "computer-1",
        state: computerState,
        kind: "browser",
        canUpdate: false,
      } as never),
    );
    await chooseRestart();
    await clickButton("Force restart");
    await act(async () => {
      await flush();
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      procedure: "computer/restart",
      input: { botId: "bot-fixture", expectedComputerId: "computer-1" },
    });
    expect(boot).not.toHaveBeenCalled();
  },
);

it("restarts the shown computer without stranding another bot's booting spinner", async () => {
  vi.useRealTimers();
  const fixture = { id: "bot-fixture", name: "Fixture" };
  const other = { id: "bot-other", name: "Other" };
  const bootOther = deferred<{ botId: string; state: string }>();
  const boot = vi.fn(({ botId }: { botId: string }) =>
    botId === "bot-other" ? bootOther.promise : Promise.reject(new Error("unexpected boot")),
  );
  const rpc = { computer: { boot } } as never;
  const { controls } = await renderRestartScreen(rpc, {
    active: true,
    bots: [fixture, other],
  });
  const requests = stubRestartResponse(() =>
    Response.json({
      json: { botId: "bot-fixture", computerId: "computer-1", state: "booting" },
    }),
  );
  let opening!: Promise<boolean>;
  await act(async () => {
    opening = controls.openComputer("bot-other");
    await flush();
  });
  expect(boot).toHaveBeenCalledExactlyOnceWith({ botId: "bot-other" });
  expect(state.bootingBotId).toBe("bot-other");
  await act(async () => {
    state.setComputerBotId("bot-fixture");
    state.commitComputer({
      botId: "bot-fixture",
      computerId: "computer-1",
      state: "error",
      kind: "browser",
      canUpdate: false,
    } as never);
  });
  await chooseRestart();
  await clickButton("Force restart");
  await act(async () => {
    await flush();
  });
  expect(requests).toHaveLength(1);
  expect(state.bootingBotId).toBe("bot-other");
  await act(async () => {
    bootOther.resolve({ botId: "bot-other", state: "booting" });
    await opening;
  });
  expect(state.bootingBotId).toBeNull();
});

it("retries a failed single-use screen after force-restarting a group desktop", async () => {
  vi.useRealTimers();
  const running = {
    botId: "bot-group",
    computerId: "computer-group",
    state: "running",
    kind: "browser",
    canUpdate: false,
    busyBotName: null,
  } as never;
  const status = vi.fn(async () => running);
  const rpc = {
    computer: {
      screenUrl,
      status,
      boot: vi.fn(),
      heartbeat: vi.fn(async () => ({ ok: true })),
    },
  } as never;
  await renderRestartScreen(rpc, {
    bots: [{ id: "bot-group", name: "Group bot" }],
    activeGroupId: "group-1",
  });
  await act(async () => {
    state.setComputerOpen(true);
    state.setComputerBotId("bot-group");
    state.commitComputer(running);
  });
  await act(async () => {
    await state.refreshComputerScreen("bot-group");
  });
  expect(code()).toBe("code-1");
  await report("connecting");
  await report("failed");
  expect(state.screenAwaitsRetry.current).toBe(true);
  expect(state.screenUrl).toBeNull();
  // The failed screen waits for Retry; the error panel offers both Retry and Force restart.
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Screen not connected");

  const requests = stubRestartResponse(() => Response.json({ json: running }));
  await chooseRestart();
  await clickButton("Force restart");
  await act(async () => {
    await flush();
  });
  expect(requests).toHaveLength(1);
  await vi.waitFor(() => expect(code()).toBe("code-2"));
  expect(requests[0]).toEqual({
    procedure: "computer/restart",
    input: { botId: "bot-group", expectedComputerId: "computer-group" },
  });
  expect(status).toHaveBeenCalledWith({ botId: "bot-group" });
  expect(state.computerError).toBeNull();
  expect(state.screenAwaitsRetry.current).toBe(false);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector("iframe")?.dataset.src).toContain("code-2");
});

it("does not clear another bot's error or boot when a restart finishes after switching", async () => {
  vi.useRealTimers();
  const first = { id: "bot-a", name: "First" };
  const second = { id: "bot-b", name: "Second" };
  const status = (botId: string, computerId: string) =>
    ({
      botId,
      computerId,
      state: "error",
      kind: "browser",
      canUpdate: false,
      busyBotName: null,
    }) as never;
  const rpc = {
    computer: {
      status: vi.fn(async () => status("bot-a", "computer-a")),
      screenUrl: vi.fn(async () => ({ url: null })),
      boot: vi.fn(),
      heartbeat: vi.fn(),
    },
  } as never;
  await renderRestartScreen(rpc, {
    bots: [first, second],
    activeGroupId: "group-1",
  });
  await act(async () => {
    state.setComputerOpen(true);
    state.setComputerBotId("bot-a");
    state.commitComputer(status("bot-a", "computer-a"));
  });
  const restarted = deferred<Response>();
  const requests = stubRestartResponse(() => restarted.promise);
  await chooseRestart();
  await clickButton("Force restart");
  await act(async () => {
    await flush();
  });
  expect(requests).toHaveLength(1);

  await act(async () => {
    state.setComputerBotId("bot-b");
    state.commitComputer(status("bot-b", "computer-b"));
  });
  await act(async () => {
    state.setComputerError("Second computer failed");
    state.setBootingBotId("bot-b");
  });
  await act(async () => {
    restarted.resolve(Response.json({ json: status("bot-a", "computer-a") }));
    await flush();
  });
  expect(state.computerError).toBe("Second computer failed");
  expect(state.bootingBotId).toBe("bot-b");
});

const runningComputer = {
  botId: "bot-1",
  computerId: "computer-1",
  state: "running",
  kind: "browser",
  canUpdate: false,
  busyBotName: null,
} as ComputerStatus;

type RestartBot = { id: string; name: string };

const defaultRestartBot: RestartBot = { id: "bot-1", name: "Desktop" };

async function renderRestartScreen(
  rpc: never,
  {
    panel = null,
    active = false,
    bots = [defaultRestartBot],
    activeGroupId,
    refreshThread = vi.fn(),
  }: {
    panel?: "settings" | null;
    active?: boolean;
    bots?: readonly RestartBot[];
    activeGroupId?: string;
    refreshThread?: (...args: never[]) => Promise<unknown>;
  } = {},
) {
  const activeBot = active ? bots[0] : undefined;
  const activeBotId = { current: activeBot?.id };
  let controls!: ReturnType<typeof useComputerControls>;
  function RestartHarness() {
    state = useComputerState({
      rpc,
      panel,
      activeId: activeBot?.id,
      activeBotId,
    });
    controls = useComputerControls({
      rpc,
      state,
      panel,
      active: activeBot as never,
      bots: [...bots] as never,
      botsRef: { current: [...bots] as never },
      activeBotId,
      activeGroupId: { current: activeGroupId },
      runStatus: undefined,
      sandboxProvider: undefined,
      refreshThread: refreshThread as never,
      refreshGroupThread: vi.fn(),
      onUpgrade: vi.fn(),
      onSendError: vi.fn(),
    });
    return (
      <>
        {drawScreenFrames()}
        {controls.computerScreenError}
        {controls.computerBooting}
      </>
    );
  }
  await act(async () => root.render(<RestartHarness />));
  return {
    controls,
    restart: () => controls.screenProps.onComputerRestarted(),
    refreshThread,
  };
}

function runningComputerRpc(status: () => Promise<ComputerStatus>) {
  return {
    computer: {
      status: vi.fn(status),
      screenUrl,
      boot: vi.fn(),
      heartbeat: vi.fn(async () => ({ ok: true })),
      release: vi.fn(async () => ({ ok: true })),
    },
  } as never;
}

/** Opens the overlay on the running bot and reads its first screen. */
async function openRunningScreen() {
  await act(async () => {
    state.setComputerOpen(true);
    state.setComputerBotId("bot-1");
    state.commitComputer(runningComputer);
  });
  await act(async () => {
    await state.refreshComputerScreen("bot-1");
  });
}

it("force-restarts a running computer into a fresh frame even when the screen URL is unchanged", async () => {
  vi.useRealTimers();
  screenAnswer = () => ({ url: "/novnc/session/view/1.frozen/vnc.html" });
  const restartStatus = deferred<ComputerStatus>();
  const status = vi
    .fn(async () => runningComputer)
    .mockImplementationOnce(() => restartStatus.promise);
  const rpc = runningComputerRpc(status);
  const { restart } = await renderRestartScreen(rpc);
  await openRunningScreen();
  expect(state.computerCacheRef.current.get("bot-1")?.screenUrl).toBe(
    "/novnc/session/view/1.frozen/vnc.html",
  );
  const before = liveFrame();
  expect(before?.dataset.src).toContain("1.frozen");
  expect(screenUrl).toHaveBeenCalledTimes(1);

  let restarted!: Promise<void>;
  await act(async () => {
    restarted = restart();
  });
  // The old screen is gone at once, including from the bot's cache, while the refresh is out.
  expect(state.computerCacheRef.current.get("bot-1")?.screenUrl).toBeNull();
  expect(liveFrame()).toBeNull();

  await act(async () => {
    restartStatus.resolve(runningComputer);
    await restarted;
  });
  expect(status).toHaveBeenCalledExactlyOnceWith({ botId: "bot-1" });
  expect(screenUrl).toHaveBeenCalledTimes(2);
  const after = liveFrame();
  expect(after).not.toBe(before);
  expect(before?.isConnected).toBe(false);
  expect(after?.dataset.src).toBe(before?.dataset.src);
});

it("force-restarts a single-use screen with the same identity and a new code in a fresh frame", async () => {
  vi.useRealTimers();
  const rpc = runningComputerRpc(async () => runningComputer);
  const { restart } = await renderRestartScreen(rpc);
  await openRunningScreen();
  await report("connected");
  expect(code()).toBe("code-1");
  const before = liveFrame();
  expect(screenUrl).toHaveBeenCalledTimes(1);

  await act(async () => {
    await restart();
  });
  expect(screenUrl).toHaveBeenCalledTimes(2);
  expect(code()).toBe("code-2");
  const after = liveFrame();
  expect(after).not.toBe(before);
  expect(before?.isConnected).toBe(false);
});

it("drops a pending old screen read that settles while a restart is still refreshing", async () => {
  vi.useRealTimers();
  const restartStatus = deferred<ComputerStatus>();
  const status = vi
    .fn(async () => runningComputer)
    .mockImplementationOnce(() => restartStatus.promise);
  const rpc = runningComputerRpc(status);
  const { restart } = await renderRestartScreen(rpc);
  await openRunningScreen();
  await report("connected");
  expect(code()).toBe("code-1");
  const before = liveFrame();

  const stale = deferred<ScreenAnswer>();
  screenUrl.mockImplementationOnce(() => stale.promise);
  let staleRead!: Promise<string | null>;
  await act(async () => {
    staleRead = state.refreshComputerScreen("bot-1");
  });
  screenAnswer = () => singleUseScreen("fresh");
  let restarted!: Promise<void>;
  await act(async () => {
    restarted = restart();
  });
  await act(async () => {
    stale.resolve(singleUseScreen("stale"));
    await staleRead;
  });
  expect(state.screenUrl).toBeNull();
  expect(liveFrame()).toBeNull();

  await act(async () => {
    restartStatus.resolve(runningComputer);
    await restarted;
  });
  expect(code()).toBe("fresh");
  const after = liveFrame();
  expect(after).not.toBe(before);
  expect(after?.dataset.src).toContain("fresh");
});

it("starts only one fresh screen read when a settings preview force-restarts", async () => {
  vi.useRealTimers();
  const refreshThread = vi.fn(
    async (_botId: string, _signal?: AbortSignal, options?: { readScreen?: boolean }) => {
      state.commitComputer(runningComputer);
      if (options?.readScreen !== false) {
        void state.refreshComputerScreen("bot-1").catch(() => undefined);
      }
      return {} as never;
    },
  );
  const rpc = runningComputerRpc(async () => runningComputer);
  const { restart } = await renderRestartScreen(rpc, {
    panel: "settings",
    active: true,
    refreshThread: refreshThread as never,
  });
  await act(async () => {
    state.commitComputer(runningComputer);
  });
  await act(async () => {
    await flush();
  });
  expect(code()).toBe("code-1");
  const before = liveFrame();
  expect(before).not.toBeNull();
  expect(screenUrl).toHaveBeenCalledTimes(1);

  await act(async () => {
    await restart();
    await flush();
  });
  expect(refreshThread).toHaveBeenCalledTimes(1);
  expect(screenUrl).toHaveBeenCalledTimes(2);
  expect(code()).toBe("code-2");
  const after = liveFrame();
  expect(after).not.toBe(before);
});
