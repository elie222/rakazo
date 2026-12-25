import type { DesktopLocalStackState } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { BrowserWindow, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appWindowTargets, desktop } from "../desktop-state.js";
import type { IpcCaller } from "../ipc/ipc.js";
import {
  confirmRestartLocalRuntime,
  createLocalComputerResourcesHandler,
  createRestartLocalRuntimeHandler,
} from "./local-resources.js";
import type { StackController } from "./local-stack.js";
import type { NativeStackDeps } from "./native-stack.js";
import { NativeStackController } from "./native-stack.js";

const mocks = vi.hoisted(() => ({ showMessageBox: vi.fn() }));
vi.mock("electron", () => ({
  dialog: { showMessageBox: mocks.showMessageBox },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

const LOCAL_URL = "http://127.0.0.1:5173";
const REMOTE_URL = "https://remote.example.com";
const TARGET = { origin: LOCAL_URL, token: "ab".repeat(32) };
const READY: DesktopLocalStackState = {
  phase: "ready",
  message: null,
  output: [],
  layerBytes: {},
  layerTotals: {},
  imageTag: "v1.0.0",
};
const RESOURCES_STATE = {
  defaults: { memoryGb: 4, cpus: 2, screenTimeoutSeconds: 60, autoRecovery: false },
  inheritedCount: 2,
  overriddenMemoryGb: 8,
  hostMemoryGb: 16,
  reservedMemoryGb: 4,
};

function fakeWindow(url: string) {
  const frame = { url };
  const contents = { mainFrame: frame, isDestroyed: () => false } as unknown as WebContents;
  const win = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow;
  return { win, frame, event: { sender: contents, senderFrame: frame } as IpcCaller };
}

function nativeStack() {
  const stack = new NativeStackController({
    imageTag: "v1.0.0",
    localWebUrl: LOCAL_URL,
  } as NativeStackDeps);
  stack.webUrl = () => LOCAL_URL;
  stack.state = () => READY;
  stack.managedStackRunning = () => true;
  stack.matchesDesiredStack = vi.fn(async () => true);
  return stack;
}

function openLocal(stack: NativeStackController = nativeStack()) {
  const app = fakeWindow(`${LOCAL_URL}/app/bot`);
  desktop.mainWindow = app.win;
  desktop.currentSetup = { mode: "new", serverUrl: LOCAL_URL };
  desktop.localStack = stack;
  appWindowTargets.set(app.win, LOCAL_URL);
  return { app, stack, win: app.win };
}

beforeEach(() => {
  mocks.showMessageBox.mockReset();
  desktop.mainWindow = null;
  desktop.replacedAppWindow = null;
  desktop.currentSetup = null;
  desktop.localStack = undefined as unknown as StackController;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("local computer resources IPC", () => {
  it("reads, writes and resets for the app window showing the native local stack", async () => {
    const { app } = openLocal();
    const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(RESOURCES_STATE)));
    const target = vi.fn(async () => TARGET);
    const handler = createLocalComputerResourcesHandler({
      isSwitching: () => false,
      target,
      request,
    });

    const read = await handler(app.event, {});
    expect(read).toEqual(RESOURCES_STATE);
    expect(request).toHaveBeenLastCalledWith(
      `${LOCAL_URL}/api/desktop-settings/local-resources`,
      expect.objectContaining({
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: expect.objectContaining({ "x-rakazo-local-settings-token": TARGET.token }),
        body: "{}",
      }),
    );
    expect(JSON.stringify(read)).not.toContain(TARGET.token);

    await handler(app.event, { resources: RESOURCES_STATE.defaults });
    expect(JSON.parse(vi.mocked(request).mock.calls.at(-1)?.[1]?.body as string)).toEqual({
      resources: RESOURCES_STATE.defaults,
    });
    const reset = await handler(app.event, { resources: null });
    expect(reset).toEqual(RESOURCES_STATE);
    expect(JSON.parse(vi.mocked(request).mock.calls.at(-1)?.[1]?.body as string)).toEqual({
      resources: null,
    });
  });

  it("returns null without touching the local host for remote or unverified callers", async () => {
    const { app } = openLocal();
    const request = vi.fn(async () => new Response(JSON.stringify(RESOURCES_STATE)));
    const target = vi.fn(async () => TARGET);
    const handler = createLocalComputerResourcesHandler({
      isSwitching: () => false,
      target,
      request,
    });

    const remote = fakeWindow(`${REMOTE_URL}/app/bot`);
    desktop.mainWindow = remote.win;
    appWindowTargets.set(remote.win, REMOTE_URL);
    await expect(handler(remote.event, {})).resolves.toBeNull();

    desktop.currentSetup = { mode: "existing", serverUrl: LOCAL_URL };
    await expect(handler(app.event, {})).resolves.toBeNull();
    desktop.currentSetup = { mode: "new", serverUrl: LOCAL_URL };

    const other = fakeWindow(`${LOCAL_URL}/app/bot`);
    await expect(handler(other.event, {})).resolves.toBeNull();

    const subframe = { ...app.event, senderFrame: { ...app.frame } } as IpcCaller;
    await expect(handler(subframe, {})).resolves.toBeNull();

    await expect(
      createLocalComputerResourcesHandler({
        isSwitching: () => true,
        target,
        request,
      })(app.event, {}),
    ).resolves.toBeNull();

    desktop.localStack = { webUrl: () => LOCAL_URL } as unknown as StackController;
    await expect(handler(app.event, {})).resolves.toBeNull();
    expect(target).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("returns null when the native stack is not verified or the target is unsupported", async () => {
    const { app, stack } = openLocal();
    const request = vi.fn(async () => new Response(JSON.stringify(RESOURCES_STATE)));
    const unsupported = vi.fn(async () => null);
    await expect(
      createLocalComputerResourcesHandler({
        isSwitching: () => false,
        target: unsupported,
        request,
      })(app.event, {}),
    ).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();

    const handler = createLocalComputerResourcesHandler({
      isSwitching: () => false,
      target: async () => {
        if (!(await stack.matchesDesiredStack())) return null;
        return TARGET;
      },
      request,
    });
    stack.matchesDesiredStack = vi.fn(async () => false);
    await expect(handler(app.event, {})).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("drops the token when the window switches servers while the target is prepared", async () => {
    const { app, win } = openLocal();
    const preparing = deferred<{ origin: string; token: string } | null>();
    const request = vi.fn(async () => new Response(JSON.stringify(RESOURCES_STATE)));
    const handler = createLocalComputerResourcesHandler({
      isSwitching: () => false,
      target: () => preparing.promise,
      request,
    });

    const answer = handler(app.event, {});
    await Promise.resolve();
    app.frame.url = `${REMOTE_URL}/app/bot`;
    appWindowTargets.set(win, REMOTE_URL);
    preparing.resolve(TARGET);
    await expect(answer).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("restart local runtime IPC", () => {
  const options = () => mocks.showMessageBox.mock.calls[0]?.[1] as Electron.MessageBoxOptions;

  it("asks with a native destructive dialog naming the local work affected", async () => {
    const { app, win } = openLocal();
    mocks.showMessageBox.mockResolvedValueOnce({ response: 1 });
    await expect(confirmRestartLocalRuntime()).resolves.toBe(true);
    expect(mocks.showMessageBox).toHaveBeenCalledWith(win, expect.any(Object));
    expect(options()).toMatchObject({
      type: "warning",
      title: "Restart local runtime?",
      message: "Restart local runtime?",
      buttons: ["Cancel", "Restart"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    expect(options().detail).toBe(
      "Stop local computers first. Restarting interrupts running tasks and the local server.",
    );
    expect(app.frame.url).toContain(LOCAL_URL);
    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    await expect(confirmRestartLocalRuntime()).resolves.toBe(false);
  });

  it("does not confirm outside the managed local app window", async () => {
    await expect(confirmRestartLocalRuntime()).resolves.toBe(false);
    const { win } = openLocal();
    appWindowTargets.set(win, REMOTE_URL);
    await expect(confirmRestartLocalRuntime()).resolves.toBe(false);
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  it("restarts only after confirmation and does nothing when canceled", async () => {
    const { app, stack } = openLocal();
    const restart = vi.fn(async () => undefined);
    stack.restartLocalRuntime = restart;
    const handler = createRestartLocalRuntimeHandler({ isSwitching: () => false });

    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    await expect(handler(app.event)).resolves.toBeUndefined();
    expect(restart).not.toHaveBeenCalled();

    mocks.showMessageBox.mockResolvedValueOnce({ response: 1 });
    await expect(handler(app.event)).resolves.toBeUndefined();
    expect(mocks.showMessageBox).toHaveBeenCalledTimes(2);
    expect(restart).toHaveBeenCalledOnce();
  });

  it("refuses remote, non-native, inactive or unverified callers before any dialog", async () => {
    const restart = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => true);
    const { app, stack } = openLocal();
    stack.restartLocalRuntime = restart;
    const handler = createRestartLocalRuntimeHandler({
      isSwitching: () => false,
      confirm,
    });

    const remote = fakeWindow(`${REMOTE_URL}/app/bot`);
    desktop.mainWindow = remote.win;
    appWindowTargets.set(remote.win, REMOTE_URL);
    await expect(handler(remote.event)).rejects.toThrow(
      "Local runtime restart requires an active app-managed local instance.",
    );

    desktop.mainWindow = app.win;
    desktop.currentSetup = { mode: "existing", serverUrl: LOCAL_URL };
    await expect(handler(app.event)).rejects.toThrow("active app-managed local instance");
    desktop.currentSetup = { mode: "new", serverUrl: LOCAL_URL };

    desktop.localStack = { webUrl: () => LOCAL_URL } as unknown as StackController;
    await expect(handler(app.event)).rejects.toThrow("active app-managed local instance");

    desktop.localStack = stack;
    stack.state = () => ({ ...READY, phase: "failed", message: "stopped" });
    await expect(handler(app.event)).rejects.toThrow("active app-managed local instance");
    stack.state = () => READY;

    stack.managedStackRunning = () => false;
    await expect(handler(app.event)).rejects.toThrow("active app-managed local instance");
    stack.managedStackRunning = () => true;

    stack.matchesDesiredStack = vi.fn(async () => false);
    await expect(handler(app.event)).rejects.toThrow("active app-managed local instance");

    desktop.localStack = stack;
    stack.matchesDesiredStack = vi.fn(async () => true);
    const switching = createRestartLocalRuntimeHandler({
      isSwitching: () => true,
      confirm,
    });
    await expect(switching(app.event)).rejects.toThrow("active app-managed local instance");

    const other = fakeWindow(`${LOCAL_URL}/app/bot`);
    await expect(handler(other.event)).rejects.toThrow("active app-managed local instance");
    const subframe = { ...app.event, senderFrame: { ...app.frame } } as IpcCaller;
    await expect(handler(subframe)).rejects.toThrow("active app-managed local instance");

    expect(confirm).not.toHaveBeenCalled();
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
  });

  it("revalidates the active native stack and window after the dialog", async () => {
    const { app, stack } = openLocal();
    const restart = vi.fn(async () => undefined);
    stack.restartLocalRuntime = restart;
    const confirm = vi.fn(async () => true);
    stack.matchesDesiredStack = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const handler = createRestartLocalRuntimeHandler({
      isSwitching: () => false,
      confirm,
    });
    await expect(handler(app.event)).rejects.toThrow("active app-managed local instance");
    expect(confirm).toHaveBeenCalledOnce();
    expect(restart).not.toHaveBeenCalled();

    stack.matchesDesiredStack = vi.fn(async () => true);
    const pendingConfirm = deferred<boolean>();
    const slowConfirm = vi.fn(async () => pendingConfirm.promise);
    const slowHandler = createRestartLocalRuntimeHandler({
      isSwitching: () => false,
      confirm: slowConfirm,
    });
    const switching = slowHandler(app.event);
    await vi.waitFor(() => expect(slowConfirm).toHaveBeenCalledOnce());
    app.frame.url = `${REMOTE_URL}/app/bot`;
    appWindowTargets.set(desktop.mainWindow!, REMOTE_URL);
    pendingConfirm.resolve(true);
    await expect(switching).rejects.toThrow("active app-managed local instance");
    expect(restart).not.toHaveBeenCalled();
  });

  it("revalidates after the dialog when the stack or window is switched", async () => {
    const { app, stack } = openLocal();
    const restart = vi.fn(async () => undefined);
    stack.restartLocalRuntime = restart;
    const pendingConfirm = deferred<boolean>();
    const confirm = vi.fn(async () => pendingConfirm.promise);
    const handler = createRestartLocalRuntimeHandler({
      isSwitching: () => false,
      confirm,
    });
    const running = handler(app.event);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    desktop.localStack = nativeStack();
    pendingConfirm.resolve(true);
    await expect(running).rejects.toThrow("active app-managed local instance");
    expect(restart).not.toHaveBeenCalled();
  });

  it("joins a restart already in progress instead of asking or restarting twice", async () => {
    const { app, stack } = openLocal();
    const pendingRestart = deferred<void>();
    const restart = vi.fn(async () => pendingRestart.promise);
    stack.restartLocalRuntime = restart;
    const confirm = vi.fn(async () => true);
    const handler = createRestartLocalRuntimeHandler({
      isSwitching: () => false,
      confirm,
    });
    const first = handler(app.event);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
    const second = handler(app.event);
    expect(second).toBe(first);
    pendingRestart.resolve();
    await Promise.all([first, second]);
    expect(confirm).toHaveBeenCalledOnce();
    expect(restart).toHaveBeenCalledOnce();
  });
});
