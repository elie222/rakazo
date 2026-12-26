import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { RakazoDesktop, RakazoSetup } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";

function runPreload(
  file: string,
  ipc: { invoke?: unknown; on?: unknown; off?: unknown; sendSync?: unknown } = {},
  platform = "linux",
  argv: string[] = [],
  env: Record<string, string> = {},
  page?: EventTarget,
) {
  const invoke =
    (ipc.invoke as ReturnType<typeof vi.fn>) ?? vi.fn(async (channel: string) => ({ channel }));
  const on = (ipc.on as ReturnType<typeof vi.fn>) ?? vi.fn();
  const off = (ipc.off as ReturnType<typeof vi.fn>) ?? vi.fn();
  const sendSync = (ipc.sendSync as ReturnType<typeof vi.fn>) ?? vi.fn(() => null);
  const exposeInMainWorld = vi.fn();
  const pageListeners = new Map<string, (event: { button: number }) => void>();
  const history = { back: vi.fn(), forward: vi.fn() };
  const source = readFileSync(path.join(import.meta.dirname, file), "utf8");
  // Like Electron, copy the function into another world without access to preload closures.
  const executeInMainWorld = ({ func, args }: { func: () => void; args: unknown[] }) =>
    vm.runInNewContext(`(${func.toString()})(...args)`, {
      window: page,
      args,
      CustomEvent,
      Event,
      queueMicrotask,
    });

  vm.runInNewContext(source, {
    process: { platform, argv, env },
    history,
    crypto,
    Event,
    window: page ?? {
      addEventListener: (type: string, listener: (event: { button: number }) => void) =>
        pageListeners.set(type, listener),
    },
    require(moduleName: string) {
      if (moduleName !== "electron") throw new Error(`Unexpected preload import: ${moduleName}`);
      return {
        contextBridge: { exposeInMainWorld, executeInMainWorld },
        ipcRenderer: { invoke, on, off, sendSync },
      };
    },
  });

  return { invoke, on, off, sendSync, exposeInMainWorld, pageListeners, history };
}

describe("menu bar chat preload", () => {
  function fixture(platform = "darwin", argv = ["--rakazo-mini-chat"], protocol = "https:") {
    const browser = vi.fn();
    class NativeNotification {
      static permission = "granted";
      static requestPermission = vi.fn();
      onclose: (() => void) | null = null;
      onclick: (() => void) | null = null;
      constructor(title: string, options: Record<string, unknown>) {
        browser(title, options);
      }
      close() {}
    }
    const getItem = vi.fn<(_: string) => string | null>(() => null);
    const page = Object.assign(new EventTarget(), {
      Notification: NativeNotification,
      localStorage: { getItem },
      location: { protocol },
    });
    const on = vi.fn<(name: string, fn: (_: unknown, value: boolean) => void) => void>();
    const sendSync = vi.fn(() => true);
    const { invoke, exposeInMainWorld } = runPreload(
      "preload.cjs",
      { on, sendSync },
      platform,
      argv,
      {},
      page,
    );
    const ready = on.mock.calls.find(([name]) => name === "desktop.miniChat.ready")?.[1];
    return {
      page,
      ready,
      invoke,
      sendSync,
      getItem,
      browser,
      NativeNotification,
      exposeInMainWorld,
    };
  }

  it.each([
    ["linux", ["--rakazo-mini-chat"], "https:"],
    ["darwin", [], "https:"],
    ["darwin", ["--rakazo-mini-chat"], "file:"],
  ] as const)("leaves %s %j %s unmodified", (platform, argv, protocol) => {
    const { ready, invoke, page } = fixture(platform, [...argv], protocol);
    page.dispatchEvent(new Event("DOMContentLoaded"));
    expect(ready).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reports only the selected Space on first load, same-page switches, storage changes and clear", () => {
    const { page, getItem, invoke, exposeInMainWorld } = fixture(
      "darwin",
      ["--rakazo-mini-chat"],
      "http:",
    );
    expect(exposeInMainWorld.mock.calls[0]?.[1]).not.toHaveProperty("miniChat");
    page.dispatchEvent(new Event("DOMContentLoaded"));
    getItem.mockReturnValue("space-a");
    page.dispatchEvent(new Event("rakazo:space-selected"));
    const storage = (key: string | null) =>
      page.dispatchEvent(Object.assign(new Event("storage"), { key }));
    storage("unrelated");
    getItem.mockReturnValue("space-b");
    storage("rakazo:space-id");
    getItem.mockReturnValue(null);
    storage(null);
    expect(getItem.mock.calls.map(([key]) => key)).toEqual(Array(4).fill("rakazo:space-id"));
    expect(invoke.mock.calls).toEqual(
      [null, "space-a", "space-b", null].map((id) => ["desktop.miniChat.space", id]),
    );
  });

  it("replaces only accepted replies, releases their listener and restores the original constructor", async () => {
    const { page, NativeNotification, ready, browser, sendSync } = fixture();
    const reply = { silent: true, tag: "thread-a:completion", body: "Ready" };
    expect(page.Notification).toBe(NativeNotification);
    ready!({}, true);
    ready!({}, true);
    expect(page.Notification.permission).toBe("granted");
    expect(page.Notification.requestPermission).toBe(NativeNotification.requestPermission);
    const notice = new page.Notification("Scout", reply);
    const onclose = vi.fn();
    notice.onclose = onclose;
    notice.onclick = vi.fn();
    await Promise.resolve();
    expect(sendSync).toHaveBeenCalledWith("desktop.miniChat.alert", reply.tag, reply.body, "Scout");
    expect(browser).not.toHaveBeenCalled();
    expect(notice.onclick).toBeNull();
    expect(notice.onclose).toBeNull();
    notice.close();
    expect(onclose).toHaveBeenCalledOnce();
    ready!({}, false);
    expect(page.Notification).toBe(NativeNotification);
    new page.Notification("Scout", reply);
    expect(browser).toHaveBeenCalledOnce();
    expect(sendSync).toHaveBeenCalledOnce();
  });

  it("leaves calls, attention alerts and unsuccessful handoffs with the browser", () => {
    const { page, ready, browser, sendSync, NativeNotification } = fixture();
    ready!({}, true);
    const reply = { tag: "thread-b", silent: true, body: "Ready" };
    const options = [
      ...["call:1", "thread-b:ask", "thread-b:takeover", "thread-b:help", "thread-b:failure"].map(
        (tag) => ({ ...reply, tag }),
      ),
      { ...reply, silent: false },
      { ...reply, requireInteraction: true },
      { ...reply, tag: "" },
    ];
    for (const value of options) new page.Notification("Scout", value);
    NativeNotification.permission = "denied";
    new page.Notification("Scout", reply);
    expect(sendSync).not.toHaveBeenCalled();
    NativeNotification.permission = "granted";
    sendSync.mockReturnValueOnce(false).mockImplementationOnce(() => {
      throw new Error("closed");
    });
    expect(new page.Notification("Scout", reply)).toBeInstanceOf(NativeNotification);
    expect(new page.Notification("Scout", reply)).toBeInstanceOf(NativeNotification);
    expect(sendSync).toHaveBeenCalledTimes(2);
    expect(browser).toHaveBeenCalledTimes(options.length + 3);
  });
});

describe("desktop preload bridge", () => {
  it.each(["win32", "darwin", "linux"])(
    "advertises native framing on non-macOS platforms (%s)",
    (platform) => {
      const { exposeInMainWorld } = runPreload("preload.cjs", {}, platform);
      const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
      expect(bridge.nativeWindowFrame).toBe(platform !== "darwin");
    },
  );

  it("exposes the scoped desktop bridges", async () => {
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs", {}, "linux", [
      "--rakazo-sso-browser",
    ]);

    expect(exposeInMainWorld).toHaveBeenCalledTimes(1);
    const [globalName, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    expect(globalName).toBe("rakazoDesktop");
    expect(bridge.platform).toBe("linux");
    expect(Object.keys(bridge).sort()).toEqual([
      "appIcon",
      "appearance",
      "badge",
      "bots",
      "clipboard",
      "computer",
      "device",
      "locale",
      "mcpBrowser",
      "menu",
      "monitoring",
      "nativeWindowFrame",
      "oauth",
      "openCheckout",
      "passkeys",
      "phoneAccess",
      "platform",
      "pointAskSettings",
      "server",
      "settings",
      "sso",
      "update",
      "window",
    ]);
    expect(Object.keys(bridge.window).sort()).toEqual([
      "close",
      "minimize",
      "state",
      "toggleMaximize",
    ]);
    expect(Object.keys(bridge.update).sort()).toEqual([
      "check",
      "download",
      "install",
      "onChange",
      "state",
    ]);

    await bridge.appIcon!.get();
    await bridge.appIcon!.set("cap");
    expect(invoke).toHaveBeenCalledWith("desktop.appIcon.set", "cap");
    await bridge.appearance!.set("dark");
    expect(invoke).toHaveBeenCalledWith("desktop.appearance.set", "dark");

    expect(Object.keys(bridge.badge!)).toEqual(["set"]);
    await bridge.badge!.set(7);
    expect(invoke).toHaveBeenCalledWith("desktop.badge.set", 7);

    expect(Object.keys(bridge.clipboard!)).toEqual(["writeText"]);
    await bridge.clipboard!.writeText("example");
    expect(invoke).toHaveBeenCalledWith("desktop.clipboard.write", "example");

    await bridge.device?.state();
    await bridge.device?.setAllowed(true);
    expect(invoke).toHaveBeenCalledWith("desktop.device.setAllowed", true);
    await bridge.device?.setBrowserEgress?.("bot-example", ["www.example.com"]);
    expect(invoke).toHaveBeenCalledWith("desktop.device.setBrowserEgress", "bot-example", [
      "www.example.com",
    ]);
    await bridge.locale?.set("es-CL");
    expect(invoke).toHaveBeenCalledWith("desktop.locale.set", "es-CL");
    await bridge.oauth.open?.("https://provider.example.com/authorize");
    await bridge.oauth.cancel?.("https://provider.example.com/authorize");
    await bridge.sso?.prepare();
    await bridge.sso?.open("https://provider.example.com/authorize", "nonce_1");
    await bridge.sso?.cancel("nonce_1");
    await bridge.monitoring?.enabled();
    await bridge.passkeys?.rpIds();
    await bridge.window.close();
    await bridge.window.minimize();
    await bridge.window.toggleMaximize();
    await bridge.window.state();
    await bridge.update.state();
    await bridge.update.check();
    await bridge.update.download();
    await bridge.update.install();
    await bridge.server!.change();
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      "desktop.appIcon.get",
      "desktop.appIcon.set",
      "desktop.appearance.set",
      "desktop.badge.set",
      "desktop.clipboard.write",
      "desktop.device.state",
      "desktop.device.setAllowed",
      "desktop.device.setBrowserEgress",
      "desktop.locale.set",
      "desktop.oauth.open",
      "desktop.oauth.cancel",
      "desktop.sso.prepare",
      "desktop.sso.open",
      "desktop.sso.cancel",
      "desktop.monitoring.enabled",
      "desktop.passkeys.rpIds",
      "desktop.window.close",
      "desktop.window.minimize",
      "desktop.window.toggleMaximize",
      "desktop.window.state",
      "desktop.update.state",
      "desktop.update.check",
      "desktop.update.download",
      "desktop.update.install",
      "desktop.server.change",
    ]);
  });

  it("forwards captured MCP codes without leaking the IPC event to the renderer", async () => {
    const listeners = new Map<string, (event: unknown, callback: unknown) => void>();
    const on = vi.fn((channel: string, handler: (event: unknown, callback: unknown) => void) => {
      listeners.set(channel, handler);
    });
    const off = vi.fn();
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs", { on, off });
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    const browser = bridge.mcpBrowser!;

    await browser.clear("clx123abc");
    expect(invoke).toHaveBeenCalledWith("desktop.mcpBrowser.clear", "clx123abc");

    const received: unknown[] = [];
    const unsubscribe = browser.onOAuthCallback((callback) => received.push(callback));
    expect(on).toHaveBeenCalledWith("desktop.mcpBrowser.callback", expect.any(Function));
    listeners.get("desktop.mcpBrowser.callback")?.(
      { sender: "ipc-event" },
      { serverId: "clx123abc", code: "mcp_123", state: "s" },
    );
    expect(received).toEqual([{ serverId: "clx123abc", code: "mcp_123", state: "s" }]);

    unsubscribe();
    expect(off).toHaveBeenCalledWith("desktop.mcpBrowser.callback", expect.any(Function));
  });

  it("forwards captured codes without leaking the IPC event to the renderer", () => {
    const listeners = new Map<string, (event: unknown, callback: unknown) => void>();
    const on = vi.fn((channel: string, handler: (event: unknown, callback: unknown) => void) => {
      listeners.set(channel, handler);
    });
    const off = vi.fn();
    const { exposeInMainWorld } = runPreload("preload.cjs", { on, off });

    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    const received: unknown[] = [];
    const unsubscribe = bridge.oauth.onCallback((callback) => received.push(callback));

    expect(on).toHaveBeenCalledWith("desktop.oauth.callback", expect.any(Function));
    listeners.get("desktop.oauth.callback")?.(
      { sender: "ipc-event" },
      { code: "ac_123", state: "verifier_456" },
    );
    expect(received).toEqual([{ code: "ac_123", state: "verifier_456" }]);

    unsubscribe();
    expect(off).toHaveBeenCalledWith("desktop.oauth.callback", expect.any(Function));
  });

  it("delivers Settings signals before and after the page subscribes without passing the IPC event", () => {
    const on = vi.fn<(channel: string, handler: (event: unknown) => void) => void>();
    const { exposeInMainWorld } = runPreload("preload.cjs", { on });
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    const signal = on.mock.calls.find(([channel]) => channel === "desktop.settings.open")![1];

    signal({ sender: "ipc-event" });
    const opened = vi.fn();
    const unsubscribe = bridge.settings!.onOpen(opened);
    expect(opened.mock.calls).toEqual([[]]);

    signal({ sender: "ipc-event" });
    expect(opened.mock.calls).toEqual([[], []]);
    unsubscribe();
    signal({ sender: "ipc-event" });
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it("forwards menu commands without leaking the IPC event", () => {
    const listeners = new Map<string, (event: unknown, command: unknown) => void>();
    const on = vi.fn((channel: string, handler: (event: unknown, command: unknown) => void) => {
      listeners.set(channel, handler);
    });
    const off = vi.fn();
    const { exposeInMainWorld } = runPreload("preload.cjs", { on, off });
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];

    const received: unknown[] = [];
    const unsubscribe = bridge.menu!.onCommand((command) => received.push(command));

    expect(on).toHaveBeenCalledWith("desktop.menu.command", expect.any(Function));
    listeners.get("desktop.menu.command")?.({ sender: "ipc" }, "search");
    expect(received).toEqual(["search"]);

    unsubscribe();
    expect(off).toHaveBeenCalledWith("desktop.menu.command", expect.any(Function));
  });

  it.each([
    ["darwin", [], false],
    ["darwin", ["--rakazo-desktop-push"], true],
    ["win32", ["--rakazo-desktop-push"], false],
    ["linux", ["--rakazo-desktop-push"], false],
  ] as const)("offers push only on opted-in macOS builds (%s, %j)", (platform, args, enabled) => {
    const { exposeInMainWorld } = runPreload("preload.cjs", {}, platform, [...args]);
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    expect(Boolean(bridge.push)).toBe(enabled);
  });

  it.each(["win32", "linux"])("offers system speech only on macOS (%s)", (platform) => {
    const { exposeInMainWorld } = runPreload("preload.cjs", {}, platform);
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    expect(bridge.speech).toBeUndefined();
  });

  it("offers installing pages as apps only to a window main started for it", async () => {
    const plain = runPreload("preload.cjs", {}, "darwin");
    expect((plain.exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop])[1].pageApps).toBe(
      undefined,
    );
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs", {}, "darwin", [
      "--rakazo-page-apps",
    ]);
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    await bridge.pageApps!.open("app-1");
    expect(invoke).toHaveBeenCalledWith("desktop.pageApps.open", "app-1");
  });

  it("offers browser single sign-on only to a window main started where rakazo:// returns reach it", async () => {
    const plain = runPreload("preload.cjs");
    expect((plain.exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop])[1].sso).toBe(
      undefined,
    );
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs", {}, "linux", [
      "--rakazo-sso-browser",
    ]);
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    await bridge.sso!.prepare();
    await bridge.sso!.open("https://provider.example.com/authorize", "nonce_1");
    expect(invoke.mock.calls).toEqual([
      ["desktop.sso.prepare"],
      ["desktop.sso.open", "https://provider.example.com/authorize", "nonce_1"],
    ]);
  });

  it("bridges macOS system speech without leaking the IPC event", async () => {
    const listeners = new Map<string, (event: unknown, payload: unknown) => void>();
    const on = vi.fn((channel: string, handler: (event: unknown, payload: unknown) => void) => {
      listeners.set(channel, handler);
    });
    const off = vi.fn();
    const { invoke, exposeInMainWorld } = runPreload("preload.cjs", { on, off }, "darwin");
    const [, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoDesktop];
    const speech = bridge.speech!;

    await speech.start("es-CL", 3);
    await speech.stop(3);
    await speech.abort(3);
    expect(invoke.mock.calls).toEqual([
      ["desktop.speech.start", "es-CL", 3],
      ["desktop.speech.stop", 3],
      ["desktop.speech.abort", 3],
    ]);

    const received: unknown[] = [];
    const unsubscribe = speech.onEvent((event) => received.push(event));
    expect(on).toHaveBeenCalledWith("desktop.speech.event", expect.any(Function));
    listeners.get("desktop.speech.event")?.({ sender: "ipc-event" }, { session: 3, type: "end" });
    expect(received).toEqual([{ session: 3, type: "end" }]);
    unsubscribe();
    expect(off).toHaveBeenCalledWith("desktop.speech.event", expect.any(Function));
  });
});

describe("mouse side buttons", () => {
  it("step through history on macOS, where no app command reports them", () => {
    const { pageListeners, history } = runPreload("preload.cjs", {}, "darwin");
    const mouseup = pageListeners.get("mouseup")!;
    mouseup({ button: 3 });
    expect(history.back).toHaveBeenCalledTimes(1);
    mouseup({ button: 4 });
    expect(history.forward).toHaveBeenCalledTimes(1);
    mouseup({ button: 1 });
    expect(history.back).toHaveBeenCalledTimes(1);
    expect(history.forward).toHaveBeenCalledTimes(1);
  });

  it("are left to the main process elsewhere", () => {
    expect(runPreload("preload.cjs", {}, "win32").pageListeners.size).toBe(0);
  });
});

describe("setup preload bridge", () => {
  it("offers This computer everywhere but a Snap", () => {
    const bridgeFor = (env: Record<string, string>) =>
      runPreload("setup-preload.cjs", {}, "linux", [], env).exposeInMainWorld.mock
        .calls[0]?.[1] as RakazoSetup;
    expect(bridgeFor({}).thisComputer).toBe(true);
    expect(bridgeFor({ SNAP: "/snap/rakazo/1" }).thisComputer).toBe(false);
  });

  it("exposes only the first-run setup operations", async () => {
    const { invoke, on, exposeInMainWorld } = runPreload("setup-preload.cjs");

    expect(exposeInMainWorld).toHaveBeenCalledTimes(1);
    const [globalName, bridge] = exposeInMainWorld.mock.calls[0] as [string, RakazoSetup];
    expect(globalName).toBe("rakazoSetup");
    expect(bridge.platform).toBe("linux");
    expect(Object.keys(bridge).sort()).toEqual([
      "locale",
      "openLink",
      "platform",
      "quit",
      "save",
      "stack",
      "state",
      "test",
      "thisComputer",
    ]);
    expect(Object.keys(bridge.stack).sort()).toEqual(["onChange", "start", "state"]);

    await bridge.state();
    await bridge.test("http://127.0.0.1:5173");
    await bridge.save({ mode: "new", serverUrl: "http://127.0.0.1:5173" });
    await bridge.quit();
    await bridge.openLink("docker-download");
    await bridge.stack.state();
    await bridge.stack.start();
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      "desktop.setup.state",
      "desktop.setup.test",
      "desktop.setup.save",
      "desktop.setup.quit",
      "desktop.setup.openLink",
      "desktop.setup.stack.state",
      "desktop.setup.stack.start",
    ]);
    expect(invoke).toHaveBeenCalledWith("desktop.setup.openLink", "docker-download");

    const listener = vi.fn();
    bridge.stack.onChange(listener);
    const [channel, handler] = on.mock.calls.at(-1) as [string, (...args: unknown[]) => void];
    expect(channel).toBe("desktop.setup.stack.changed");
    handler({}, { phase: "pulling" });
    expect(listener).toHaveBeenCalledWith({ phase: "pulling" });
  });

  it("hands the page its language before the page runs, English when main refuses", () => {
    const locale = { lang: "es", dir: "ltr", messages: { Continue: "Continuar" } };
    const sendSync = vi.fn(() => locale);
    const [, bridge] = runPreload("setup-preload.cjs", { sendSync }).exposeInMainWorld.mock
      .calls[0] as [string, RakazoSetup];
    expect(sendSync).toHaveBeenCalledWith("desktop.setup.locale");
    expect(bridge.locale).toEqual(locale);

    const [, refused] = runPreload("setup-preload.cjs").exposeInMainWorld.mock.calls[0] as [
      string,
      RakazoSetup,
    ];
    expect(refused.locale).toEqual({ lang: "en", dir: "ltr", messages: {} });
  });
});
