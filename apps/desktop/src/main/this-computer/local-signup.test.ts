import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@rakazo/core/node/local-signup";
import type { Session } from "electron";
import { expect, it, vi } from "vitest";
import { installServerHeaders } from "../setup/server-request-headers.js";
import { forwardedRendererRequestInit } from "../windows/renderer-assets.js";
import { prepareLocalSignup } from "./local-signup.js";

it.each([true, false])(
  "scopes signup to the managed window in a shared profile (managed first: %s)",
  async (managedFirst) => {
    const register = vi.fn();
    const remove = vi.fn();
    const session = {
      cookies: { remove },
      webRequest: { onBeforeSendHeaders: register },
    } as unknown as Session;
    const local = "http://127.0.0.1:5173";
    const other = "http://127.0.0.1:5174";
    const token = "ab".repeat(32);
    for (const managed of [managedFirst, !managedFirst]) {
      const signup = await prepareLocalSignup(session, local, managed ? token : null);
      installServerHeaders(
        session,
        managed
          ? { mode: "new", serverUrl: local }
          : { mode: "existing", serverUrl: other, headers: { "X-Proxy": "example" } },
        managed ? 1 : 2,
        signup,
      );
    }
    expect(remove).toHaveBeenCalledWith(`${local}/api/auth`, LOCAL_SIGNUP_COOKIE);
    function send(
      webContentsId: number,
      url: string,
      cookie = "session=example",
      initiator = local,
    ) {
      const callback = vi.fn();
      register.mock.calls.at(-1)![0](
        { webContentsId, url, frame: { url: initiator }, requestHeaders: { Cookie: cookie } },
        callback,
      );
      return callback.mock.calls[0]![0].requestHeaders.Cookie;
    }
    const signed = send(1, `${local}/api/auth/sign-up`);
    expect(signed).toBe(`session=example; ${LOCAL_SIGNUP_COOKIE}=${localSignupKey(token)}`);
    expect(send(1, `${local}/api/auth/sign-up`, signed, other)).toBe("session=example");
    expect(send(1, `${other}/api/auth/sign-up`, signed)).toBe("session=example");
    expect(send(1, `${local}/api/auth-other`, signed)).toBe("session=example");
    expect(send(2, `${local}/api/auth/sign-up`, signed)).toBe("session=example");
    expect(send(2, `${other}/api/auth/sign-up`)).toBe("session=example");
  },
);

it("admits a packaged sign-up only for forwarded app POSTs and capabilities GETs while its window is open", () => {
  const register = vi.fn();
  const session = { webRequest: { onBeforeSendHeaders: register } } as unknown as Session;
  const origin = "http://127.0.0.1:5173";
  const other = "http://127.0.0.1:5174";
  const url = `${origin}/api/auth/sign-up/email`;
  const capabilities = `${origin}/api/auth/capabilities`;
  const close = installServerHeaders(session, { mode: "new", serverUrl: origin }, 1, {
    origin,
    key: "test-key",
  });
  installServerHeaders(
    session,
    { mode: "existing", serverUrl: other, headers: { "X-Gate": "example" } },
    2,
  );
  function forward(from: string, destination = url, method = "POST", source = url) {
    const request = new Request(source, { method, referrer: `${from}/app` });
    const init = forwardedRendererRequestInit(request, origin);
    const callback = vi.fn();
    register.mock.calls.at(-1)![0](
      {
        url: destination,
        method,
        webContentsId: -1,
        requestHeaders: Object.fromEntries(new Headers(init.headers)),
      },
      callback,
    );
    return callback.mock.calls[0]![0].requestHeaders.Cookie;
  }
  expect(forward(origin)).toBe(`${LOCAL_SIGNUP_COOKIE}=test-key`);
  expect(forward(other)).toBeUndefined();
  expect(forward(origin, url.replace(origin, other))).toBeUndefined();
  expect(forward(origin, url, "GET")).toBeUndefined();
  expect(forward(origin, capabilities, "GET", capabilities)).toBe(
    `${LOCAL_SIGNUP_COOKIE}=test-key`,
  );
  expect(forward(other, capabilities, "GET", capabilities)).toBeUndefined();
  expect(forward(origin, capabilities.replace(origin, other), "GET", capabilities)).toBeUndefined();
  close?.();
  expect(forward(origin)).toBeUndefined();
  expect(forward(origin, capabilities, "GET", capabilities)).toBeUndefined();
});
