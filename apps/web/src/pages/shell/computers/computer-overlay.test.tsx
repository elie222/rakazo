// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { Bot, ComputerStatus } from "@rakazo/contracts";
import type { ComponentProps } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", () => ({
  toast: { error: toastError },
  BotAvatar: () => null,
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock("../../../components/computers/SaveScreenshotButton", () => ({
  SaveScreenshotButton: ({ botId }: { botId: string }) => (
    <button type="button" data-testid="save-screenshot" data-bot={botId} />
  ),
}));
vi.mock("../../../components/teach/TeachCaptureOverlay", () => ({
  TeachCaptureOverlay: () => null,
}));
vi.mock("../../../components/teach/TeachComputerOverlay", () => ({
  TeachComputerOverlayControl: () => null,
}));
vi.mock("../../../components/teach/TeachRecordingChrome", () => ({
  TeachRecordingChrome: () => null,
  TeachStopButton: () => null,
}));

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

async function render(
  state: ComputerStatus["state"],
  onStart = vi.fn(),
  options: {
    hasControl?: boolean;
    shared?: boolean;
    error?: string;
    ownMachine?: boolean;
    screenUrl?: string;
    screenReady?: boolean;
  } = {},
) {
  await act(async () => {
    root.render(
      <ComputerOverlay
        bot={bot}
        computer={{
          ...computer(state),
          ...(options.shared ? { shared: true } : {}),
          ...(options.ownMachine ? { runsOnUserMachine: true } : {}),
        }}
        computerViewport={null}
        recordingSkill={null}
        teachBusy={false}
        hasControl={options.hasControl ?? false}
        composerRunning={false}
        stopping={false}
        booting={false}
        sendError={null}
        embeddedScreenUrl={options.screenUrl ?? null}
        screenReady={options.screenReady ?? false}
        screenFrameRef={() => undefined}
        computerScreenError={options.error ?? null}
        computerBooting={null}
        onStopTeaching={() => undefined}
        onStopRun={() => undefined}
        onRelease={async () => undefined}
        onTakeControl={() => undefined}
        onStart={onStart}
        onRefreshTeaching={async () => undefined}
        onClose={() => undefined}
      />,
    );
  });
  return onStart;
}

function startButton() {
  return [...container.querySelectorAll("button")].find((button) => button.textContent === "Start");
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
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

it("offers to save a screenshot of a running computer, whatever its frame is doing", async () => {
  const save = () => container.querySelector<HTMLElement>('[data-testid="save-screenshot"]');
  await render("running");
  expect(save()?.dataset.bot).toBe("bot-1");
  await render("running", vi.fn(), { hasControl: true });
  expect(save()).not.toBeNull();
  await render("running", vi.fn(), { error: "The screen did not respond." });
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

it("pastes this device's clipboard into a screen the user controls", async () => {
  const button = () => container.querySelector<HTMLButtonElement>('[data-testid="computer-paste"]');
  const readText = vi.fn().mockResolvedValueOnce("secret").mockRejectedValueOnce(new Error("no"));
  vi.stubGlobal("navigator", { clipboard: { readText } });
  const screenUrl = "/novnc/session/control/1.token/embed.html";
  await render("running", vi.fn(), { screenUrl });
  expect(button()).toBeNull();
  await render("running", vi.fn(), { screenUrl, hasControl: true });
  // A screen that is still connecting drops the text, so there is nothing to press yet.
  expect(button()?.disabled).toBe(true);
  await act(async () => button()?.click());
  expect(readText).not.toHaveBeenCalled();
  await render("running", vi.fn(), { screenUrl, hasControl: true, screenReady: true });
  const post = vi.spyOn(container.querySelector("iframe")!.contentWindow!, "postMessage");
  await act(async () => button()?.click());
  expect(post).toHaveBeenCalledWith({ rakazoScreenPaste: "secret" }, "*");
  await act(async () => button()?.click());
  expect(post).toHaveBeenCalledOnce();
  expect(toastError).toHaveBeenCalledWith(expect.stringContaining("Ctrl+V"));
});
