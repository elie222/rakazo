import type { DesktopSetup } from "@rakazo/contracts";
import type { Session } from "electron";
import { describe, expect, it, vi } from "vitest";
import { installServerHeaders } from "./server-request-headers.js";

const setup: DesktopSetup = {
  mode: "existing",
  serverUrl: "https://server.example:8443",
  headers: { "X-Access-Token": "fake-secret" },
};

function hook(config: DesktopSetup | null = setup) {
  const register = vi.fn();
  installServerHeaders(
    { webRequest: { onBeforeSendHeaders: register } } as unknown as Session,
    config,
    7,
  );
  return register;
}

describe("server header hook", () => {
  it("marks only app RPCs and native verification on the configured Mac origin", () => {
    const register = vi.fn();
    const remove = installServerHeaders(
      { webRequest: { onBeforeSendHeaders: register } } as unknown as Session,
      null,
      7,
      undefined,
      setup.serverUrl,
    );
    const send = (url: string, frame?: string, origin?: string) => {
      const callback = vi.fn();
      register.mock.calls[0]![0](
        {
          method: "POST",
          url,
          webContentsId: frame ? 7 : -1,
          frame: frame ? { url: frame } : undefined,
          requestHeaders: {
            "Sec-Rakazo-Native-Device": "1",
            ...(origin ? { Origin: origin } : {}),
          },
        },
        callback,
      );
      return callback.mock.calls[0]![0].requestHeaders;
    };
    const url = `${setup.serverUrl}/rpc/threads/send`;
    expect(send(url, setup.serverUrl)).toEqual({ "sec-rakazo-native-device": "1" });
    expect(send(url, undefined, setup.serverUrl)).toHaveProperty("sec-rakazo-native-device", "1");
    expect(send(url, "https://other.example")).toEqual({});
    expect(send("https://other.example/rpc/threads/send", setup.serverUrl)).toEqual({});
    expect(send(url)).toEqual({});
    const pending = `${setup.serverUrl}/rpc/threads/nativeCalendarPending`;
    expect(send(pending)).toEqual({ "sec-rakazo-native-device": "1" });
    remove?.();
    expect(send(pending)).toEqual({});
  });

  it("does not register without configured headers", () => {
    expect(hook(null)).not.toHaveBeenCalled();
    expect(hook({ ...setup, headers: {} })).not.toHaveBeenCalled();
    expect(hook({ mode: "existing", serverUrl: setup.serverUrl })).not.toHaveBeenCalled();
  });

  it("retains only explicit native access headers after the last window closes", () => {
    const register = vi.fn();
    const session = { webRequest: { onBeforeSendHeaders: register } } as unknown as Session;
    const close = installServerHeaders(session, setup, 7, undefined, setup.serverUrl);
    const stop = installServerHeaders(session, setup, Symbol("mini-chat"));
    expect(register).toHaveBeenCalledOnce();
    close?.();

    function send(id: number | undefined, token?: string, origin = setup.serverUrl) {
      const callback = vi.fn();
      register.mock.calls[0]![0](
        {
          method: "POST",
          url: `${origin}/rpc/me`,
          webContentsId: id,
          requestHeaders: { Origin: setup.serverUrl, ...(token && { "x-access-token": token }) },
        },
        callback,
      );
      return callback.mock.calls[0]![0].requestHeaders;
    }

    const plain = { Origin: setup.serverUrl };
    for (const id of [-1, undefined]) {
      expect(send(id, "fake-secret")).toEqual({ ...plain, "x-access-token": "fake-secret" });
      expect(send(id)).toEqual(plain);
      expect(send(id, "stale")).toEqual(plain);
      expect(send(id, "fake-secret", "https://server.example")).toEqual(plain);
    }
    expect(send(7, "fake-secret")).toEqual(plain);
    stop?.();
    expect(send(-1, "fake-secret")).toEqual(plain);
  });

  it("preserves browser language in a window without the other server's override", () => {
    const register = vi.fn();
    const session = { webRequest: { onBeforeSendHeaders: register } } as unknown as Session;
    const url = "https://other.example";
    installServerHeaders(session, { mode: "existing", serverUrl: url }, 8);
    installServerHeaders(session, { ...setup, headers: { "Accept-Language": "en" } }, 7);
    const handler = register.mock.calls.at(-1)![0];
    const send = (language: string) => {
      const callback = vi.fn();
      handler({ webContentsId: 8, url, requestHeaders: { "accept-language": language } }, callback);
      return callback.mock.calls[0]![0].requestHeaders;
    };
    expect(send("fr")).toEqual({ "accept-language": "fr" });
    expect(send("en")).toEqual({ "accept-language": "en" });
  });

  it("keeps credentials bound to the window and origin in a shared legacy session", () => {
    const register = vi.fn();
    const session = { webRequest: { onBeforeSendHeaders: register } } as unknown as Session;
    const other = {
      ...setup,
      serverUrl: "https://other.example",
      headers: { "X-Access-Token": "other" },
    };
    const closeFirst = installServerHeaders(session, setup, 7);
    const closeSecond = installServerHeaders(session, other, 8);
    function send(webContentsId: number, url: string, credential = "inherited") {
      const callback = vi.fn();
      const handler = register.mock.calls.at(-1)?.[0];
      if (typeof handler !== "function") throw new Error("Missing header hook");
      handler({ webContentsId, url, requestHeaders: { "x-access-token": credential } }, callback);
      return callback.mock.calls[0]![0].requestHeaders;
    }
    expect(send(7, setup.serverUrl)).toEqual(setup.headers);
    expect(send(8, other.serverUrl)).toEqual(other.headers);
    expect(send(8, setup.serverUrl)).toEqual({});
    expect(send(7, other.serverUrl)).toEqual({});
    const native = send(-1, setup.serverUrl, "fake-secret");
    expect(native).toEqual({ "x-access-token": "fake-secret" });
    expect(send(-1, other.serverUrl, native["x-access-token"])).toEqual({});
    expect(send(-1, other.serverUrl, "other")).toEqual({ "x-access-token": "other" });
    closeFirst?.();
    expect(send(7, setup.serverUrl)).toEqual({});
    expect(send(8, other.serverUrl)).toEqual(other.headers);
    closeSecond?.();
    expect(send(-1, "https://redirect.example", "other")).toEqual({});
    expect(send(-1, setup.serverUrl, "fake-secret")).toEqual({});
  });

  it("scopes each request and redirected request to the exact origin and app", () => {
    const handler = hook().mock.calls[0]![0];
    const send = (url: string, webContentsId = 7, frameUrl = setup.serverUrl) => {
      const callback = vi.fn();
      handler(
        {
          url,
          webContentsId,
          frame: { url: frameUrl },
          requestHeaders: { "x-access-token": "inherited-secret", Accept: "*/*" },
        },
        callback,
      );
      return callback.mock.calls[0]![0].requestHeaders;
    };
    expect(send("https://server.example:8443/rpc/me")).toEqual({
      Accept: "*/*",
      "X-Access-Token": "fake-secret",
    });
    expect(send("wss://server.example:8443/screen")).toHaveProperty("X-Access-Token");
    const nativeCallback = vi.fn();
    handler({ url: setup.serverUrl, webContentsId: -1, requestHeaders: {} }, nativeCallback);
    expect(nativeCallback.mock.calls[0]![0].requestHeaders).toEqual({});
    for (const url of [
      "https://server.example/rpc",
      "http://server.example:8443/rpc",
      "https://server.example.evil:8443/rpc",
      "https://other.example/rpc",
      "devtools://devtools/",
      "chrome-extension://example/",
    ])
      expect(send(url)).toEqual({ Accept: "*/*" });
    expect(send("https://server.example:8443/rpc", 8)).toEqual({ Accept: "*/*" });
    for (const frame of ["devtools://devtools/", "chrome-extension://example/"]) {
      expect(send("https://server.example:8443/rpc", 7, frame)).toEqual({ Accept: "*/*" });
    }
  });
});
