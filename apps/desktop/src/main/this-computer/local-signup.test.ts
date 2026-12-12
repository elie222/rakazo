import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@rakazo/core/node/local-signup";
import type { Session } from "electron";
import { expect, it, vi } from "vitest";
import { installServerHeaders } from "../setup/server-request-headers.js";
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
