import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { ClientError } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import type { WebContents } from "electron";
import type { Mock } from "vitest";
import { describe, expect, it, vi } from "vitest";
import type { IpcCaller } from "../ipc/ipc.js";
import type { ParsedSsoLink } from "../windows/deep-link.js";
import type { SessionExchange } from "./sso-browser.js";
import { cookieChangeFrom, createSsoHandlers, sessionExchange } from "./sso-browser.js";

const ORIGIN = "https://rakazo.example";
const RETURN = `${ORIGIN}/app`;
const AUTHORIZATION = "https://idp.example.com/authorize?state=s1&client_id=c";
const STATE_CLEARED =
  "__Secure-better-auth.state=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax";
const SESSION_COOKIE =
  "__Secure-better-auth.session_token=tok%2Een%3Dsig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax";
const ACCOUNT_COOKIE =
  "__Secure-better-auth.session_token_account-U1=acc%2En%3Dsig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax";
const SIGNED_IN = [STATE_CLEARED, SESSION_COOKIE, ACCOUNT_COOKIE];

type Handlers = ReturnType<typeof createSsoHandlers>;
type Page = ReturnType<typeof fakePage>;

function fakePage(url = `${ORIGIN}/sign-in`) {
  const get = vi.fn<() => Promise<Record<string, unknown>[]>>(async () => []);
  const set = vi.fn<(cookie: Record<string, unknown>) => Promise<void>>(async () => undefined);
  const remove = vi.fn<(url: string, name: string) => Promise<void>>(async () => undefined);
  const send = vi.fn();
  const isDestroyed = vi.fn(() => false);
  const webContents = Object.assign(new EventEmitter(), {
    send,
    isDestroyed,
    session: { cookies: { get, set, remove } },
  }) as unknown as WebContents & { send: typeof send };
  return {
    get,
    set,
    remove,
    send,
    isDestroyed,
    webContents,
    event: { sender: webContents, senderFrame: { url } } as unknown as IpcCaller,
  };
}

function link(nonce: string, extra: Partial<ParsedSsoLink> = {}): ParsedSsoLink {
  return { nonce, returnTo: RETURN, error: null, code: null, ...extra };
}

/** Handlers whose server swaps any code for the cookies a sign-in sets. */
function signedIn(server: Mock<SessionExchange> = vi.fn<SessionExchange>(async () => SIGNED_IN)) {
  return {
    exchange: server,
    handlers: createSsoHandlers(
      vi.fn(async () => undefined),
      server,
    ),
  };
}

/** Starts an attempt from the page, as the sign-in page does, and returns its nonce. */
async function prepareAndOpen(handlers: Handlers, page: Page): Promise<string> {
  const { nonce } = await handlers.prepare(page.event);
  await handlers.open(page.event, AUTHORIZATION, nonce);
  return nonce;
}

describe("cookieChangeFrom", () => {
  it("keeps how the server scoped a cookie it sets", () => {
    expect(cookieChangeFrom(SESSION_COOKIE)).toEqual({
      set: {
        name: "__Secure-better-auth.session_token",
        value: "tok%2Een%3Dsig",
        domain: undefined,
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
        expirationDate: expect.any(Number),
      },
    });
    const cookie = cookieChangeFrom(SESSION_COOKIE);
    // Persistent, as the server set it: a session cookie would be gone when the app quits.
    expect(cookie && "set" in cookie ? cookie.set.expirationDate : undefined).toBeGreaterThan(
      Date.now() / 1000 + 604_000,
    );
  });

  it("reads the other scopes the server may use", () => {
    expect(
      cookieChangeFrom("better-auth.session_token=v; Path=/; HttpOnly; SameSite=None; Secure"),
    ).toMatchObject({
      set: { name: "better-auth.session_token", value: "v", sameSite: "no_restriction" },
    });
    expect(cookieChangeFrom("better-auth.session_token=v; SameSite=Strict")).toMatchObject({
      set: { sameSite: "strict" },
    });
    expect(
      cookieChangeFrom(
        "better-auth.session_token=v; Domain=rakazo.example; Expires=Fri, 01 Jan 2100 00:00:00 GMT",
      ),
    ).toMatchObject({
      set: { domain: "rakazo.example", secure: false, httpOnly: false, sameSite: "unspecified" },
    });
    expect(cookieChangeFrom("better-auth.session_token=v")).toMatchObject({
      set: {
        path: "/",
        secure: false,
        httpOnly: false,
        sameSite: "unspecified",
        expirationDate: undefined,
      },
    });
  });

  it("ends a cookie the server clears, as when it signs out an account", () => {
    expect(cookieChangeFrom(STATE_CLEARED)).toEqual({
      remove: { name: "__Secure-better-auth.state" },
    });
    expect(
      cookieChangeFrom("better-auth.session_token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT"),
    ).toEqual({ remove: { name: "better-auth.session_token" } });
  });

  it("ignores a line that names no cookie", () => {
    expect(cookieChangeFrom("")).toBeNull();
    expect(cookieChangeFrom("=v; Path=/")).toBeNull();
    expect(cookieChangeFrom("   =v; Path=/")).toBeNull();
  });

  it("ignores non-numeric Max-Age instead of treating the cookie as removed", () => {
    expect(cookieChangeFrom("better-auth.session_token=v; Max-Age=abc; Path=/")).toMatchObject({
      set: { name: "better-auth.session_token", value: "v", expirationDate: undefined },
    });
    expect(
      cookieChangeFrom(
        "better-auth.session_token=v; Max-Age=invalid; Expires=Fri, 01 Jan 2100 00:00:00 GMT",
      ),
    ).toMatchObject({
      set: {
        name: "better-auth.session_token",
        value: "v",
        expirationDate: Date.parse("Fri, 01 Jan 2100 00:00:00 GMT") / 1000,
      },
    });
  });
});

describe("desktop SSO through the browser", () => {
  it("prepares an attempt the page names by a nonce, and a challenge that is the hash of a verifier only the app keeps", async () => {
    const { handlers } = signedIn();
    const { nonce, challenge } = await handlers.prepare(fakePage().event);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await handlers.prepare(fakePage().event)).not.toEqual({ nonce, challenge });
  });

  it("hands the provider's page to the browser through the server's own state transfer", async () => {
    const openExternal = vi.fn(async () => undefined);
    const handlers = createSsoHandlers(
      openExternal,
      vi.fn<SessionExchange>(async () => null),
    );

    await prepareAndOpen(handlers, fakePage());

    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      `${ORIGIN}/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(AUTHORIZATION)}`,
    );
  });

  it("refuses an authorization URL that is not HTTPS or a nonce it cannot match later, as the page's own mistake", async () => {
    const openExternal = vi.fn(async () => undefined);
    const { handlers } = signedIn();
    const page = fakePage();
    const { nonce } = await handlers.prepare(page.event);
    for (const [url, attempt] of [
      ["http://idp.example.com/authorize", nonce],
      ["https://user:pw@idp.example.com/authorize", nonce],
      ["not a url", nonce],
      [AUTHORIZATION, "n/1"],
      [AUTHORIZATION, 7],
    ] as const) {
      await expect(handlers.open(page.event, url, attempt as string)).rejects.toThrow(
        "Invalid sign-in request.",
      );
      await expect(handlers.open(page.event, url, attempt as string)).rejects.toBeInstanceOf(
        ClientError,
      );
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("only the page that prepared an attempt can open it, so no other page rides on its return", async () => {
    const openExternal = vi.fn(async () => undefined);
    const { handlers } = signedIn();
    const { nonce } = await handlers.prepare(fakePage().event);
    const other = fakePage();

    await expect(handlers.open(other.event, AUTHORIZATION, nonce)).rejects.toThrow(
      "Invalid sign-in request.",
    );
    await expect(handlers.open(fakePage().event, AUTHORIZATION, "nobody_prepared")).rejects.toThrow(
      "Invalid sign-in request.",
    );
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("swaps the returned code with the verifier, applies every cookie the server set in order, then tells the page where it landed", async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ setCookies: SIGNED_IN }),
    );
    const handlers = createSsoHandlers(async () => undefined, sessionExchange(fetcher));
    const page = fakePage();
    const { nonce, challenge } = await handlers.prepare(page.event);
    await handlers.open(page.event, AUTHORIZATION, nonce);

    await handlers.complete(link(nonce, { code: "code_1" }));

    expect(fetcher).toHaveBeenCalledTimes(1);
    const request = new Request(...fetcher.mock.calls[0]!);
    expect(request.credentials).toBe("omit");
    expect(request.url).toBe(`${ORIGIN}/api/auth/exact-sign-in/exchange`);
    const { code, verifier } = (await request.json()) as { code: string; verifier: string };
    expect(code).toBe("code_1");
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
    expect(page.remove).toHaveBeenCalledExactlyOnceWith(ORIGIN, "__Secure-better-auth.state");
    expect(page.set.mock.calls.map(([cookie]) => [cookie.name, cookie.value])).toEqual([
      ["__Secure-better-auth.session_token", "tok%2Een%3Dsig"],
      ["__Secure-better-auth.session_token_account-U1", "acc%2En%3Dsig"],
    ]);
    expect(page.set.mock.calls[0]![0]).toMatchObject({
      url: ORIGIN,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    });
    expect(page.send).toHaveBeenNthCalledWith(1, "desktop.sso.callback", nonce);
    expect(page.send).toHaveBeenNthCalledWith(2, "desktop.sso.complete", {
      nonce,
      signedIn: true,
      url: RETURN,
    });
  });

  it("installs the session even if the callback notification fails", async () => {
    const { handlers } = signedIn();
    const page = fakePage();
    const nonce = await prepareAndOpen(handlers, page);
    page.send.mockImplementationOnce(() => {
      throw new Error("IPC unavailable");
    });
    const returnTo = `${RETURN}?error=installation_declined`;
    await handlers.complete(link(nonce, { code: "code_1", returnTo }));
    expect(page.set).toHaveBeenCalled();
    expect(page.send).toHaveBeenLastCalledWith("desktop.sso.complete", {
      nonce,
      url: returnTo,
      signedIn: true,
    });
  });

  it("reports a missing sign-in code instead of silently opening the app signed out", async () => {
    const { exchange, handlers } = signedIn();
    const page = fakePage();
    const nonce = await prepareAndOpen(handlers, page);

    await handlers.complete(link(nonce));

    expect(exchange).not.toHaveBeenCalled();
    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).toHaveBeenNthCalledWith(1, "desktop.sso.callback", nonce);
    expect(page.send).toHaveBeenNthCalledWith(2, "desktop.sso.complete", {
      nonce,
      signedIn: false,
      url: `${RETURN}?error=INVALID_SIGN_IN_CODE`,
    });
  });

  it("carries the provider's refusal onto the page it names, without swapping anything", async () => {
    const { exchange, handlers } = signedIn();
    const page = fakePage();
    const nonce = await prepareAndOpen(handlers, page);

    // Better Auth names the refusal beside the page to return to; no session was set then.
    await handlers.complete(link(nonce, { returnTo: `${ORIGIN}/sign-in`, error: "access_denied" }));

    expect(exchange).not.toHaveBeenCalled();
    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).toHaveBeenNthCalledWith(1, "desktop.sso.callback", nonce);
    expect(page.send).toHaveBeenNthCalledWith(2, "desktop.sso.complete", {
      nonce,
      signedIn: false,
      url: `${ORIGIN}/sign-in?error=access_denied`,
    });
  });

  it.each([
    ["the server refuses the code", vi.fn<SessionExchange>(async () => null)],
    [
      "the server cannot be reached",
      vi.fn<SessionExchange>(async () => {
        throw new TypeError("fetch failed");
      }),
    ],
  ])("lands the page with an error and still tells it when %s", async (_label, server) => {
    const { handlers } = signedIn(server);
    const page = fakePage();
    const nonce = await prepareAndOpen(handlers, page);

    await handlers.complete(link(nonce, { code: "code_1" }));

    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).toHaveBeenNthCalledWith(1, "desktop.sso.callback", nonce);
    expect(page.send).toHaveBeenNthCalledWith(2, "desktop.sso.complete", {
      nonce,
      signedIn: false,
      url: `${RETURN}?error=INVALID_SIGN_IN_CODE`,
    });
  });

  it.each(["get", "set"] as const)(
    "reports a local session failure when cookies.%s fails",
    async (method) => {
      const { handlers } = signedIn();
      const page = fakePage();
      page[method].mockRejectedValue(new Error("The cookie is not allowed"));
      const nonce = await prepareAndOpen(handlers, page);

      await handlers.complete(link(nonce, { code: "code_1" }));

      expect(page.send).toHaveBeenNthCalledWith(1, "desktop.sso.callback", nonce);
      expect(page.send).toHaveBeenNthCalledWith(2, "desktop.sso.complete", {
        nonce,
        signedIn: false,
        url: `${RETURN}?error=SESSION_INSTALL_FAILED`,
      });
    },
  );

  it("ignores duplicate returns and drops cookies from an exchange cancelled while pending", async () => {
    const pending = deferred<string[]>();
    const { exchange, handlers } = signedIn(vi.fn<SessionExchange>(() => pending.promise));
    const page = fakePage();
    const nonce = await prepareAndOpen(handlers, page);
    const callback = link(nonce, { code: "code_1" });
    const first = handlers.complete(callback);
    const duplicate = handlers.complete(callback);
    expect(exchange).toHaveBeenCalledOnce();
    handlers.cancel(page.event, nonce);
    pending.resolve(SIGNED_IN);
    await Promise.all([first, duplicate]);
    expect(page.set).not.toHaveBeenCalled();
    expect(page.remove).not.toHaveBeenCalled();
    expect(page.send).toHaveBeenCalledExactlyOnceWith("desktop.sso.callback", nonce);
  });

  it.each([true, false])(
    "undoes a cancelled session write only if still current (current=%s)",
    async (current) => {
      const { handlers } = signedIn(vi.fn<SessionExchange>(async () => [SESSION_COOKIE]));
      const page = fakePage();
      const nonce = await prepareAndOpen(handlers, page);
      page.set.mockImplementationOnce(async (cookie) => {
        handlers.cancel(page.event, nonce);
        page.get.mockResolvedValue([
          { ...cookie, domain: "rakazo.example", value: current ? cookie.value : "newer" },
        ]);
      });
      await handlers.complete(link(nonce, { code: "code_1" }));
      if (current) {
        expect(page.remove).toHaveBeenCalledExactlyOnceWith(
          ORIGIN,
          "__Secure-better-auth.session_token",
        );
      } else expect(page.remove).not.toHaveBeenCalled();
      expect(page.send).toHaveBeenCalledExactlyOnceWith("desktop.sso.callback", nonce);
    },
  );

  it("holds email sign-in until a cancelled cookie write is undone", async () => {
    const { handlers } = signedIn(vi.fn<SessionExchange>(async () => [SESSION_COOKIE]));
    const page = fakePage();
    const nonce = await prepareAndOpen(handlers, page);
    const writing = deferred();
    const resume = deferred();
    page.set.mockImplementationOnce(async (cookie) => {
      writing.resolve();
      await resume.promise;
      page.get.mockResolvedValueOnce([{ ...cookie, domain: "rakazo.example" }]);
    });
    const returned = handlers.complete(link(nonce, { code: "code_1" }));
    await writing.promise;
    const email = vi.fn();
    const switching = Promise.resolve(handlers.cancel(page.event)).then(email);
    await flush();
    expect(email).not.toHaveBeenCalled();
    resume.resolve();
    await Promise.all([returned, switching]);
    expect(page.remove).toHaveBeenCalledBefore(email);
    expect(page.send).toHaveBeenCalledExactlyOnceWith("desktop.sso.callback", nonce);
  });

  it("finishes rollback before installing a retry in the same session", async () => {
    const { handlers, exchange } = signedIn(vi.fn<SessionExchange>(async () => [SESSION_COOKIE]));
    const page = fakePage();
    const first = await prepareAndOpen(handlers, page);
    const removing = deferred();
    const resume = deferred();
    page.set.mockImplementationOnce(async (cookie) => {
      handlers.cancel(page.event, first);
      page.get.mockResolvedValueOnce([{ ...cookie, domain: "rakazo.example" }]);
    });
    page.remove.mockImplementationOnce(async () => {
      removing.resolve();
      await resume.promise;
    });
    const cancelled = handlers.complete(link(first, { code: "code_1" }));
    await removing.promise;
    const second = await prepareAndOpen(handlers, page);
    const retry = handlers.complete(link(second, { code: "code_2" }));
    await flush();
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(page.set).toHaveBeenCalledOnce();
    resume.resolve();
    await Promise.all([cancelled, retry]);
    expect(page.set).toHaveBeenCalledTimes(2);
    expect(page.send).toHaveBeenLastCalledWith("desktop.sso.complete", {
      nonce: second,
      signedIn: true,
      url: RETURN,
    });
  });

  it("restores the previous session when a later cookie fails", async () => {
    const { handlers } = signedIn(
      vi.fn<SessionExchange>(async () => [SESSION_COOKIE, ACCOUNT_COOKIE]),
    );
    const page = fakePage();
    const nonce = await prepareAndOpen(handlers, page);
    const previous = {
      value: "previous",
      path: "/",
      domain: "rakazo.example",
      hostOnly: true,
      httpOnly: true,
      secure: true,
    };
    page.get
      .mockResolvedValueOnce([previous])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...previous, value: "tok%2Een%3Dsig" }]);
    page.set.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("cookie rejected"));
    await handlers.complete(link(nonce, { code: "code_1" }));
    expect(page.set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "__Secure-better-auth.session_token",
        value: "previous",
        domain: undefined,
        httpOnly: true,
        secure: true,
      }),
    );
  });

  it("keeps browser sign-ins independent across server windows", async () => {
    const { handlers } = signedIn();
    const first = fakePage();
    const second = fakePage("https://second.example/sign-in");
    const one = await prepareAndOpen(handlers, first);
    const two = await prepareAndOpen(handlers, second);
    handlers.cancel(second.event, one);
    await handlers.complete(link(two, { returnTo: "https://second.example/app", code: "two" }));
    await handlers.complete(link(one, { code: "one" }));
    expect(first.set).toHaveBeenCalledWith(expect.objectContaining({ url: ORIGIN }));
    expect(second.set).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://second.example" }),
    );
  });

  it("a new attempt ends the one before it, so a late return cannot sign the page in", async () => {
    const { exchange, handlers } = signedIn();
    const page = fakePage();
    const first = await prepareAndOpen(handlers, page);
    const second = await prepareAndOpen(handlers, page);

    await handlers.complete(link(first, { code: "code_1" }));
    expect(page.set).not.toHaveBeenCalled();

    await handlers.complete(link(second, { code: "code_2" }));
    expect(page.send).toHaveBeenNthCalledWith(1, "desktop.sso.callback", second);
    expect(page.send).toHaveBeenNthCalledWith(2, "desktop.sso.complete", {
      nonce: second,
      signedIn: true,
      url: RETURN,
    });
    expect(exchange).toHaveBeenCalledExactlyOnceWith(ORIGIN, "code_2", expect.any(String));
  });

  it("a browser that would not open ends the attempt, so no return can complete it", async () => {
    const exchange = vi.fn<SessionExchange>(async () => SIGNED_IN);
    const handlers = createSsoHandlers(
      vi.fn(async () => {
        throw new Error("no handler");
      }),
      exchange,
    );
    const page = fakePage();
    const { nonce } = await handlers.prepare(page.event);
    await expect(handlers.open(page.event, AUTHORIZATION, nonce)).rejects.toThrow(
      "Could not open browser sign-in",
    );

    await handlers.complete(link(nonce, { code: "code_1" }));

    expect(exchange).not.toHaveBeenCalled();
    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).not.toHaveBeenCalled();
  });

  const ignored: [string, (page: Page, handlers: Handlers, nonce: string) => ParsedSsoLink][] = [
    ["an attempt nobody started", () => link("other", { code: "code_1" })],
    [
      "a return after the page cancelled",
      (page, handlers, nonce) => {
        handlers.cancel(page.event, nonce);
        return link(nonce, { code: "code_1" });
      },
    ],
    [
      "a return after the page navigated away",
      (page, _handlers, nonce) => {
        page.webContents.emit("did-navigate");
        return link(nonce, { code: "code_1" });
      },
    ],
    [
      "a return after the page was destroyed",
      (page, _handlers, nonce) => {
        page.webContents.emit("destroyed");
        page.isDestroyed.mockReturnValue(true);
        return link(nonce, { code: "code_1" });
      },
    ],
    [
      "a page on another origin",
      () => link("n_1", { returnTo: "https://evil.example/app", code: "code_1" }),
    ],
    ["a page that is not a URL", () => link("n_1", { returnTo: "not a url", code: "code_1" })],
  ];
  it.each(ignored)("ignores %s", async (_label, make) => {
    const { exchange, handlers } = signedIn();
    const page = fakePage();
    const nonce = await prepareAndOpen(handlers, page);

    await handlers.complete(make(page, handlers, nonce));

    expect(exchange).not.toHaveBeenCalled();
    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).not.toHaveBeenCalled();
  });

  it("cancels the response body when the exchange endpoint returns a non-OK status", async () => {
    const cancel = vi.fn(async () => undefined);
    const response = { ok: false, body: { cancel } } as unknown as Response;
    const exchange = sessionExchange(async () => response);

    await expect(exchange(ORIGIN, "code_1", "verifier_1")).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
