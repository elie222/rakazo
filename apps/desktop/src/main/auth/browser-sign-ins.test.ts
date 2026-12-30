import { EventEmitter } from "node:events";
import type { DesktopSetup } from "@rakazo/contracts";
import type { App, BrowserWindow, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  netFetch: vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(),
}));

vi.mock("electron", () => ({
  BrowserWindow: {
    fromWebContents: () => null,
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      hoisted.handlers.set(channel, handler);
    },
  },
  net: {
    fetch: hoisted.netFetch,
  },
}));

import { appWindowTargets, desktop } from "../desktop-state.js";
import {
  commitServerWindow,
  openServerUrls,
  selectServerWindow,
  windowForServer,
} from "../windows/server-windows.js";
import { registerBrowserSignIns } from "./browser-sign-ins.js";

const SERVER_A: DesktopSetup = {
  mode: "existing",
  serverUrl: "https://a.example",
  headers: {
    "CF-Access-Client-Id": "id-a",
    "CF-Access-Client-Secret": "secret-a",
  },
};
const SERVER_B: DesktopSetup = {
  mode: "existing",
  serverUrl: "https://b.example",
  headers: {
    "CF-Access-Client-Id": "id-b",
    "CF-Access-Client-Secret": "secret-b",
  },
};
const SERVER_PLAIN: DesktopSetup = {
  mode: "existing",
  serverUrl: "https://plain.example",
};

function makeWindow(setup: DesktopSetup, alongside = false) {
  let destroyed = false;
  const send = vi.fn();
  const set = vi.fn(async () => undefined);
  const remove = vi.fn(async () => undefined);
  const get = vi.fn(async () => []);
  const mainFrame = { url: `${setup.serverUrl}/sign-in`, parent: null };
  const webContents = Object.assign(new EventEmitter(), {
    send,
    isDestroyed: () => destroyed,
    mainFrame,
    session: { cookies: { get, set, remove } },
  }) as unknown as WebContents & { send: typeof send };
  const events = new EventEmitter();
  const win = Object.assign(events, {
    webContents,
    isFocused: () => true,
    isVisible: () => true,
    isMinimized: () => false,
    hide: () => undefined,
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
      events.emit("closed");
    },
    focus: () => events.emit("focus"),
  }) as unknown as BrowserWindow;
  desktop.replacedAppWindow = alongside ? null : desktop.mainWindow;
  desktop.mainWindow = win;
  desktop.currentSetup = setup;
  desktop.currentTargetUrl = setup.serverUrl;
  appWindowTargets.set(win, setup.serverUrl);
  commitServerWindow(alongside, selectServerWindow, () => undefined);
  const event = { sender: webContents, senderFrame: mainFrame };
  return { win, webContents, event, send, set };
}

beforeEach(() => {
  hoisted.handlers.clear();
  hoisted.netFetch.mockReset();
  hoisted.netFetch.mockResolvedValue(
    Response.json({
      setCookies: [
        "__Secure-better-auth.session_token=tok; Max-Age=60; Path=/; HttpOnly; Secure; SameSite=Lax",
      ],
    }),
  );
});

afterEach(() => {
  for (const url of openServerUrls()) windowForServer(url)?.destroy();
  desktop.mainWindow = null;
  desktop.replacedAppWindow = null;
  desktop.currentSetup = null;
  desktop.currentTargetUrl = null;
  desktop.savedServers = [];
});

describe("registerBrowserSignIns SSO exchange headers (#11383)", () => {
  function setup() {
    const app = new EventEmitter() as unknown as Pick<App, "on">;
    const { onSsoReturn } = registerBrowserSignIns(
      app,
      async () => undefined,
      () => undefined,
    );
    const prepare = hoisted.handlers.get("desktop.sso.prepare")!;
    const open = hoisted.handlers.get("desktop.sso.open")!;
    return { app, onSsoReturn, prepare, open };
  }

  it("sends the configured server custom headers with redirect: manual", async () => {
    const page = makeWindow(SERVER_A);
    const { onSsoReturn, prepare, open } = setup();
    const { nonce } = (await prepare(page.event)) as { nonce: string };
    await open(page.event, "https://idp.example/authorize?state=s1", nonce);

    await onSsoReturn({
      nonce,
      returnTo: `${SERVER_A.serverUrl}/app`,
      code: "code_1",
      error: null,
    });

    expect(hoisted.netFetch).toHaveBeenCalledTimes(1);
    const [url, init] = hoisted.netFetch.mock.calls[0]!;
    expect(url).toBe(`${SERVER_A.serverUrl}/api/auth/exact-sign-in/exchange`);
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("manual");
    const headers = new Headers(init?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("cf-access-client-id")).toBe("id-a");
    expect(headers.get("cf-access-client-secret")).toBe("secret-a");
    expect(page.send).toHaveBeenLastCalledWith("desktop.sso.complete", {
      nonce,
      signedIn: true,
      url: `${SERVER_A.serverUrl}/app`,
    });
  });

  it("uses the initiating window's setup even if another server is focused when the callback returns", async () => {
    const pageA = makeWindow(SERVER_A);
    const { onSsoReturn, prepare, open } = setup();
    const { nonce } = (await prepare(pageA.event)) as { nonce: string };
    await open(pageA.event, "https://idp.example/authorize?state=s1", nonce);

    makeWindow(SERVER_B, true);

    await onSsoReturn({
      nonce,
      returnTo: `${SERVER_A.serverUrl}/app`,
      code: "code_1",
      error: null,
    });

    const [url, init] = hoisted.netFetch.mock.calls[0]!;
    expect(url).toBe(`${SERVER_A.serverUrl}/api/auth/exact-sign-in/exchange`);
    const headers = new Headers(init?.headers);
    expect(headers.get("cf-access-client-id")).toBe("id-a");
    expect(headers.get("cf-access-client-secret")).toBe("secret-a");
  });

  it("does not leak another server's custom headers to an unconfigured origin", async () => {
    makeWindow(SERVER_A);
    const plain = makeWindow(SERVER_PLAIN, true);
    desktop.currentSetup = SERVER_A;
    const { onSsoReturn, prepare, open } = setup();
    const { nonce } = (await prepare(plain.event)) as { nonce: string };
    await open(plain.event, "https://idp.example/authorize?state=s1", nonce);

    await onSsoReturn({
      nonce,
      returnTo: `${SERVER_PLAIN.serverUrl}/app`,
      code: "code_1",
      error: null,
    });

    const [url, init] = hoisted.netFetch.mock.calls[0]!;
    expect(url).toBe(`${SERVER_PLAIN.serverUrl}/api/auth/exact-sign-in/exchange`);
    const headers = new Headers(init?.headers);
    expect(headers.get("cf-access-client-id")).toBeNull();
    expect(headers.get("cf-access-client-secret")).toBeNull();
  });

  it("treats a proxy redirect as a failed exchange without following it", async () => {
    hoisted.netFetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "https://team.cloudflareaccess.com/login" },
      }),
    );
    const page = makeWindow(SERVER_A);
    const { onSsoReturn, prepare, open } = setup();
    const { nonce } = (await prepare(page.event)) as { nonce: string };
    await open(page.event, "https://idp.example/authorize?state=s1", nonce);

    await onSsoReturn({
      nonce,
      returnTo: `${SERVER_A.serverUrl}/app`,
      code: "code_1",
      error: null,
    });

    expect(hoisted.netFetch.mock.calls[0]![1]?.redirect).toBe("manual");
    expect(page.send).toHaveBeenLastCalledWith("desktop.sso.complete", {
      nonce,
      signedIn: false,
      url: `${SERVER_A.serverUrl}/app?error=INVALID_SIGN_IN_CODE`,
    });
  });
});
