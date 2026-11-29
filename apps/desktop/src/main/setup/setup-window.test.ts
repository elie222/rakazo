import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  isStackChallenge,
} from "@rakazo/core/node/desktop-stack-identity";
import { deferred, flush } from "@rakazo/core/test-async";
import { app, BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import type { IpcCaller } from "../ipc/ipc.js";
import type { LocalStackDeps } from "../this-computer/local-stack.js";
import {
  ensureStackToken,
  LocalStackController,
  STACK_ENV_FILE,
} from "../this-computer/local-stack.js";
import {
  closeLoopbackListeners,
  listenLoopback,
  otherLoopbackHost,
  relaysTo,
  STACK_TOKEN_HEADER,
  stackWebServer,
} from "../this-computer/loopback-listener.test-support.js";
import { requestStackIdentity } from "../this-computer/stack-identity-request.js";
import { stopStackLeftBehind as stopTheStackLeftBehind } from "../this-computer/stop-local-stack.js";
import type * as SetupStore from "./setup-store.js";
import {
  isSetupSaveInProgress,
  leftBehindStopSettled,
  registerSetupIpc,
  showSetupWindow,
} from "./setup-window.js";

type Listener = (event: IpcCaller, ...args: unknown[]) => unknown;
const mocks = vi.hoisted(() => ({ invoke: new Map<string, Listener>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: Listener) => mocks.invoke.set(channel, listener),
    on: vi.fn(),
  },
  app: { quit: vi.fn(), isPackaged: true },
  BrowserWindow: vi.fn(),
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  shell: { openExternal: vi.fn() },
}));
vi.mock("../system/monitoring.js", () => ({ reportDesktopError: vi.fn() }));
// Only the setup file is held back: the stack's private files are real, as its token is here.
vi.mock("./setup-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SetupStore>()),
  writeSetup: vi.fn(),
}));

const SERVER = "https://rakazo.example";
const FAILURE = "Could not open that server. The server page did not become ready.";

function fakeWindow() {
  const frame = {};
  const webContents = { mainFrame: frame };
  return {
    isDestroyed: () => false,
    reload: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    hide: vi.fn(),
    webContents,
    event: { sender: webContents, senderFrame: frame } as unknown as IpcCaller,
  };
}

let page: ReturnType<typeof fakeWindow>;
let opening: ReturnType<typeof deferred<boolean>>;
const settleLocalStack = vi.fn<() => Promise<void>>();
const onAppReady = vi.fn();
const recoverFromCrashedSave = vi.fn<() => Promise<string>>();
const probeServer = vi.fn(async () => ({ ok: true }));
const stopStackLeftBehind = vi.fn();

beforeEach(() => {
  page = fakeWindow();
  opening = deferred<boolean>();
  settleLocalStack.mockReset().mockResolvedValue(undefined);
  probeServer.mockClear();
  onAppReady.mockReset();
  recoverFromCrashedSave.mockReset();
  stopStackLeftBehind.mockReset();
  desktop.setupWindow = page as unknown as BrowserWindow;
  desktop.mainWindow = null;
  desktop.setupError = null;
  desktop.currentSetup = null;
  desktop.currentTargetUrl = null;
  registerSetupIpc({
    userDataDir: "unused",
    appOpener: { busy: () => false, open: () => opening.promise },
    probeServer,
    configureHeaderSession: vi.fn(),
    syncHostComputerAccess: vi.fn(),
    commitPendingAppSwitch: vi.fn(),
    abandonPendingAppSwitch: vi.fn(),
    recoverFromCrashedSave,
    stopStackLeftBehind,
    settleLocalStack,
    onAppReady,
  } as unknown as Parameters<typeof registerSetupIpc>[0]);
});
afterEach(() => {
  desktop.setupWindow = null;
  desktop.setupError = null;
  desktop.mainWindow = null;
  desktop.currentTargetUrl = null;
});

it("checks the selected stack before saving a local connection", async () => {
  const previousStack = desktop.localStack;
  const selected = deferred<void>();
  const serverUrl = "http://127.0.0.1:47000";
  const matchesDesiredStack = vi.fn().mockResolvedValue(false);
  settleLocalStack.mockImplementation(async () => {
    await selected.promise;
    desktop.localStack = {
      webUrl: () => serverUrl,
      matchesDesiredStack,
      servesAddress: vi.fn(async () => false),
      state: vi.fn(),
      managedStackRunning: () => false,
      start: vi.fn(),
      stop: vi.fn(),
      abort: vi.fn(),
    };
  });

  try {
    const save = mocks.invoke.get("desktop.setup.save")?.(page.event, { mode: "new", serverUrl });
    expect(settleLocalStack).toHaveBeenCalledOnce();
    expect(matchesDesiredStack).not.toHaveBeenCalled();
    selected.resolve();
    await expect(save).resolves.toMatchObject({ ok: false });
    expect(matchesDesiredStack).toHaveBeenCalledOnce();
  } finally {
    desktop.localStack = previousStack;
  }
});

describe("showSetupWindow", () => {
  it("reloads the open setup page to show a launch failure", () => {
    showSetupWindow("Could not reach the server.");
    expect(page.reload).toHaveBeenCalledOnce();
    expect(desktop.setupError).toBe("Could not reach the server.");
  });

  it("keeps the page and answers its pending save when the server fails to open", async () => {
    const save = mocks.invoke.get("desktop.setup.save")?.(page.event, {
      mode: "existing",
      serverUrl: SERVER,
      headers: { "X-Gate": "one" },
    });
    // The opener reports the failure through the setup window while the save waits.
    showSetupWindow(FAILURE);
    opening.resolve(false);

    await expect(save).resolves.toEqual({ ok: false, error: FAILURE });
    expect(page.reload).not.toHaveBeenCalled();
    expect(desktop.setupError).toBeNull();
  });

  it("reloads again once the save has finished", async () => {
    const save = mocks.invoke.get("desktop.setup.save")?.(page.event, {
      mode: "existing",
      serverUrl: SERVER,
      headers: {},
    });
    opening.resolve(false);
    await save;
    expect(onAppReady).not.toHaveBeenCalled();
    showSetupWindow("Could not reach the server.");
    expect(page.reload).toHaveBeenCalledOnce();
  });
});

describe("left-behind check", () => {
  const LOCAL = "http://127.0.0.1:47000";
  /** The setup page of these tests. A switch that is saved closes it. */
  let view: ReturnType<typeof fakeWindow> & { destroy: () => void };
  /** The check of each test's first switch, which the test settles when it chooses. */
  let check: ReturnType<typeof deferred<void>>;

  beforeEach(() => {
    view = Object.assign(fakeWindow(), { destroy: () => undefined });
    desktop.setupWindow = view as unknown as BrowserWindow;
    check = deferred<void>();
    stopStackLeftBehind.mockReturnValueOnce({ decided: check.promise, settled: check.promise });
  });
  // A failing test must not leave its check pending for the tests after it.
  afterEach(() => check.resolve());

  /** Leaves a switch to another server whose left-behind check waits on `check`. */
  async function switchWithPendingCheck() {
    desktop.currentSetup = { mode: "new", serverUrl: LOCAL };
    const save = mocks.invoke.get("desktop.setup.save")?.(view.event, {
      mode: "existing",
      serverUrl: SERVER,
      headers: {},
    });
    // The saved switch fires the stop of the stack left behind; its check stays pending.
    opening.resolve(true);
    await expect(save).resolves.toEqual({ ok: true });
    expect(stopStackLeftBehind).toHaveBeenCalledOnce();
  }

  it("holds the next switch until the previous switch's check has settled", async () => {
    const save = (caller: IpcCaller, serverUrl: string) =>
      mocks.invoke.get("desktop.setup.save")?.(caller, {
        mode: "existing",
        serverUrl,
        headers: {},
      });
    const first = save(view.event, SERVER);
    opening.resolve(true);
    await expect(first).resolves.toEqual({ ok: true });
    expect(stopStackLeftBehind).toHaveBeenCalledOnce();

    // Another switch opens setup again while the first switch's check is still running.
    const reopened = Object.assign(fakeWindow(), { destroy: () => undefined });
    desktop.setupWindow = reopened as unknown as BrowserWindow;
    const second = save(reopened.event, "https://cloud.example");
    await flush();
    // Only the first switch has probed a server; the second still waits.
    expect(probeServer).toHaveBeenCalledOnce();
    await expect(save(reopened.event, SERVER)).resolves.toEqual({
      ok: false,
      error: "A connection attempt is already running.",
    });

    check.resolve();
    await expect(second).resolves.toEqual({ ok: true });
    expect(probeServer).toHaveBeenCalledTimes(2);
  });

  it("keeps the quit wait when a later switch runs no stop of its own", async () => {
    // The first switch leaves a stop whose check passes at once but whose compose stop runs on.
    const composeStop = deferred<void>();
    stopStackLeftBehind.mockReset();
    stopStackLeftBehind
      .mockReturnValueOnce({ decided: Promise.resolve(), settled: composeStop.promise })
      // A later switch needs no stop of its own, and its settlement settles at once.
      .mockReturnValueOnce({ decided: Promise.resolve(), settled: Promise.resolve() });

    desktop.currentSetup = { mode: "new", serverUrl: LOCAL };
    const first = mocks.invoke.get("desktop.setup.save")?.(view.event, {
      mode: "existing",
      serverUrl: SERVER,
      headers: {},
    });
    opening.resolve(true);
    await expect(first).resolves.toEqual({ ok: true });
    expect(stopStackLeftBehind).toHaveBeenCalledTimes(1);
    await flush();
    expect(leftBehindStopSettled()).not.toBeNull();

    // Switching again, to a server that leaves nothing behind, settles its own stop at once.
    const reopened = Object.assign(fakeWindow(), { destroy: () => undefined });
    desktop.setupWindow = reopened as unknown as BrowserWindow;
    const second = mocks.invoke.get("desktop.setup.save")?.(reopened.event, {
      mode: "existing",
      serverUrl: "https://cloud.example",
      headers: {},
    });
    await expect(second).resolves.toEqual({ ok: true });
    expect(stopStackLeftBehind).toHaveBeenCalledTimes(2);

    // That settlement must not clear the first stop, which Docker is still working through.
    let quitReady = false;
    void leftBehindStopSettled()?.then(() => {
      quitReady = true;
    });
    await flush();
    expect(quitReady).toBe(false);

    composeStop.resolve();
    await vi.waitFor(() => expect(quitReady).toBe(true));
    expect(leftBehindStopSettled()).toBeNull();
  });

  it("holds the stack start until the deferred check has settled", async () => {
    const previousStack = desktop.localStack;
    const start = vi.fn(async () => ({ phase: "idle" }));
    desktop.localStack = {
      webUrl: () => LOCAL,
      state: () => ({ phase: "idle" }),
      start,
    } as unknown as typeof desktop.localStack;

    try {
      await switchWithPendingCheck();

      // Starting again opens setup once more, and its page asks for the start.
      const reopened = Object.assign(fakeWindow(), { destroy: () => undefined });
      desktop.setupWindow = reopened as unknown as BrowserWindow;
      const acting = mocks.invoke.get("desktop.setup.stack.start")?.(reopened.event);
      await flush();
      expect(settleLocalStack).not.toHaveBeenCalled();

      check.resolve();
      await acting;
      expect(settleLocalStack).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledOnce();
    } finally {
      desktop.localStack = previousStack;
    }
  });

  /** The files of a Docker stack whose start is not under test: its private token, and the `.env` that says where its web port is published. */
  async function stackFiles() {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-left-behind-"));
    const stackDir = path.join(root, "stack");
    await mkdir(stackDir, { recursive: true, mode: 0o700 });
    const token = await ensureStackToken(stackDir, (bytes) => "ab".repeat(bytes));
    await writeFile(path.join(stackDir, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.1\n");
    return {
      stackDir,
      resourceDir: root,
      token,
      remove: () => rm(root, { recursive: true, force: true }),
    };
  }

  /** A real Docker stack controller, wired as `main.ts` wires it, with its own origin on loopback `port`. */
  function dockerStack(
    files: Awaited<ReturnType<typeof stackFiles>>,
    port: number,
    run: LocalStackDeps["run"],
  ) {
    return new LocalStackController({
      platform: "linux",
      env: { PATH: "/usr/bin" },
      exists: (file) => file === "/usr/bin/docker",
      run,
      stackDir: files.stackDir,
      resourceDir: files.resourceDir,
      localWebUrl: `http://127.0.0.1:${port}`,
      imageTag: "v1.0.0",
      randomHex: (bytes) => "ab".repeat(bytes),
      probe: async () => null,
      proveIdentity: requestStackIdentity,
    });
  }

  /** Lets `stack` take the place of This computer, connected to. Returns what undoes that. */
  function connectTo(stack: LocalStackController) {
    // Wired as `main.ts` wires the stop of the stack left behind.
    stopStackLeftBehind.mockReset();
    stopStackLeftBehind.mockImplementation((previousMode) =>
      stopTheStackLeftBehind({
        mode: desktop.currentSetup?.mode,
        serverUrl: desktop.currentSetup?.serverUrl,
        previousMode,
        stack,
        rebuildMenu: vi.fn(),
      }),
    );
    const previousStack = desktop.localStack;
    desktop.localStack = stack;
    desktop.currentSetup = { mode: "new", serverUrl: stack.webUrl() };
    return async () => {
      desktop.localStack = previousStack;
      await closeLoopbackListeners();
    };
  }

  /** The setup page's save of a switch to another server, which opens without error. */
  function switchTo(serverUrl: string) {
    const save = mocks.invoke.get("desktop.setup.save")?.(view.event, {
      mode: "existing",
      serverUrl,
      headers: {},
    });
    opening.resolve(true);
    return expect(save).resolves.toEqual({ ok: true });
  }

  it("holds a quit until the check has rejected a foreign listener and the stack has stopped", async () => {
    // The stack's start failed: nothing of it runs, and another server holds the stack's address.
    // It answers the app's question only when the test lets it, so a quit arrives while it is pending.
    const answering = deferred<void>();
    const foreign = await listenLoopback("127.0.0.1", 0, (_request, response) => {
      void answering.promise.then(() => response.writeHead(404).end("Not found"));
    });
    const files = await stackFiles();
    const stopping = deferred<{ code: number; stdout: string; stderr: string }>();
    let stops = 0;
    const stack = dockerStack(files, foreign.port, async (_binary, args) => {
      if (!args.includes("stop")) return { code: 1, stdout: "", stderr: "" };
      stops += 1;
      return stopping.promise;
    });
    const disconnect = connectTo(stack);
    try {
      expect((await stack.start()).phase).toBe("failed");

      // The person leaves This computer for a loopback spelling of its address.
      await switchTo(`http://localhost:${foreign.port}`);

      // What `before-quit` does with a pending left-behind stop: hold the quit, and quit again
      // once it has settled.
      const quit = vi.mocked(app.quit);
      void leftBehindStopSettled()?.then(() => quit());
      await flush();
      expect(quit).not.toHaveBeenCalled();

      // The other server answers. It holds no token, so it proves nothing, and the stack's stop begins.
      answering.resolve();
      await vi.waitFor(() => expect(stops).toBe(1));
      await flush();
      expect(quit).not.toHaveBeenCalled();

      stopping.resolve({ code: 0, stdout: "", stderr: "" });
      await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());

      // Nothing is left to wait for, so the quit that follows goes on to exit.
      expect(leftBehindStopSettled()).toBeNull();
      expect(foreign.requests).toHaveLength(1);
      expect(isStackChallenge(foreign.requests[0]?.[DESKTOP_STACK_CHALLENGE_HEADER])).toBe(true);
      expect(foreign.requests[0]?.[STACK_TOKEN_HEADER]).toBeUndefined();
    } finally {
      await disconnect();
      await files.remove();
    }
  });

  it("stops the stack when the address left for is another server that relays to it", async ({
    skip,
  }) => {
    const other = await otherLoopbackHost();
    // Hosts with a single loopback address cannot hold another server on the stack's own port.
    if (other === null) return skip();

    // The stack's own server answers on its address. Another server holds the same port on
    // another loopback address and passes each question on unchanged, so the stack answers it.
    const files = await stackFiles();
    const own = await listenLoopback("127.0.0.1", 0, stackWebServer(files.token, "v1.0.0"));
    const relay = await listenLoopback(other.bind, own.port, relaysTo(own.port));
    const stop = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    const stack = dockerStack(files, own.port, stop);
    const disconnect = connectTo(stack);
    try {
      // The person leaves This computer for the other address.
      await switchTo(`http://${other.host}:${own.port}`);

      // The stack's answer from there says nothing about the server that holds the address.
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect(relay.requests).toEqual([]);
      expect(own.requests).toEqual([]);
    } finally {
      await disconnect();
      await files.remove();
    }
  });
});

describe("app readiness after setup", () => {
  function openSetup({ crashOnClose = false } = {}) {
    let closed: (() => void) | undefined;
    let crashed = false;
    desktop.mainWindow = {
      ...fakeWindow(),
      webContents: { once: vi.fn(), removeListener: vi.fn(), isCrashed: () => crashed },
    } as unknown as BrowserWindow;
    desktop.currentTargetUrl = SERVER;
    desktop.setupWindow = null;
    const setup = Object.assign(fakeWindow(), {
      once: (_event: "closed", listener: () => void) => {
        closed = listener;
      },
      destroy: () => {
        closed?.();
        crashed = crashOnClose;
      },
      loadFile: vi.fn().mockResolvedValue(undefined),
    });
    Object.assign(setup.webContents, { setWindowOpenHandler: vi.fn() });
    vi.mocked(BrowserWindow).mockImplementationOnce(function mockWindow() {
      return setup as unknown as BrowserWindow;
    });
    showSetupWindow();
    return {
      setup,
      close: setup.destroy,
      save: () =>
        mocks.invoke.get("desktop.setup.save")?.(setup.event, {
          mode: "existing",
          serverUrl: SERVER,
          headers: {},
        }),
    };
  }

  it("notifies after saving the server and closing setup", async () => {
    const { save } = openSetup();
    const result = save();
    expect(isSetupSaveInProgress()).toBe(true);
    opening.resolve(true);
    await expect(result).resolves.toEqual({ ok: true });
    expect(onAppReady).toHaveBeenCalledOnce();
    expect(desktop.setupWindow).toBeNull();
    expect(isSetupSaveInProgress()).toBe(false);
  });

  it("waits for a failed save before notifying when setup closed during the save", async () => {
    const { save, close } = openSetup();
    const result = save();
    close();
    expect(onAppReady).not.toHaveBeenCalled();

    opening.resolve(false);
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(onAppReady).toHaveBeenCalledOnce();
  });

  it("does not notify when a renderer crash after setup closes reopens setup", async () => {
    const { setup, save } = openSetup({ crashOnClose: true });
    recoverFromCrashedSave.mockImplementation(async () => {
      desktop.setupWindow = setup as unknown as BrowserWindow;
      return "Renderer stopped.";
    });
    const result = save();
    opening.resolve(true);
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(onAppReady).not.toHaveBeenCalled();
  });
});
