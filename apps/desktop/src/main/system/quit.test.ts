import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { registerBeforeQuit } from "./quit.js";

const native = vi.hoisted(() => ({
  on: vi.fn<(event: string, handler: (event: { preventDefault(): void }) => void) => void>(),
  quit: vi.fn(),
  hide: vi.fn(),
  trayPreferenceSaveSettled: vi.fn<() => Promise<void> | null>(),
}));

vi.mock("electron", () => ({
  app: { on: native.on, quit: native.quit },
  BrowserWindow: { getAllWindows: () => [{ hide: native.hide }] },
}));
vi.mock("../setup/setup-window.js", () => ({ leftBehindStopSettled: () => null }));
vi.mock("../this-computer/native-stack.js", () => ({ NativeStackController: class {} }));
vi.mock("./tray-quick-ask.js", () => ({
  trayPreferenceSaveSettled: native.trayPreferenceSaveSettled,
}));

afterEach(() => {
  desktop.quitting = false;
  vi.resetAllMocks();
});

it("defers ordinary quit until a pending preference save settles", async () => {
  const saved = deferred<void>();
  const previousUpdater = desktop.desktopUpdater;
  const previousStack = desktop.localStack;
  const installBeforeQuit = vi.fn(() => null);
  const abort = vi.fn();
  const closeScreen = vi.fn();
  desktop.desktopUpdater = { installBeforeQuit } as unknown as typeof desktop.desktopUpdater;
  desktop.localStack = { abort } as unknown as typeof desktop.localStack;
  native.trayPreferenceSaveSettled.mockReturnValue(saved.promise);
  registerBeforeQuit(closeScreen);
  const [eventName, beforeQuit] = native.on.mock.lastCall!;
  const event = { preventDefault: vi.fn() };
  try {
    expect(eventName).toBe("before-quit");
    beforeQuit(event);
    await flush();
    expect(desktop.quitting).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(native.hide).toHaveBeenCalledOnce();
    expect(native.quit).not.toHaveBeenCalled();
    expect(installBeforeQuit).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(closeScreen).not.toHaveBeenCalled();
    native.trayPreferenceSaveSettled.mockReturnValue(null);
    saved.resolve();
    await flush();
    expect(native.quit).toHaveBeenCalledOnce();
    const resumed = { preventDefault: vi.fn() };
    beforeQuit(resumed);
    expect(resumed.preventDefault).not.toHaveBeenCalled();
    expect(installBeforeQuit).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(closeScreen).toHaveBeenCalledOnce();
  } finally {
    saved.resolve();
    await flush();
    desktop.desktopUpdater = previousUpdater;
    desktop.localStack = previousStack;
  }
});
