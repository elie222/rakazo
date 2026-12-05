// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type { Bot, ComputerReleaseReason, ComputerStatus, TaughtSkill } from "@rakazo/contracts";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { act, cloneElement, createContext, useContext } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => {
  const PopoverState = createContext({ open: false, set: (_open: boolean) => {} });
  const Button = ({
    variant: _variant,
    size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" data-size={size} {...props} />
  );
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    BotAvatar: () => null,
    Button,
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children: ReactNode;
    }) => (
      <PopoverState.Provider value={{ open, set: onOpenChange }}>{children}</PopoverState.Provider>
    ),
    PopoverTrigger: ({
      render,
      children,
      ...props
    }: ComponentProps<"button"> & { render: ReactElement<ComponentProps<"button">> }) => {
      const { open, set } = useContext(PopoverState);
      return cloneElement(render, { ...props, onClick: () => set(!open) }, children);
    },
    PopoverContent: ({ keepMounted, children }: { keepMounted?: boolean; children: ReactNode }) => {
      const { open } = useContext(PopoverState);
      return open || keepMounted ? (
        <div data-testid="more-panel" hidden={!open}>
          {children}
        </div>
      ) : null;
    },
    AlertDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div role="alertdialog">{children}</div> : null,
    AlertDialogContent: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
    AlertDialogFooter: Pass,
    AlertDialogAction: Button,
    AlertDialogCancel: Button,
  };
});
vi.mock("../../../components/computers/SaveScreenshotButton", () => ({
  SaveScreenshotButton: ({ botId, row }: { botId: string; row?: string }) => (
    <button type="button" data-testid="save-screenshot" data-bot={botId} data-row={row} />
  ),
}));
vi.mock("../../../components/teach/TeachCaptureOverlay", () => ({
  TeachCaptureOverlay: () => null,
}));
vi.mock("../../../components/teach/TeachComputerOverlay", () => ({
  TeachComputerOverlayControl: () => <button type="button" data-testid="teach-control" />,
}));
vi.mock("../../../components/teach/TeachRecordingChrome", () => ({
  TeachRecordingChrome: () => null,
  TeachStopButton: () => null,
}));

import {
  CONTROL_COLUMN_HIDDEN_STORAGE_KEY,
  CONTROL_HANDLE_STORAGE_KEY,
  controlColumnHiddenPreference,
  controlHandlePositionPreference,
} from "../../../lib/computers/control-column";
import { resetPointerKindForTests } from "../../../lib/computers/pointer-kind";
import { ComputerOverlay } from "./computer-overlay";

let container: HTMLDivElement;
let root: Root;

const bot = { id: "bot-1", name: "Ada", color: "ink", status: "idle" } as Bot;

function computer(state: ComputerStatus["state"]): ComputerStatus {
  return {
    botId: "bot-1",
    mode: "team",
    kind: "boat",
    state,
    controlHolder: "none",
    controlBotId: null,
    takeoverRequested: false,
    screenAvailable: false,
    screenWidth: 1280,
    screenHeight: 800,
    homeRevision: null,
    busyBotName: null,
    canUpdate: false,
    terminalAvailable: false,
  };
}

type RenderOptions = {
  hasControl?: boolean;
  shared?: boolean;
  error?: string;
  screenError?: string;
  ownMachine?: boolean;
  takeoverRequested?: boolean;
  recording?: boolean;
  composerRunning?: boolean;
  screen?: boolean;
  screenUrl?: string;
  onRelease?: (reason?: ComputerReleaseReason) => Promise<void>;
  onStopTeaching?: () => void | Promise<void>;
  onClose?: () => void;
};

async function render(
  state: ComputerStatus["state"],
  onStart = vi.fn(),
  options: RenderOptions = {},
) {
  await act(async () => {
    root.render(
      <ComputerOverlay
        bot={bot}
        computer={{
          ...computer(state),
          takeoverRequested: options.takeoverRequested ?? false,
          ...(options.shared ? { shared: true } : {}),
          ...(options.ownMachine ? { runsOnUserMachine: true } : {}),
        }}
        computerViewport={null}
        recordingSkill={
          options.recording ? ({ id: "skill-1", status: "recording" } as TaughtSkill) : null
        }
        teachBusy={false}
        hasControl={options.hasControl ?? false}
        composerRunning={options.composerRunning ?? false}
        sending={false}
        booting={false}
        sendError={options.error ?? null}
        embeddedScreenUrl={
          options.screen ? (options.screenUrl ?? "https://screen.example.test/embed.html") : null
        }
        screenFrameRef={() => undefined}
        computerScreenError={options.screenError ?? null}
        computerBooting={null}
        onStopTeaching={options.onStopTeaching ?? (() => undefined)}
        onStopRun={() => undefined}
        onRelease={options.onRelease ?? (async () => undefined)}
        onTakeControl={() => undefined}
        onStart={onStart}
        onRefreshTeaching={async () => undefined}
        onClose={options.onClose ?? (() => undefined)}
      />,
    );
  });
  return onStart;
}

function button(name: string) {
  return [...document.querySelectorAll("button")].find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name,
  );
}

const header = () => container.querySelector('[data-testid="computer-chrome"]');

const mediaListeners = new Set<() => void>();

function setScreen({
  touch = false,
  narrow = false,
  landscape = false,
}: {
  touch?: boolean;
  narrow?: boolean;
  landscape?: boolean;
}) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      (touch && query.includes("coarse")) ||
      (narrow && query.includes("max-width")) ||
      (landscape && query.includes("orientation: landscape")),
    addEventListener: (_type: string, listener: () => void) => mediaListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => mediaListeners.delete(listener),
  }));
}

/** Turns the phone, as its media queries then report. */
async function turnPhone(landscape: boolean) {
  setScreen({ touch: true, landscape });
  await act(async () => {
    for (const listener of [...mediaListeners]) listener();
  });
}

function startButton() {
  return [...container.querySelectorAll("button")].find((button) => button.textContent === "Start");
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  setScreen({});
  // Each test is a fresh page load, where no mouse has moved yet.
  resetPointerKindForTests();
  // Kept on the device, so each test starts with the column shown and the handle halfway down.
  controlColumnHiddenPreference.set(false);
  controlHandlePositionPreference.set(0.5);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  // Ending control removes its Back entries a moment later.
  await vi.waitFor(() => expect(window.history.state?.rakazoControlBack).toBeUndefined());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { rakazoDesktop?: unknown }).rakazoDesktop;
});

it("offers Start for a stopped computer instead of a bare label", async () => {
  const onStart = await render("stopped");
  expect(container.textContent).toContain("Computer is stopped");
  await act(async () => startButton()?.click());
  expect(onStart).toHaveBeenCalledOnce();
});

it("offers Start for an asleep computer", async () => {
  await render("suspended");
  expect(container.textContent).toContain("Computer is asleep");
  expect(startButton()).toBeDefined();
});

it("says sign-ins are shared while someone in a shared space has control", async () => {
  const note = () => container.querySelector('[data-testid="computer-shared-browser"]');
  await render("running", vi.fn(), { hasControl: true, shared: true });
  expect(note()?.textContent).toBe(
    "Sites you sign in to stay signed in for everyone in this space",
  );
  await render("running", vi.fn(), { hasControl: true });
  expect(note()).toBeNull();
  await render("running", vi.fn(), { shared: true });
  expect(note()).toBeNull();
});

it("fills the page and shows Exit control while in control", async () => {
  const onRelease = vi.fn(async () => undefined);
  await render("running", vi.fn(), { hasControl: true, onRelease });
  expect(header()).toBeNull();
  await act(async () => button("Exit control")?.click());
  expect(onRelease).toHaveBeenCalledOnce();
  expect(onRelease.mock.calls[0]).toEqual([undefined]);
  // Released: back to the windowed layout, still view-only.
  await render("running", vi.fn(), { onRelease });
  expect(header()).not.toBeNull();
  expect(button("Take control")).toBeDefined();
  expect(button("Exit control")).toBeUndefined();
});

it("shows Skip and I'm done when the bot asked for help", async () => {
  const onRelease = vi.fn(async () => undefined);
  await render("running", vi.fn(), { hasControl: true, takeoverRequested: true, onRelease });
  expect(button("Exit control")).toBeUndefined();
  await act(async () => button("Skip")?.click());
  await act(async () => button("I’m done")?.click());
  expect(onRelease.mock.calls).toEqual([["skipped"], ["done"]]);
});

it("keeps the windowed header during teach recording", async () => {
  await render("running", vi.fn(), { hasControl: true, recording: true });
  expect(header()).not.toBeNull();
  expect(button("Exit control")).toBeUndefined();
  expect(button("Hide controls")).toBeUndefined();
});

it("collapses the floating bar to one handle and reopens it", async () => {
  await render("running", vi.fn(), { hasControl: true });
  await act(async () => button("Hide controls")?.click());
  expect(button("Exit control")?.closest("[hidden]")).not.toBeNull();
  const handle = button("Show controls");
  expect(handle).toBeDefined();
  await act(async () => handle?.click());
  expect(button("Exit control")?.closest("[hidden]")).toBeNull();
  expect(button("Show controls")).toBeUndefined();
});

describe("the thin top bar on a phone", () => {
  const strip = () => container.querySelector('[data-testid="computer-control-strip"]');
  const frame = () => container.querySelector("iframe");
  const barMessages = (post: { mock: { calls: unknown[][] } }) =>
    post.mock.calls
      .map(([data]) => (data as { rakazoHostBar?: unknown }).rakazoHostBar)
      .filter(Boolean);

  /** The screen page says it can lay itself out under the bar. */
  async function screenSupportsBar(source: unknown = frame()?.contentWindow) {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { rakazoHostBarSupported: true },
          source: source as MessageEventSource,
        }),
      );
    });
  }

  async function inControl(options: RenderOptions = {}) {
    await render("running", vi.fn(), { hasControl: true, screen: true, ...options });
    await screenSupportsBar();
  }

  beforeEach(() => setScreen({ touch: true }));

  it("holds Exit control and More, with no floating bar and nothing to hide", async () => {
    await inControl();
    expect(strip()).not.toBeNull();
    expect(container.querySelector('[data-testid="computer-control-bar"]')).toBeNull();
    expect(button("Exit control")?.closest('[data-testid="computer-control-strip"]')).toBe(strip());
    expect(button("More")?.closest('[data-testid="computer-control-strip"]')).toBe(strip());
    expect(button("Hide controls")).toBeUndefined();
    expect(strip()?.hasAttribute("data-desktop")).toBe(false);
  });

  it("keeps the floating bar for a screen page that never says it supports the bar", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    expect(strip()).toBeNull();
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(button("Hide controls")).toBeDefined();
    // Only the screen's own frame can say so.
    await screenSupportsBar(window);
    expect(strip()).toBeNull();
  });

  it("keeps its own buttons small and dark, and the More rows finger-sized", async () => {
    await inControl({ composerRunning: true });
    expect(button("Exit control")?.dataset.size).toBe("sm");
    expect(button("More")?.dataset.size).toBe("icon-sm");
    // Dark in either app theme, so they read on the screen page's bar.
    for (const name of ["Exit control", "More"]) {
      expect(button(name)?.closest('[data-theme="dark"]')).not.toBeNull();
      expect(button(name)?.className).toContain("bg-background");
    }
    await act(async () => button("More")?.click());
    for (const name of ["Stop", "Close computer"]) {
      expect(button(name)?.dataset.size).toBe("xl");
    }
  });

  it("offers Skip and a distinct I'm done when the bot asked for help", async () => {
    const onRelease = vi.fn(async () => undefined);
    await inControl({ takeoverRequested: true, onRelease });
    expect(button("Skip")?.closest('[data-testid="computer-control-strip"]')).toBe(strip());
    expect(button("Skip")?.className).toContain("bg-background");
    expect(button("I’m done")?.className).not.toContain("bg-background");
    await act(async () => button("Skip")?.click());
    await act(async () => button("I’m done")?.click());
    expect(onRelease.mock.calls).toEqual([["skipped"], ["done"]]);
  });

  it("tells the screen exactly how much of the row its buttons take, again when they change", async () => {
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    let leftEnd = 120;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const part = this.dataset.stripPart;
      const [left, right] =
        part === "left" ? [4, leftEnd] : part === "right" ? [346, 386] : [0, 390];
      return { left, right, top: 0, bottom: 48, width: right - left, height: 48 } as DOMRect;
    });
    await render("running", vi.fn(), { hasControl: true, screen: true });
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    // The frame loaded before the bar existed: the bar's first measure reaches it.
    await screenSupportsBar();
    expect(barMessages(post).at(-1)).toEqual({ side: "top", left: 120, right: 44, height: 48 });
    leftEnd = 168;
    await act(async () => {
      for (const callback of observers) callback();
    });
    expect(barMessages(post).at(-1)).toEqual({ side: "top", left: 168, right: 44, height: 48 });
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(barMessages(post).at(-1)).toEqual({ side: "top", left: 168, right: 44, height: 48 });
  });

  it("turns into a rail on the right in landscape, live both ways", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const part = this.dataset.stripPart;
      if (part === "row" && this.closest('[data-side="right"]')) {
        return { left: 796, right: 844, top: 0, bottom: 92, width: 48, height: 92 } as DOMRect;
      }
      const [left, right] = part === "left" ? [4, 120] : part === "right" ? [346, 386] : [0, 390];
      return { left, right, top: 0, bottom: 48, width: right - left, height: 48 } as DOMRect;
    });
    setScreen({ touch: true, landscape: true });
    await render("running", vi.fn(), { hasControl: true, screen: true, shared: true });
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    await screenSupportsBar();
    expect(strip()?.getAttribute("data-side")).toBe("right");
    expect(barMessages(post).at(-1)).toEqual({ side: "right", width: 48, top: 92 });
    // A square Exit, named in full, then More, opening to the left.
    expect(button("Exit control")?.dataset.size).toBe("icon-lg");
    expect(button("Exit control")?.textContent).toBe("Exit");
    expect(button("Exit control")?.getAttribute("title")).toBe("Exit control");
    expect(button("More")?.dataset.size).toBe("icon-lg");
    // The shared sign-in note sits beside the rail, not over its buttons.
    const notices = container.querySelector<HTMLElement>('[data-testid="computer-strip-notices"]');
    expect(notices?.querySelector('[data-testid="computer-shared-browser"]')).not.toBeNull();
    expect(notices?.style.right).toBe("48px");
    // Turning keeps the same controls, so More and Teach stay as they were.
    const teach = container.querySelector('[data-testid="teach-control"]');
    await turnPhone(false);
    expect(strip()?.getAttribute("data-side")).toBe("top");
    expect(barMessages(post).at(-1)).toEqual({ side: "top", left: 120, right: 44, height: 48 });
    expect(button("Exit control")?.dataset.size).toBe("sm");
    expect(notices?.style.right).toBe("");
    expect(container.querySelector('[data-testid="teach-control"]')).toBe(teach);
    await turnPhone(true);
    expect(barMessages(post).at(-1)).toEqual({ side: "right", width: 48, top: 92 });
    // A rail the screen page grew a column for keeps them beside both.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { rakazoHostBarMoved: { buttons: ["scroll"], pressed: [], columns: 2 } },
          source: frame()?.contentWindow as MessageEventSource,
        }),
      );
    });
    expect(notices?.style.right).toBe("96px");
  });

  it("keeps the top bar when a portrait keyboard makes the page wider than tall", async () => {
    const orientationListeners = new Set<() => void>();
    const orientation = {
      type: "portrait-primary",
      addEventListener: (_type: string, listener: () => void) => orientationListeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) =>
        orientationListeners.delete(listener),
    };
    Object.defineProperty(window.screen, "orientation", { configurable: true, value: orientation });
    try {
      setScreen({ touch: true, landscape: true });
      await inControl();
      expect(strip()?.getAttribute("data-side")).toBe("top");
      // The phone really turns: the screen says so too.
      orientation.type = "landscape-primary";
      await act(async () => {
        for (const listener of [...orientationListeners]) listener();
      });
      expect(strip()?.getAttribute("data-side")).toBe("right");
    } finally {
      delete (window.screen as { orientation?: unknown }).orientation;
    }
  });

  it("shows Skip and Done on the rail, named in full", async () => {
    setScreen({ touch: true, landscape: true });
    const onRelease = vi.fn(async () => undefined);
    await inControl({ takeoverRequested: true, onRelease });
    expect(button("Skip")?.dataset.size).toBe("icon-lg");
    expect(button("I’m done")?.dataset.size).toBe("icon-lg");
    expect(button("I’m done")?.textContent).toBe("Done");
    expect(button("I’m done")?.className).not.toContain("bg-background");
    await act(async () => button("Skip")?.click());
    await act(async () => button("I’m done")?.click());
    expect(onRelease.mock.calls).toEqual([["skipped"], ["done"]]);
  });

  it("zooms the screen from More, which stays open, and dims zoom when the screen cannot", async () => {
    await inControl();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    const zoomMessages = () =>
      post.mock.calls
        .map(([data]) => (data as { rakazoHostBarZoom?: unknown }).rakazoHostBarZoom)
        .filter(Boolean);
    await act(async () => button("More")?.click());
    const panel = container.querySelector('[data-testid="more-panel"]');
    expect(button("Zoom in")?.closest('[data-testid="more-panel"]')).toBe(panel);
    expect(button("Zoom in")?.dataset.size).toBe("xl");
    await act(async () => button("Zoom in")?.click());
    await act(async () => button("Zoom in")?.click());
    await act(async () => button("Zoom out")?.click());
    expect(zoomMessages()).toEqual(["in", "in", "out"]);
    expect(panel?.hasAttribute("hidden")).toBe(false);
    // Direct touch: the page says it cannot zoom, and only its own frame is heard.
    const say = async (zoomable: boolean, source: unknown = frame()?.contentWindow) => {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { rakazoHostBarZoomable: zoomable },
            source: source as MessageEventSource,
          }),
        );
      });
    };
    await say(false, window);
    expect(button("Zoom in")?.disabled).toBe(false);
    await say(false);
    expect(button("Zoom in")?.disabled).toBe(true);
    expect(button("Zoom out")?.disabled).toBe(true);
    await say(true);
    expect(button("Zoom out")?.disabled).toBe(false);
  });

  it("holds the screen's buttons its bar has no room for, and does what they do", async () => {
    await inControl();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    const posted = (key: string) =>
      post.mock.calls.map(([data]) => (data as Record<string, unknown>)[key]).filter(Boolean);
    const say = async (data: unknown, source: unknown = frame()?.contentWindow) => {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", { data, source: source as MessageEventSource }),
        );
      });
    };
    const names = ["Scroll settings", "Gesture help", "Fit to screen", "Use trackpad"];
    const panel = () => container.querySelector('[data-testid="more-panel"]');
    const rows = () =>
      [...(panel()?.querySelectorAll("button") ?? [])]
        .map((row) => row.getAttribute("aria-label") ?? "")
        .filter((name) => names.includes(name));
    expect(rows()).toEqual([]);
    // Only the screen's own frame is heard, and only buttons it can move.
    await say({ rakazoHostBarMoved: { buttons: ["scroll", "help"], pressed: [] } }, window);
    expect(rows()).toEqual([]);
    await say({ rakazoHostBarMoved: { buttons: ["help", "keyboard", "scroll"], pressed: [] } });
    expect(rows()).toEqual(["Scroll settings", "Gesture help"]);
    // Right after zoom, finger-sized.
    const labels = [...(panel()?.querySelectorAll("button") ?? [])].map((row) =>
      row.getAttribute("aria-label"),
    );
    expect(labels.indexOf("Scroll settings")).toBe(labels.indexOf("Zoom out") + 1);
    expect(button("Scroll settings")?.dataset.size).toBe("xl");
    // Each does what its button does on the screen, and closes More.
    for (const [name, action] of [
      ["Scroll settings", "scroll"],
      ["Gesture help", "help"],
    ] as const) {
      await act(async () => button("More")?.click());
      expect(panel()?.hasAttribute("hidden")).toBe(false);
      post.mockClear();
      await act(async () => button(name)?.click());
      expect(posted("rakazoHostBarAction")).toEqual([action]);
      expect(panel()?.hasAttribute("hidden")).toBe(true);
      // The screen takes the keyboard back.
      expect(posted("rakazoScreenFocus")).toEqual([true]);
    }
    // Every one moved, with the trackpad on and Help open.
    await say({
      rakazoHostBarMoved: {
        buttons: ["scroll", "help", "fit", "touch"],
        pressed: ["touch", "help"],
      },
    });
    expect(rows()).toEqual(names);
    expect(button("Use trackpad")?.getAttribute("aria-pressed")).toBe("true");
    expect(button("Gesture help")?.getAttribute("aria-pressed")).toBe("true");
    expect(button("Scroll settings")?.getAttribute("aria-pressed")).toBe("false");
    expect(button("Fit to screen")?.hasAttribute("aria-pressed")).toBe(false);
    // A check marks what is on.
    expect(button("Use trackpad")?.querySelectorAll("svg")).toHaveLength(2);
    expect(button("Scroll settings")?.querySelectorAll("svg")).toHaveLength(1);
    for (const [name, action] of [
      ["Fit to screen", "fit"],
      ["Use trackpad", "touch"],
    ] as const) {
      await act(async () => button("More")?.click());
      post.mockClear();
      await act(async () => button(name)?.click());
      expect(posted("rakazoHostBarAction")).toEqual([action]);
      expect(panel()?.hasAttribute("hidden")).toBe(true);
    }
    await say({ rakazoHostBarMoved: { buttons: ["scroll", "help", "fit", "touch"], pressed: [] } });
    expect(button("Use trackpad")?.getAttribute("aria-pressed")).toBe("false");
    // Fit moves the view, which direct touch holds still.
    await say({ rakazoHostBarZoomable: false });
    expect(button("Fit to screen")?.disabled).toBe(true);
    expect(button("Use trackpad")?.disabled).toBe(false);
    // Back in the bar, they leave More.
    await say({ rakazoHostBarMoved: { buttons: [], pressed: [] } });
    expect(rows()).toEqual([]);
    // A page that starts over says again which, so an older one never leaves rows that do nothing.
    await say({ rakazoHostBarMoved: { buttons: ["scroll", "help"], pressed: [] } });
    await screenSupportsBar();
    expect(rows()).toEqual([]);
  });

  it("tells the screen while More is open, so its rows hold still", async () => {
    await inControl();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    const posted = () =>
      post.mock.calls
        .map(([data]) => (data as { rakazoHostBarMoreOpen?: unknown }).rakazoHostBarMoreOpen)
        .filter((open) => open !== undefined);
    await act(async () => button("More")?.click());
    expect(posted()).toEqual([true]);
    // A page that loads while it is open holds them too, from the moment it says it can.
    await screenSupportsBar();
    expect(posted()).toEqual([true, true]);
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(posted()).toEqual([true, true, true]);
    await act(async () => button("More")?.click());
    expect(posted()).toEqual([true, true, true, false]);
  });

  it("gives the room back when teaching replaces the bar on the same screen", async () => {
    await inControl();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    await render("running", vi.fn(), { hasControl: true, screen: true, recording: true });
    expect(strip()).toBeNull();
    expect(barMessages(post).at(-1)).toEqual({ left: 0, right: 0, height: 0 });
  });

  it("hides the shared sign-in note after a while and lets an error be dismissed", async () => {
    vi.useFakeTimers();
    try {
      const note = () => container.querySelector('[data-testid="computer-shared-browser"]');
      await inControl({ shared: true });
      expect(note()).not.toBeNull();
      // It arrives in a live region that was already there, so a screen reader reads it.
      expect(note()?.parentElement?.getAttribute("aria-live")).toBe("polite");
      await act(async () => vi.advanceTimersByTime(8000));
      expect(note()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    // It can still be read in More.
    await act(async () => button("More")?.click());
    expect(container.querySelector('[data-testid="computer-shared-browser-more"]')).not.toBeNull();
    const alert = () => container.querySelector('[role="alert"]');
    await render("running", vi.fn(), { hasControl: true, screen: true, error: "Could not send" });
    expect(alert()?.textContent).toContain("Could not send");
    await act(async () => button("Dismiss")?.click());
    expect(alert()).toBeNull();
    await render("running", vi.fn(), { hasControl: true, screen: true, error: "Another one" });
    expect(alert()?.textContent).toContain("Another one");
    // The same text failing again after it cleared shows again.
    await act(async () => button("Dismiss")?.click());
    await render("running", vi.fn(), { hasControl: true, screen: true });
    await render("running", vi.fn(), { hasControl: true, screen: true, error: "Another one" });
    expect(alert()?.textContent).toContain("Another one");
  });

  it("keeps the bar while the screen reloads, and drops it for a page that never says so", async () => {
    await inControl();
    // Its More menu stays open through a reload that brings the same kind of page.
    await act(async () => button("More")?.click());
    await screenSupportsBar();
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(strip()).not.toBeNull();
    expect(container.querySelector('[data-testid="more-panel"]')?.hasAttribute("hidden")).toBe(
      false,
    );
    // An older page finishes loading without a word: back to the floating bar.
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(strip()).toBeNull();
    expect(button("Hide controls")).toBeDefined();
  });

  it("is not used while only watching or during a recording", async () => {
    await render("running", vi.fn(), { screen: true });
    await screenSupportsBar();
    expect(strip()).toBeNull();
    await render("running", vi.fn(), { hasControl: true, screen: true, recording: true });
    expect(strip()).toBeNull();
  });
});

describe("the column on the right with a mouse", () => {
  const strip = () => container.querySelector('[data-testid="computer-control-strip"]');
  const frame = () => container.querySelector("iframe");
  const barMessages = (post: { mock: { calls: unknown[][] } }) =>
    post.mock.calls
      .map(([data]) => (data as { rakazoHostBar?: unknown }).rakazoHostBar)
      .filter(Boolean);
  const say = async (data: unknown) => {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data,
          source: frame()?.contentWindow as MessageEventSource,
        }),
      );
    });
  };

  /** What a screen page that can lay itself out for the column says. */
  const SUPPORTS_COLUMN = { rakazoHostBarSupported: true, rakazoHostBarDesktop: true };

  async function inControl(options: RenderOptions = {}) {
    await render("running", vi.fn(), { hasControl: true, screen: true, ...options });
    await say(SUPPORTS_COLUMN);
  }

  /** The column's parts as a 900 x 600 screen lays them out, with the handle where its top says. */
  function layOut() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const part = this.dataset.stripPart;
      const box = (left: number, top: number, width: number, height: number) =>
        ({ left, top, right: left + width, bottom: top + height, width, height }) as DOMRect;
      if (part === "row") return box(852, 0, 48, 92);
      if (part === "foot") return box(852, 552, 48, 48);
      if (part === "handle") {
        return box(858, 8 + 548 * handleShare(), 36, 36);
      }
      if (part === "left" || part === "right") return box(858, 6, 36, 36);
      return box(0, 0, 900, 600);
    });
  }

  const handle = () => button("Show controls");
  /** How far down the handle's style places it: 8 px plus this share of the 548 px it travels. */
  const handleShare = () =>
    Number(handle()?.parentElement?.style.getPropertyValue("--handle-position"));
  const pointer = async (type: string, clientY: number) => {
    await act(async () => {
      handle()?.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerId: 3, button: 0, clientY }),
      );
    });
  };

  it("replaces the floating bar for a screen page that supports it", async () => {
    await inControl();
    expect(strip()?.getAttribute("data-side")).toBe("right");
    expect(strip()?.hasAttribute("data-desktop")).toBe(true);
    expect(container.querySelector('[data-testid="computer-control-bar"]')).toBeNull();
    // The rail's square buttons with short words, dark in either app theme.
    expect(button("Exit control")?.textContent).toBe("Exit");
    expect(button("Exit control")?.dataset.size).toBe("icon-lg");
    expect(button("More")?.dataset.size).toBe("icon-lg");
    for (const name of ["Exit control", "More", "Hide controls"]) {
      expect(button(name)?.closest('[data-testid="computer-control-strip"]')).toBe(strip());
      expect(button(name)?.closest('[data-theme="dark"]')).not.toBeNull();
      expect(button(name)?.className).toContain("bg-background");
    }
  });

  it("keeps the floating bar for a screen page that never says it supports the bar", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    expect(strip()).toBeNull();
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(container.querySelector('[data-testid="computer-control-bar"]')).not.toBeNull();
    await act(async () => button("Hide controls")?.click());
    expect(button("Show controls")).toBeDefined();
  });

  it("keeps an older page's floating bar, hidden as it was, through a new screen address", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    await act(async () => button("Hide controls")?.click());
    // A reconnect, or the control page after the view-only one, loads a new address.
    await render("running", vi.fn(), {
      hasControl: true,
      screen: true,
      screenUrl: "https://screen.example.test/embed.html?reconnect=1",
    });
    expect(container.querySelector("iframe")?.getAttribute("src")).toContain("reconnect=1");
    // Hidden as before: a remounted bar would show itself in full again.
    expect(button("Show controls")).toBeDefined();
  });

  it("tells a page that loads during teaching that there is no bar, and a watched page nothing", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true, recording: true });
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(barMessages(post)).toEqual([{ left: 0, right: 0, height: 0 }]);
    await render("running", vi.fn(), { screen: true });
    // The same frame stays, and so does its spy.
    post.mockClear();
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(barMessages(post)).toEqual([]);
  });

  it("shows no floating bar while a new page has not yet said, and the column once it does", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    expect(container.querySelector('[data-testid="computer-control-bar"]')).toBeNull();
    expect(strip()).toBeNull();
    await say(SUPPORTS_COLUMN);
    expect(strip()).not.toBeNull();
    expect(container.querySelector('[data-testid="computer-control-bar"]')).toBeNull();
  });

  it("shows the floating bar after a short wait for a page that neither says nor loads", async () => {
    vi.useFakeTimers();
    try {
      await render("running", vi.fn(), { hasControl: true, screen: true });
      await act(async () => vi.advanceTimersByTime(1499));
      expect(container.querySelector('[data-testid="computer-control-bar"]')).toBeNull();
      await act(async () => vi.advanceTimersByTime(1));
      expect(container.querySelector('[data-testid="computer-control-bar"]')).not.toBeNull();
      expect(button("Exit control")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells a page that loads under the column where its buttons go before it finishes loading", async () => {
    await inControl();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    // A reconnect loads a new page under the column that is already up.
    await say(SUPPORTS_COLUMN);
    expect(barMessages(post).at(-1)).toMatchObject({ side: "right", desktop: true });
  });

  it("keeps the floating bar for an older page, which supports only a phone's bar", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    // An older page's touch path, as on a touchscreen laptop used with a mouse.
    await say({ rakazoHostBarSupported: true });
    expect(strip()).toBeNull();
    expect(container.querySelector('[data-testid="computer-control-bar"]')).not.toBeNull();
    // It is never asked to lay itself out for a column it does not know.
    expect(barMessages(post)).toEqual([]);
    // A newer page on the next load gets the column, and an older one again the floating bar.
    await say(SUPPORTS_COLUMN);
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(strip()?.hasAttribute("data-desktop")).toBe(true);
    await say({ rakazoHostBarSupported: true });
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(strip()).toBeNull();
    expect(container.querySelector('[data-testid="computer-control-bar"]')).not.toBeNull();
  });

  it("takes clicks only on its buttons, so the space around them keeps the keyboard", async () => {
    await inControl({ takeoverRequested: true });
    const parts = ["left", "right", "foot"].map((name) =>
      container.querySelector<HTMLElement>(`[data-strip-part="${name}"]`),
    );
    for (const part of parts) {
      expect(part?.className).toContain("pointer-events-none");
      expect(part?.className).not.toContain("pointer-events-auto");
    }
    for (const name of ["Skip", "I’m done", "More", "Hide controls"]) {
      expect(button(name)?.className).toContain("pointer-events-auto");
    }
    await act(async () => button("Hide controls")?.click());
    const handlePart = container.querySelector<HTMLElement>('[data-strip-part="handle"]');
    expect(handlePart?.className).toContain("pointer-events-none");
    expect(handle()?.className).toContain("pointer-events-auto");
  });

  it("shows Skip and Done when the bot asked for help", async () => {
    const onRelease = vi.fn(async () => undefined);
    await inControl({ takeoverRequested: true, onRelease });
    expect(button("Skip")?.textContent).toBe("Skip");
    expect(button("I’m done")?.textContent).toBe("Done");
    await act(async () => button("Skip")?.click());
    await act(async () => button("I’m done")?.click());
    expect(onRelease.mock.calls).toEqual([["skipped"], ["done"]]);
  });

  it("keeps More's rows small, with no zoom rows, since zoom is in the column", async () => {
    await inControl({ composerRunning: true });
    await act(async () => button("More")?.click());
    const panel = container.querySelector('[data-testid="more-panel"]');
    for (const name of ["Stop", "Close computer"]) {
      expect(button(name)?.closest('[data-testid="more-panel"]')).toBe(panel);
      expect(button(name)?.dataset.size).toBe("sm");
    }
    const save = container.querySelector<HTMLElement>('[data-testid="save-screenshot"]');
    expect(save?.dataset.row).toBe("sm");
    expect(panel?.querySelector('[data-testid="teach-control"]')).not.toBeNull();
    expect(button("Zoom in")).toBeUndefined();
    expect(button("Zoom out")).toBeUndefined();
  });

  it("holds the column's buttons with no room, in its order, and does what they do", async () => {
    await inControl();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    const posted = (key: string) =>
      post.mock.calls.map(([data]) => (data as Record<string, unknown>)[key]).filter(Boolean);
    const panel = () => container.querySelector('[data-testid="more-panel"]');
    await say({
      rakazoHostBarMoved: { buttons: ["keys", "zoom-out", "fit", "zoom-in"], pressed: ["keys"] },
    });
    const rows = ["Zoom in", "Fit to screen", "Zoom out", "Keys"];
    const labels = [...(panel()?.querySelectorAll("button") ?? [])]
      .map((row) => row.getAttribute("aria-label") ?? "")
      .filter((name) => rows.includes(name));
    expect(labels).toEqual(rows);
    expect(button("Zoom in")?.dataset.size).toBe("sm");
    expect(button("Keys")?.getAttribute("aria-pressed")).toBe("true");
    expect(button("Zoom in")?.hasAttribute("aria-pressed")).toBe(false);
    // Zoom leaves More open; Keys opens its panel on the screen, so More closes.
    await act(async () => button("More")?.click());
    post.mockClear();
    await act(async () => button("Zoom in")?.click());
    await act(async () => button("Zoom out")?.click());
    expect(posted("rakazoHostBarAction")).toEqual(["zoom-in", "zoom-out"]);
    expect(panel()?.hasAttribute("hidden")).toBe(false);
    await act(async () => button("Keys")?.click());
    expect(posted("rakazoHostBarAction")).toEqual(["zoom-in", "zoom-out", "keys"]);
    expect(panel()?.hasAttribute("hidden")).toBe(true);
    await say({ rakazoHostBarZoomable: false });
    expect(button("Zoom in")?.disabled).toBe(true);
    expect(button("Keys")?.disabled).toBe(false);
  });

  it("tells the screen the column's width and how far its controls reach at each end", async () => {
    layOut();
    await render("running", vi.fn(), { hasControl: true, screen: true });
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    await say(SUPPORTS_COLUMN);
    expect(barMessages(post).at(-1)).toEqual({
      side: "right",
      width: 48,
      top: 92,
      bottom: 48,
      desktop: true,
    });
    // A new screen page hears it as it loads.
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(barMessages(post).at(-1)).toEqual({
      side: "right",
      width: 48,
      top: 92,
      bottom: 48,
      desktop: true,
    });
  });

  it("hides down to one handle and back, telling the screen and giving it the keyboard", async () => {
    layOut();
    await inControl({ shared: true });
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    const notices = container.querySelector<HTMLElement>('[data-testid="computer-strip-notices"]');
    expect(notices?.style.right).toBe("48px");
    const teach = container.querySelector('[data-testid="teach-control"]');
    button("Hide controls")?.focus();
    await act(async () => button("Hide controls")?.click());
    expect(barMessages(post).at(-1)).toEqual({
      side: "right",
      width: 0,
      top: 0,
      bottom: 0,
      desktop: true,
      hidden: true,
    });
    expect(document.activeElement).toBe(frame());
    expect(post).toHaveBeenCalledWith({ rakazoScreenFocus: true }, "*");
    // Everything but the handle is hidden, and stays mounted so Teach keeps its state.
    for (const name of ["Exit control", "More", "Hide controls"]) {
      expect(button(name)?.closest("[hidden]")).not.toBeNull();
    }
    expect(container.querySelector('[data-testid="teach-control"]')).toBe(teach);
    expect(handle()?.closest("[hidden]")).toBeNull();
    expect(handle()?.closest('[data-theme="dark"]')).not.toBeNull();
    expect(handle()?.className).toContain("rounded-full");
    // The notices take the width the column gave up.
    expect(notices?.style.right).toMatch(/^0(px)?$/);
    expect(localStorage.getItem(CONTROL_COLUMN_HIDDEN_STORAGE_KEY)).toBe("hidden");
    post.mockClear();
    handle()?.focus();
    await act(async () => handle()?.click());
    expect(handle()).toBeUndefined();
    expect(button("Exit control")?.closest("[hidden]")).toBeNull();
    expect(barMessages(post).at(-1)).toEqual({
      side: "right",
      width: 48,
      top: 92,
      bottom: 48,
      desktop: true,
    });
    expect(document.activeElement).toBe(frame());
    expect(localStorage.getItem(CONTROL_COLUMN_HIDDEN_STORAGE_KEY)).toBeNull();
  });

  it("stays hidden on this device for the next screen", async () => {
    controlColumnHiddenPreference.set(true);
    await render("running", vi.fn(), { hasControl: true, screen: true });
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    await say(SUPPORTS_COLUMN);
    expect(handle()).toBeDefined();
    expect(button("Exit control")?.closest("[hidden]")).not.toBeNull();
    expect(barMessages(post).at(-1)).toMatchObject({ width: 0, hidden: true });
  });

  it("moves the handle along the right edge by dragging, and keeps it there", async () => {
    layOut();
    controlColumnHiddenPreference.set(true);
    await inControl();
    expect(handleShare()).toBe(0.5);
    // Halfway is 282 px down; a drag of 137 px goes a quarter of the 548 px it can travel.
    await pointer("pointerdown", 300);
    await pointer("pointermove", 437);
    expect(handleShare()).toBe(0.75);
    await pointer("pointerup", 437);
    await act(async () => handle()?.click());
    // The click that ends a drag leaves the column hidden.
    expect(handle()).toBeDefined();
    expect(controlHandlePositionPreference.get()).toBe(0.75);
    expect(localStorage.getItem(CONTROL_HANDLE_STORAGE_KEY)).toBe("0.75");
    // It stops at the screen's edges.
    await pointer("pointerdown", 400);
    await pointer("pointermove", -2000);
    await pointer("pointerup", -2000);
    expect(handleShare()).toBe(0);
    // A press that hardly moves is a click, which brings the column back.
    await pointer("pointerdown", 40);
    await pointer("pointermove", 42);
    await pointer("pointerup", 42);
    expect(handleShare()).toBe(0);
    await act(async () => handle()?.click());
    expect(handle()).toBeUndefined();
    expect(button("Exit control")?.closest("[hidden]")).toBeNull();
  });

  it("leaves the keyboard with the screen through a drag of the handle", async () => {
    layOut();
    controlColumnHiddenPreference.set(true);
    await inControl();
    // A mouse press does not focus the handle in the app's page.
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => handle()?.dispatchEvent(press));
    expect(press.defaultPrevented).toBe(true);
    // Tabbed to, it is still a button the keyboard reaches.
    expect(handle()?.tabIndex).toBe(0);
    // A drag from the handle the person tabbed to ends with the keyboard back on the screen, so
    // typing reaches it and Space or Enter does not press the handle.
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    handle()?.focus();
    await pointer("pointerdown", 300);
    await pointer("pointermove", 437);
    await pointer("pointerup", 437);
    await act(async () => handle()?.click());
    expect(handle()).toBeDefined();
    expect(document.activeElement).toBe(frame());
    expect(post).toHaveBeenCalledWith({ rakazoScreenFocus: true }, "*");
    // So does a drag the browser cancels.
    handle()?.focus();
    await pointer("pointerdown", 300);
    await pointer("pointermove", 200);
    await pointer("pointercancel", 200);
    expect(document.activeElement).toBe(frame());
    // A reloaded screen then takes the keyboard as it loads, since nothing in the view holds it.
    post.mockClear();
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    expect(post).toHaveBeenCalledWith({ rakazoScreenFocus: true }, "*");
  });

  it("gives the room back when control ends, and is not used while only watching", async () => {
    await inControl();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    await render("running", vi.fn(), { hasControl: true, screen: true, recording: true });
    expect(strip()).toBeNull();
    expect(barMessages(post).at(-1)).toEqual({ left: 0, right: 0, height: 0 });
    await render("running", vi.fn(), { screen: true });
    expect(strip()).toBeNull();
  });

  it("shows the shared sign-in note and errors beside the column", async () => {
    await inControl({ shared: true, error: "Could not send" });
    const notices = container.querySelector<HTMLElement>('[data-testid="computer-strip-notices"]');
    expect(notices?.querySelector('[data-testid="computer-shared-browser"]')).not.toBeNull();
    expect(notices?.querySelector('[role="alert"]')?.textContent).toContain("Could not send");
    expect(notices?.style.right).toBe("48px");
  });
});

describe("a touchscreen laptop the browser takes for a phone", () => {
  const strip = () => container.querySelector('[data-testid="computer-control-strip"]');
  const frame = () => container.querySelector("iframe");
  const SUPPORTS_COLUMN = { rakazoHostBarSupported: true, rakazoHostBarDesktop: true };
  const barMessages = (post: { mock: { calls: unknown[][] } }) =>
    post.mock.calls
      .map(([data]) => (data as { rakazoHostBar?: unknown }).rakazoHostBar)
      .filter(Boolean);
  const say = async (data: unknown, source: unknown = frame()?.contentWindow) => {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data, source: source as MessageEventSource }),
      );
    });
  };
  const point = (pointerType: string, type = "pointermove") =>
    act(async () => {
      document.body.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType }));
    });
  const onRail = () => {
    expect(strip()?.getAttribute("data-side")).toBe("top");
    expect(strip()?.hasAttribute("data-desktop")).toBe(false);
    expect(button("Hide controls")).toBeUndefined();
  };
  const inColumn = () => {
    expect(strip()?.getAttribute("data-side")).toBe("right");
    expect(strip()?.hasAttribute("data-desktop")).toBe(true);
    expect(button("Hide controls")?.closest('[data-testid="computer-control-strip"]')).toBe(
      strip(),
    );
  };

  async function inControl() {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    await say(SUPPORTS_COLUMN);
  }

  beforeEach(() => setScreen({ touch: true }));

  it("starts with the phone's bar, and takes the column for good once a mouse moves", async () => {
    await inControl();
    onRail();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    await point("mouse");
    inColumn();
    // The screen lays itself out for the column at once.
    expect(barMessages(post).at(-1)).toMatchObject({ side: "right", desktop: true });
    // A finger on the touchscreen later, or the browser asking again, changes nothing.
    await point("touch", "pointerdown");
    await point("touch");
    await act(async () => {
      for (const listener of [...mediaListeners]) listener();
    });
    inColumn();
    // Nor does a new screen page.
    await say(SUPPORTS_COLUMN);
    await act(async () => frame()?.dispatchEvent(new Event("load")));
    inColumn();
  });

  it("keeps the phone's bar for a finger or a pen", async () => {
    await inControl();
    await point("touch");
    await point("touch", "pointerdown");
    await point("pen");
    onRail();
  });

  it("takes the column when the screen says a mouse moved over it, only from its own frame", async () => {
    await inControl();
    await say({ rakazoPointerMouse: true }, window);
    onRail();
    await say({ rakazoPointerMouse: true });
    inColumn();
  });

  it("keeps the mouse for this tab only, so a new tab starts from the browser's guess", async () => {
    await inControl();
    const kept = localStorage.length;
    await point("mouse");
    await say({ rakazoPointerMouse: true });
    inColumn();
    expect(localStorage.length).toBe(kept);
    expect(sessionStorage.getItem("rakazo.pointerMouse")).toBe("1");
  });

  it("gives the screen the keyboard when a mouse moves while in control", async () => {
    await inControl();
    (document.activeElement as HTMLElement | null)?.blur();
    const post = vi.spyOn(frame()?.contentWindow as Window, "postMessage");
    await point("mouse");
    expect(document.activeElement).toBe(frame());
    expect(post).toHaveBeenCalledWith({ rakazoScreenFocus: true }, "*");
  });

  it("holds the header still through a first touchpad press, so its click lands", async () => {
    vi.useFakeTimers();
    try {
      await render("running", vi.fn(), { screen: true });
      const take = button("Take control");
      expect(take?.dataset.size).toBe("xl");
      await point("mouse", "pointerdown");
      expect(button("Take control")).toBe(take);
      expect(take?.dataset.size).toBe("xl");
      await point("mouse", "pointerup");
      expect(button("Take control")).toBe(take);
      expect(take?.dataset.size).toBe("xl");
      await act(async () => vi.advanceTimersByTime(0));
      expect(button("Take control")?.dataset.size).toBe("sm");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the header a mouse's sizes and room once a mouse moves", async () => {
    await render("running", vi.fn(), { screen: true });
    expect(button("Take control")?.dataset.size).toBe("xl");
    expect(button("More")).toBeDefined();
    await point("mouse");
    expect(button("Take control")?.dataset.size).toBe("sm");
    expect(button("More")).toBeUndefined();
    expect(container.querySelector('[data-testid="teach-control"]')).not.toBeNull();
  });
});

it("keeps Teach mounted while More is closed", async () => {
  await render("running", vi.fn(), { hasControl: true });
  const teach = container.querySelector('[data-testid="teach-control"]');
  expect(teach?.closest("[hidden]")).not.toBeNull();
  await act(async () => button("More")?.click());
  expect(container.querySelector('[data-testid="teach-control"]')).toBe(teach);
  expect(teach?.closest("[hidden]")).toBeNull();
  // Hiding the bar keeps them too.
  await act(async () => button("More")?.click());
  await act(async () => button("Hide controls")?.click());
  expect(container.querySelector('[data-testid="teach-control"]')).toBe(teach);
});

it("keeps the shared sign-in notice while the bar is open", async () => {
  const note = () => container.querySelector('[data-testid="computer-shared-browser"]');
  await render("running", vi.fn(), { hasControl: true, shared: true });
  expect(note()?.closest('[data-testid="computer-control-bar"]')).not.toBeNull();
  await act(async () => button("Hide controls")?.click());
  expect(note()).toBeNull();
});

it("returns focus to the screen after a bar action", async () => {
  await render("running", vi.fn(), { hasControl: true, screen: true });
  const frame = container.querySelector("iframe");
  await act(async () => frame?.dispatchEvent(new Event("load")));
  const post = vi.spyOn(frame?.contentWindow as Window, "postMessage");
  await act(async () => button("Hide controls")?.click());
  expect(document.activeElement).toBe(frame);
  expect(post).toHaveBeenCalledWith({ rakazoScreenFocus: true }, "*");
  button("Show controls")?.focus();
  await act(async () => button("Show controls")?.click());
  expect(document.activeElement).toBe(frame);
  button("More")?.focus();
  await act(async () => button("Exit control")?.click());
  expect(document.activeElement).toBe(frame);
});

describe("a screen in control taking the keyboard as it loads", () => {
  async function loadScreen() {
    const frame = container.querySelector("iframe") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow as Window, "postMessage");
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
    });
    const focused = post.mock.calls.some(
      ([message]) => (message as { rakazoScreenFocus?: boolean })?.rakazoScreenFocus === true,
    );
    return { frame, focused };
  }

  it("gets it with a keyboard and mouse, since the button that took control is gone", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    (document.activeElement as HTMLElement | null)?.blur();
    const { frame, focused } = await loadScreen();
    expect(document.activeElement).toBe(frame);
    expect(focused).toBe(true);
  });

  it("gets it from the chat card's Take control button, left focused under this view", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    const cardButton = document.createElement("button");
    document.body.append(cardButton);
    cardButton.focus();
    const { frame, focused } = await loadScreen();
    expect(document.activeElement).toBe(frame);
    expect(focused).toBe(true);
    cardButton.remove();
  });

  it("gets it when control starts after the screen loaded", async () => {
    await render("running", vi.fn(), { screen: true });
    (document.activeElement as HTMLElement | null)?.blur();
    const frame = container.querySelector("iframe") as HTMLIFrameElement;
    await render("running", vi.fn(), { hasControl: true, screen: true });
    expect(document.activeElement).toBe(frame);
  });

  it("leaves the keyboard on this view's own controls", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    // An older page that loaded without saying shows the floating bar.
    await act(async () => container.querySelector("iframe")?.dispatchEvent(new Event("load")));
    button("Hide controls")?.focus();
    const { focused } = await loadScreen();
    expect(document.activeElement).toBe(button("Hide controls"));
    expect(focused).toBe(false);
  });

  it("leaves the keyboard in an open menu or dialog", async () => {
    await render("running", vi.fn(), { hasControl: true, screen: true });
    for (const role of ["menu", "dialog"]) {
      const layer = document.createElement("div");
      layer.setAttribute("role", role);
      const item = document.createElement("button");
      layer.append(item);
      document.body.append(layer);
      item.focus();
      const { focused } = await loadScreen();
      expect(document.activeElement).toBe(item);
      expect(focused).toBe(false);
      layer.remove();
    }
  });

  it.each([
    [
      "a screen only being watched",
      () => ({ screenUrl: "https://s.test/embed.html?view_only=true" }),
    ],
    ["a recording", () => ({ hasControl: true, recording: true })],
    [
      "a phone",
      () => {
        setScreen({ touch: true });
        return { hasControl: true };
      },
    ],
  ])("leaves it alone for %s", async (_name, options) => {
    await render("running", vi.fn(), { screen: true, ...options() });
    (document.activeElement as HTMLElement | null)?.blur();
    const { frame, focused } = await loadScreen();
    expect(document.activeElement).not.toBe(frame);
    expect(focused).toBe(false);
  });
});

describe("the PC clipboard reaching a screen in control", () => {
  function stubClipboard() {
    const reads: Array<(text: string) => void> = [];
    const readText = vi.fn(() => new Promise<string>((resolve) => reads.push(resolve)));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
    const answer = async (text: string) => {
      await act(async () => {
        for (const resolve of reads.splice(0)) resolve(text);
      });
    };
    return { readText, answer };
  }
  const offered = (post: { mock: { calls: unknown[][] } }) =>
    post.mock.calls
      .map(([message]) => (message as { rakazoClipboard?: unknown })?.rakazoClipboard)
      .filter((text) => text !== undefined);

  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("offers what was copied here as control starts, and again to a newly loaded page", async () => {
    const { answer, readText } = stubClipboard();
    await render("running", vi.fn(), { hasControl: true, screen: true });
    const frame = container.querySelector("iframe") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow as Window, "postMessage");
    await answer("copied on the PC");
    expect(offered(post)).toEqual(["copied on the PC"]);
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
    });
    await answer("copied on the PC");
    expect(readText).toHaveBeenCalledTimes(2);
    expect(offered(post)).toEqual(["copied on the PC", "copied on the PC"]);
  });

  it("reads again when the person comes back to this window", async () => {
    const { answer, readText } = stubClipboard();
    await render("running", vi.fn(), { hasControl: true, screen: true });
    const frame = container.querySelector("iframe") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow as Window, "postMessage");
    await answer("first");
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await answer("second");
    expect(readText).toHaveBeenCalledTimes(2);
    expect(offered(post)).toEqual(["first", "second"]);
  });

  it.each([
    ["a screen only being watched", () => ({})],
    [
      "a phone, whose screen page reads its own clipboard",
      () => {
        setScreen({ touch: true });
        return { hasControl: true };
      },
    ],
  ])("leaves the clipboard alone for %s", async (_name, options) => {
    const { readText } = stubClipboard();
    await render("running", vi.fn(), { screen: true, ...options() });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(readText).not.toHaveBeenCalled();
  });

  it("stops reading when control ends", async () => {
    const { answer, readText } = stubClipboard();
    await render("running", vi.fn(), { hasControl: true, screen: true });
    await answer("copied");
    await render("running", vi.fn(), { screen: true });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(readText).toHaveBeenCalledOnce();
  });
});

it("keeps the same screen frame when control starts and ends", async () => {
  await render("running", vi.fn(), { screen: true });
  const frame = container.querySelector("iframe");
  await render("running", vi.fn(), { hasControl: true, screen: true });
  expect(container.querySelector("iframe")).toBe(frame);
  await render("running", vi.fn(), { screen: true });
  expect(container.querySelector("iframe")).toBe(frame);
});

it("reserves the macOS title-bar strip so the frame is never under the window buttons", async () => {
  const strip = () => container.querySelector('[data-testid="computer-title-bar-strip"]');
  await render("running", vi.fn(), { hasControl: true });
  expect(strip()).toBeNull();
  (window as { rakazoDesktop?: unknown }).rakazoDesktop = { platform: "darwin" };
  await render("stopped", vi.fn(), { hasControl: true });
  expect(strip()).not.toBeNull();
});

it("moves Teach into More on a narrow view-only screen", async () => {
  setScreen({ narrow: true });
  await render("running");
  const row = header();
  expect(row?.querySelector('[data-testid="teach-control"]')?.closest("[hidden]")).not.toBeNull();
  expect(button("Take control")?.closest("[hidden]")).toBeNull();
  expect(button("Close computer")?.closest("[hidden]")).toBeNull();
  await act(async () => button("More")?.click());
  expect(row?.querySelector('[data-testid="teach-control"]')?.closest("[hidden]")).toBeNull();
});

it("offers no empty More on a narrow view of the user's own machine", async () => {
  setScreen({ narrow: true });
  await render("running", vi.fn(), { ownMachine: true });
  expect(button("More")).toBeUndefined();
});

describe("Esc", () => {
  const pressEscape = async (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      ...init,
    });
    await act(async () => {
      document.body.dispatchEvent(event);
    });
    return event;
  };

  it("closes the view, but not on the Esc that ends an IME composition", async () => {
    const onClose = vi.fn();
    await render("running", vi.fn(), { onClose });
    const consume = (event: Event) => event.preventDefault();
    document.body.addEventListener("keydown", consume);
    await pressEscape();
    document.body.removeEventListener("keydown", consume);
    await pressEscape({ isComposing: true });
    await pressEscape({ keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    // Consumed, so the chat under the view keeps its draft and reply.
    expect((await pressEscape()).defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("leaves Esc to the remote computer while in control", async () => {
    const onClose = vi.fn();
    await render("running", vi.fn(), { hasControl: true, onClose });
    expect((await pressEscape()).defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still closes the windowed view during teach recording", async () => {
    const onClose = vi.fn();
    await render("running", vi.fn(), { hasControl: true, recording: true, onClose });
    await pressEscape();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("leaves Esc to the Back question while it is open during a recording", async () => {
    setScreen({ touch: true });
    const onClose = vi.fn();
    await render("running", vi.fn(), { hasControl: true, recording: true, onClose });
    await act(async () => {
      window.history.back();
      await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).not.toBeNull());
    });
    await pressEscape();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("Back on a phone while in control", () => {
  const dialog = () => document.querySelector('[role="alertdialog"]');
  const dialogButton = (name: string) =>
    [...(dialog()?.querySelectorAll("button") ?? [])].find(
      (candidate) => candidate.textContent === name,
    );
  const pressBack = () =>
    act(async () => {
      window.history.back();
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
    });

  it("asks first and offers Exit control and Cancel", async () => {
    setScreen({ touch: true });
    const onRelease = vi.fn(async () => undefined);
    await render("running", vi.fn(), { hasControl: true, onRelease });
    await pressBack();
    expect(onRelease).not.toHaveBeenCalled();
    expect(dialogButton("Cancel")).toBeDefined();
    await act(async () => dialogButton("Exit control")?.click());
    expect(onRelease).toHaveBeenCalledOnce();
    expect(dialog()).toBeNull();
  });

  it("offers Skip, I'm done and Cancel when the bot asked for help", async () => {
    setScreen({ touch: true });
    const onRelease = vi.fn(async () => undefined);
    await render("running", vi.fn(), { hasControl: true, takeoverRequested: true, onRelease });
    await pressBack();
    expect(dialogButton("Skip")).toBeDefined();
    expect(dialogButton("Cancel")).toBeDefined();
    await act(async () => dialogButton("I’m done")?.click());
    expect(onRelease).toHaveBeenCalledWith("done");
  });

  it("keeps the page lock, wake lock and Back guard when a recording starts", async () => {
    setScreen({ touch: true });
    const held = { released: false, release: vi.fn(async () => undefined) };
    const request = vi.fn(async () => held);
    Object.defineProperty(navigator, "wakeLock", { value: { request }, configurable: true });
    const html = document.documentElement;
    const onStopTeaching = vi.fn();
    const options = { hasControl: true, onStopTeaching };
    await render("running", vi.fn(), options);
    const entries = window.history.length;
    expect(html.style.getPropertyValue("overflow-y")).toBe("hidden");

    await render("running", vi.fn(), { ...options, recording: true });
    expect(header()).not.toBeNull();
    expect(html.style.getPropertyValue("overflow-y")).toBe("hidden");
    expect(container.querySelector('[data-testid="computer-viewport"]')?.className).toContain(
      "touch-none",
    );
    expect(request).toHaveBeenCalledOnce();
    expect(held.release).not.toHaveBeenCalled();
    expect(window.history.length).toBe(entries);

    await pressBack();
    expect(dialogButton("Cancel")).toBeDefined();
    await act(async () => dialogButton("Stop teaching")?.click());
    expect(onStopTeaching).toHaveBeenCalledOnce();

    await render("running", vi.fn());
    expect(html.style.getPropertyValue("overflow-y")).toBe("");
    expect(held.release).toHaveBeenCalledOnce();
    Reflect.deleteProperty(navigator, "wakeLock");
  });

  it("does not move the keyboard into the frame after the question in a recording", async () => {
    setScreen({ touch: true });
    await render("running", vi.fn(), { hasControl: true, recording: true, screen: true });
    const frame = container.querySelector("iframe");
    const post = vi.spyOn(frame?.contentWindow as Window, "postMessage");
    await pressBack();
    await act(async () => dialogButton("Cancel")?.click());
    expect(post).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(frame);
  });
});

it("offers to save a screenshot of a running computer, whatever its frame is doing", async () => {
  const save = () => container.querySelector<HTMLElement>('[data-testid="save-screenshot"]');
  await render("running");
  expect(save()?.dataset.bot).toBe("bot-1");
  await render("running", vi.fn(), { hasControl: true });
  expect(save()).not.toBeNull();
  await render("running", vi.fn(), { screenError: "The screen did not respond." });
  expect(save()).not.toBeNull();
  // Nothing to capture on a computer that is not running.
  await render("suspended");
  expect(save()).toBeNull();
  await render("stopped");
  expect(save()).toBeNull();
});

it("offers no screenshot of the user's own machine, which has no screen in the app", async () => {
  await render("running", vi.fn(), { ownMachine: true });
  expect(container.querySelector('[data-testid="save-screenshot"]')).toBeNull();
});

it("puts Save screenshot in More as a row on a phone and while in control", async () => {
  const save = () => container.querySelector<HTMLElement>('[data-testid="save-screenshot"]');
  setScreen({ touch: true });
  await render("running");
  expect(save()?.closest('[data-testid="more-panel"]')).not.toBeNull();
  expect(save()?.dataset.row).toBe("xl");
  await render("running", vi.fn(), { hasControl: true });
  expect(save()?.closest('[data-testid="more-panel"]')).not.toBeNull();
  setScreen({});
  await render("running", vi.fn(), { hasControl: true });
  expect(save()?.dataset.row).toBe("sm");
});
