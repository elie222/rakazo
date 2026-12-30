import type { DesktopLocalStackPhase, DesktopLocalStackState } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { reportDesktopError } from "../system/monitoring.js";
import {
  quitAndStopBotsItem,
  StackStopMenuAvailability,
  stackStopAvailable,
  stopStackLeftBehind,
} from "./stop-local-stack.js";

vi.mock("../system/monitoring.js", () => ({ reportDesktopError: vi.fn() }));

const stopped = { phase: "idle" } as DesktopLocalStackState;
const failed = { phase: "failed" } as DesktopLocalStackState;

function item(overrides: Partial<Parameters<typeof quitAndStopBotsItem>[0]> = {}) {
  return quitAndStopBotsItem({
    mode: "existing",
    stackRunning: true,
    stop: vi.fn(async () => stopped),
    quit: vi.fn(),
    rebuildMenu: vi.fn(),
    ...overrides,
  });
}

function click(menuItem: ReturnType<typeof quitAndStopBotsItem>) {
  menuItem.click?.(undefined as never, undefined as never, undefined as never);
}

describe("quit and stop bots menu item", () => {
  it("is offered while the app is connected to its local stack", () => {
    expect(stackStopAvailable("new", false)).toBe(true);
    expect(stackStopAvailable("new", true)).toBe(true);
    expect(item({ mode: "new" }).visible).toBe(true);
  });

  it("is hidden when no app-managed stack exists", () => {
    expect(item({ stackRunning: false }).visible).toBe(false);
    expect(item({ mode: null, stackRunning: false }).visible).toBe(false);
  });

  it("stops before quitting even when no stack is flagged, since an older version's may run", async () => {
    const stop = vi.fn(async () => stopped);
    const quit = vi.fn();
    click(item({ mode: "new", stackRunning: false, stop, quit }));
    expect(stop).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  });

  it("quits only after the stack has stopped", async () => {
    const done = deferred<DesktopLocalStackState>();
    const quit = vi.fn();
    const rebuildMenu = vi.fn();
    click(item({ stop: () => done.promise, quit, rebuildMenu }));
    // Immediate rebuild first: deactivating computer access changes other menu items.
    expect(rebuildMenu).toHaveBeenCalledOnce();
    await flush();
    expect(quit).not.toHaveBeenCalled();

    done.resolve(stopped);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  });

  it("stays open after a failed stop", async () => {
    const quit = vi.fn();
    const rebuildMenu = vi.fn();
    click(item({ stop: async () => failed, quit, rebuildMenu }));
    await vi.waitFor(() => expect(rebuildMenu).toHaveBeenCalledTimes(2));
    expect(quit).not.toHaveBeenCalled();
  });

  it("reports a rejected stop and stays open, without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const quit = vi.fn();
    const rebuildMenu = vi.fn();

    try {
      click(item({ stop: () => Promise.reject(new Error("docker went away")), quit, rebuildMenu }));
      await flush();
      expect(rebuildMenu).toHaveBeenCalledTimes(2);
      expect(quit).not.toHaveBeenCalled();
      expect(vi.mocked(reportDesktopError)).toHaveBeenCalledWith(expect.any(Error), "desktop.menu");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      vi.mocked(reportDesktopError).mockClear();
    }
  });
});

describe("stop stack left behind", () => {
  function stack(
    running: boolean,
    stop = vi.fn(async () => stopped),
    phase: DesktopLocalStackPhase = "idle",
    webUrl = "http://127.0.0.1:45173",
  ) {
    return {
      managedStackRunning: () => running,
      servesAddress: vi.fn(async (_url: string) => false),
      state: () => ({ phase }) as DesktopLocalStackState,
      stop,
      webUrl: () => webUrl,
    };
  }

  it("stops a running stack once the app switches to another server", async () => {
    const running = stack(true);
    const rebuildMenu = vi.fn();
    await stopStackLeftBehind({
      previousMode: "existing",
      mode: "existing",
      serverUrls: ["https://rakazo.example"],
      stack: running,
      rebuildMenu,
    }).decided;
    expect(running.stop).toHaveBeenCalledOnce();
    // A stop that changes no phase still refreshes the menu once it settles.
    await vi.waitFor(() => expect(rebuildMenu).toHaveBeenCalledOnce());
  });

  it("always stops when leaving This computer, even with nothing flagged", async () => {
    const unflagged = stack(false, undefined, "failed");
    await stopStackLeftBehind({
      previousMode: "new",
      mode: "existing",
      serverUrls: ["https://rakazo.example"],
      stack: unflagged,
      rebuildMenu: vi.fn(),
    }).decided;
    expect(unflagged.stop).toHaveBeenCalledOnce();
  });

  it("keeps the stack when its own address is chosen as an existing server", async () => {
    const own = stack(true);
    await stopStackLeftBehind({
      previousMode: "new",
      mode: "existing",
      serverUrls: ["http://127.0.0.1:45173/"],
      stack: own,
      rebuildMenu: vi.fn(),
    }).decided;
    expect(own.stop).not.toHaveBeenCalled();
  });

  it("keeps its exact configured address on any host, without asking the stack", async () => {
    const own = stack(true, undefined, "idle", "http://10.0.0.8:3100");
    await stopStackLeftBehind({
      previousMode: "new",
      mode: "existing",
      serverUrls: ["http://10.0.0.8:3100/"],
      stack: own,
      rebuildMenu: vi.fn(),
    }).decided;
    expect(own.servesAddress).not.toHaveBeenCalled();
    expect(own.stop).not.toHaveBeenCalled();
  });

  it("keeps the stack when it answers at a loopback alias of its address", async () => {
    const own = stack(true);
    own.servesAddress.mockResolvedValue(true);
    await stopStackLeftBehind({
      previousMode: "new",
      mode: "existing",
      serverUrls: ["http://localhost:45173"],
      stack: own,
      rebuildMenu: vi.fn(),
    }).decided;
    expect(own.servesAddress).toHaveBeenCalledWith("http://localhost:45173");
    expect(own.stop).not.toHaveBeenCalled();
  });

  it("keeps a reclaimed stack while a background window uses a verified alias", async () => {
    const own = stack(true);
    const alias = "http://localhost:45173";
    own.servesAddress.mockImplementation(async (url) => url === alias);
    const input = {
      previousMode: "existing",
      mode: "existing",
      stack: own,
      rebuildMenu: vi.fn(),
    } as const;
    const remote = "https://remote.example";
    await stopStackLeftBehind({ ...input, serverUrls: [remote, alias] }).decided;
    expect(own.stop).not.toHaveBeenCalled();
    await stopStackLeftBehind({ ...input, serverUrls: [remote] }).settled;
    expect(own.stop).toHaveBeenCalledOnce();
  });

  it("stops the stack when it does not answer a loopback alias of its address", async () => {
    const own = stack(true);
    await stopStackLeftBehind({
      previousMode: "new",
      mode: "existing",
      serverUrls: ["http://[::1]:45173"],
      stack: own,
      rebuildMenu: vi.fn(),
    }).decided;
    expect(own.servesAddress).toHaveBeenCalledWith("http://[::1]:45173");
    expect(own.stop).toHaveBeenCalledOnce();
  });

  it("stops only after the stack has answered about the address", async () => {
    const answering = deferred<boolean>();
    const own = stack(true);
    own.servesAddress.mockReturnValue(answering.promise);
    const settling = stopStackLeftBehind({
      previousMode: "new",
      mode: "existing",
      serverUrls: ["http://localhost:45173"],
      stack: own,
      rebuildMenu: vi.fn(),
    }).decided;
    await flush();
    expect(own.stop).not.toHaveBeenCalled();
    answering.resolve(false);
    await settling;
    expect(own.stop).toHaveBeenCalledOnce();
  });

  it("decides once the stop began, and settles once the stack has stopped", async () => {
    const stopping = deferred<DesktopLocalStackState>();
    const own = stack(
      true,
      vi.fn(() => stopping.promise),
    );
    const stop = stopStackLeftBehind({
      previousMode: "existing",
      mode: "existing",
      serverUrls: ["https://rakazo.example"],
      stack: own,
      rebuildMenu: vi.fn(),
    });

    // A later switch waits only for the decision. A quit also waits for the stack's stop.
    await stop.decided;
    expect(own.stop).toHaveBeenCalledOnce();
    let settled = false;
    void stop.settled.then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);

    stopping.resolve(stopped);
    await stop.settled;
    expect(settled).toBe(true);
  });

  it("asks nothing about an address when no stack is running", async () => {
    const idle = stack(false);
    await stopStackLeftBehind({
      previousMode: "existing",
      mode: "existing",
      serverUrls: ["http://localhost:45173"],
      stack: idle,
      rebuildMenu: vi.fn(),
    }).decided;
    expect(idle.servesAddress).not.toHaveBeenCalled();
    expect(idle.stop).not.toHaveBeenCalled();
  });

  it("stops the stack for addresses that only resemble its own", async () => {
    const own = stack(true);
    // Another port, another scheme, and a host outside loopback on the same port.
    const serverUrls = [
      "http://localhost:5173",
      "https://localhost:45173",
      "http://192.168.1.5:45173",
    ];
    for (const serverUrl of serverUrls) {
      await stopStackLeftBehind({
        previousMode: "new",
        mode: "existing",
        serverUrls: [serverUrl],
        stack: own,
        rebuildMenu: vi.fn(),
      }).decided;
    }
    expect(own.stop).toHaveBeenCalledTimes(serverUrls.length);
  });

  it("stops a start that has not launched anything yet", async () => {
    const pulling = stack(false, undefined, "pulling");
    await stopStackLeftBehind({
      previousMode: "existing",
      mode: "existing",
      serverUrls: ["https://rakazo.example"],
      stack: pulling,
      rebuildMenu: vi.fn(),
    }).decided;
    expect(pulling.stop).toHaveBeenCalledOnce();
  });

  it("leaves the stack alone on This computer or when none is running", () => {
    const connected = stack(true);
    const idle = stack(false);
    const missing = stack(false, undefined, "docker-missing");
    stopStackLeftBehind({
      previousMode: "existing",
      mode: "existing",
      serverUrls: ["https://rakazo.example"],
      stack: missing,
      rebuildMenu: vi.fn(),
    });
    expect(missing.stop).not.toHaveBeenCalled();
    stopStackLeftBehind({
      previousMode: "new",
      mode: "new",
      serverUrls: ["http://127.0.0.1:45173"],
      stack: connected,
      rebuildMenu: vi.fn(),
    });
    stopStackLeftBehind({
      previousMode: "existing",
      mode: "existing",
      serverUrls: ["https://rakazo.example"],
      stack: idle,
      rebuildMenu: vi.fn(),
    });
    expect(connected.stop).not.toHaveBeenCalled();
    expect(idle.stop).not.toHaveBeenCalled();
  });

  it("reports a rejected stop", async () => {
    const rebuildMenu = vi.fn();
    const rejecting = stack(
      true,
      vi.fn(() => Promise.reject(new Error("docker went away"))),
    );
    try {
      stopStackLeftBehind({
        previousMode: "existing",
        mode: "existing",
        serverUrls: ["https://rakazo.example"],
        stack: rejecting,
        rebuildMenu,
      });
      await vi.waitFor(() => expect(rebuildMenu).toHaveBeenCalledOnce());
      expect(vi.mocked(reportDesktopError)).toHaveBeenCalledWith(expect.any(Error), "desktop.ipc");
    } finally {
      vi.mocked(reportDesktopError).mockClear();
    }
  });
});

describe("stack stop menu availability", () => {
  it("rebuilds on every phase transition, so an earlier cycle cannot hide a later start", () => {
    const rebuildMenu = vi.fn();
    const availability = new StackStopMenuAvailability(rebuildMenu);

    availability.stackChanged("ready");
    // Docker output churn pushes state changes without a phase transition.
    availability.stackChanged("ready");
    expect(rebuildMenu).toHaveBeenCalledOnce();

    availability.stackChanged("idle");
    // The server switched without a lifecycle event; a stack starts again in the background.
    availability.stackChanged("checking-docker");
    availability.stackChanged("pulling");

    expect(rebuildMenu).toHaveBeenCalledTimes(4);
  });

  it("rebuilds when a confirmed reuse changes no phase", () => {
    const rebuildMenu = vi.fn();
    const availability = new StackStopMenuAvailability(rebuildMenu);

    availability.stackChanged("idle");
    expect(rebuildMenu).toHaveBeenCalledOnce();
    availability.reuseConfirmed();
    expect(rebuildMenu).toHaveBeenCalledTimes(2);
  });
});
