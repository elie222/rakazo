import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { IpcCaller } from "../ipc/ipc.js";
import type { ParsedSsoLink } from "../windows/deep-link.js";
import { createSsoHandlers, sessionCookieFrom } from "./sso-browser.js";

const ORIGIN = "https://rakazo.example";
const RETURN = `${ORIGIN}/app`;
const AUTHORIZATION = "https://idp.example.com/authorize?state=s1&client_id=c";
const SESSION_COOKIE =
  "__Secure-better-auth.session_token=tok%2Een%3Dsig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax";

type Handlers = ReturnType<typeof createSsoHandlers>;
type Page = ReturnType<typeof fakePage>;

function fakePage(url = `${ORIGIN}/sign-in`) {
  const set = vi.fn<(cookie: Record<string, unknown>) => Promise<void>>(async () => undefined);
  const send = vi.fn();
  const isDestroyed = vi.fn(() => false);
  const webContents = Object.assign(new EventEmitter(), {
    send,
    isDestroyed,
    session: { cookies: { set } },
  }) as unknown as WebContents & { send: typeof send };
  return {
    set,
    send,
    isDestroyed,
    webContents,
    event: { sender: webContents, senderFrame: { url } } as unknown as IpcCaller,
  };
}

function link(nonce: string, extra: Partial<ParsedSsoLink> = {}): ParsedSsoLink {
  return { nonce, returnTo: RETURN, error: null, cookie: null, ...extra };
}

describe("sessionCookieFrom", () => {
  it("picks the session cookie out of the ones the callback set and keeps how the server scoped it", () => {
    const cookie = sessionCookieFrom(
      `state=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax, ${SESSION_COOKIE}, last_login_method=oidc; Path=/`,
    );
    expect(cookie).toMatchObject({
      name: "__Secure-better-auth.session_token",
      value: "tok%2Een%3Dsig",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    });
    // Persistent, as the server set it: a session cookie would be gone when the app quits.
    expect(cookie?.expirationDate).toBeGreaterThan(Date.now() / 1000 + 604_000);
  });

  it("reads the other scopes the server may use", () => {
    expect(
      sessionCookieFrom("better-auth.session_token=v; Path=/; HttpOnly; SameSite=None; Secure"),
    ).toMatchObject({ name: "better-auth.session_token", value: "v", sameSite: "no_restriction" });
    expect(sessionCookieFrom("better-auth.session_token=v; SameSite=Strict")).toMatchObject({
      sameSite: "strict",
    });
    expect(sessionCookieFrom("better-auth.session_token=v")).toMatchObject({
      path: "/",
      secure: false,
      httpOnly: false,
      sameSite: "unspecified",
      expirationDate: undefined,
    });
  });

  it("finds no session cookie when the sign-in only linked a provider or was refused", () => {
    expect(sessionCookieFrom("state=; Max-Age=0; Path=/")).toBeNull();
    expect(sessionCookieFrom("")).toBeNull();
  });
});

describe("desktop SSO through the browser", () => {
  it("hands the provider's page to the browser through the server's own state transfer", async () => {
    const openExternal = vi.fn(async () => undefined);
    const { open } = createSsoHandlers(openExternal);
    const page = fakePage();

    await open(page.event, AUTHORIZATION, "n_1");

    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      `${ORIGIN}/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(AUTHORIZATION)}`,
    );
    expect(page.set).not.toHaveBeenCalled();
  });

  it("refuses an authorization URL that is not HTTPS or a nonce it cannot match later", async () => {
    const openExternal = vi.fn(async () => undefined);
    const { open } = createSsoHandlers(openExternal);
    const page = fakePage();
    for (const [url, nonce] of [
      ["http://idp.example.com/authorize", "n_1"],
      ["https://user:pw@idp.example.com/authorize", "n_1"],
      ["not a url", "n_1"],
      [AUTHORIZATION, "n/1"],
      [AUTHORIZATION, 7],
    ] as const) {
      await expect(open(page.event, url, nonce as string)).rejects.toThrow(
        "Invalid sign-in request.",
      );
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("sets the returned session cookie on the page's session, then tells the page where it landed", async () => {
    const { open, complete } = createSsoHandlers(vi.fn(async () => undefined));
    const page = fakePage();
    await open(page.event, AUTHORIZATION, "n_1");

    await complete(link("n_1", { cookie: `state=; Max-Age=0; Path=/, ${SESSION_COOKIE}` }));

    expect(page.set).toHaveBeenCalledOnce();
    expect(page.set.mock.calls[0]![0]).toMatchObject({
      url: ORIGIN,
      name: "__Secure-better-auth.session_token",
      value: "tok%2Een%3Dsig",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    });
    expect(page.send).toHaveBeenCalledExactlyOnceWith("desktop.sso.complete", {
      nonce: "n_1",
      url: RETURN,
    });
  });

  it("lands the page without a cookie when the sign-in only linked a provider", async () => {
    const { open, complete } = createSsoHandlers(vi.fn(async () => undefined));
    const page = fakePage();
    await open(page.event, AUTHORIZATION, "n_1");

    await complete(link("n_1", { cookie: "state=; Max-Age=0; Path=/" }));

    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).toHaveBeenCalledExactlyOnceWith("desktop.sso.complete", {
      nonce: "n_1",
      url: RETURN,
    });
  });

  it("passes a refusal on to the page it names, without a cookie", async () => {
    const { open, complete } = createSsoHandlers(vi.fn(async () => undefined));
    const page = fakePage();
    await open(page.event, AUTHORIZATION, "n_1");

    await complete(
      link("n_1", { returnTo: `${ORIGIN}/sign-in?error=access_denied`, error: "access_denied" }),
    );

    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).toHaveBeenCalledExactlyOnceWith("desktop.sso.complete", {
      nonce: "n_1",
      url: `${ORIGIN}/sign-in?error=access_denied`,
    });
  });

  it("a new attempt ends the one before it, so a late return cannot sign the page in", async () => {
    const { open, complete } = createSsoHandlers(vi.fn(async () => undefined));
    const page = fakePage();
    await open(page.event, AUTHORIZATION, "n_1");
    await open(page.event, AUTHORIZATION, "n_2");

    await complete(link("n_1", { cookie: "better-auth.session_token=attacker; Max-Age=604800" }));
    expect(page.set).not.toHaveBeenCalled();

    await complete(link("n_2"));
    expect(page.send).toHaveBeenCalledExactlyOnceWith("desktop.sso.complete", {
      nonce: "n_2",
      url: RETURN,
    });
  });

  it("a browser that would not open leaves no attempt to complete", async () => {
    const handlers = createSsoHandlers(
      vi.fn(async () => {
        throw new Error("no handler");
      }),
    );
    const page = fakePage();
    await expect(handlers.open(page.event, AUTHORIZATION, "n_1")).rejects.toThrow(
      "Could not open browser sign-in",
    );

    await handlers.complete(link("n_1", { cookie: SESSION_COOKIE }));

    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).not.toHaveBeenCalled();
  });

  const ignored: [string, (page: Page, handlers: Handlers, nonce: string) => ParsedSsoLink][] = [
    ["an attempt nobody started", () => link("other")],
    [
      "a return after the page cancelled",
      (page, handlers, nonce) => {
        handlers.cancel(page.event, nonce);
        return link(nonce, { cookie: SESSION_COOKIE });
      },
    ],
    [
      "a return after the page navigated away",
      (page, _handlers, nonce) => {
        page.webContents.emit("did-navigate");
        return link(nonce, { cookie: SESSION_COOKIE });
      },
    ],
    [
      "a return after the page was destroyed",
      (page, _handlers, nonce) => {
        page.webContents.emit("destroyed");
        page.isDestroyed.mockReturnValue(true);
        return link(nonce, { cookie: SESSION_COOKIE });
      },
    ],
    ["a page on another origin", () => link("n_1", { returnTo: "https://evil.example/app" })],
    ["a page that is not a URL", () => link("n_1", { returnTo: "not a url" })],
  ];
  it.each(ignored)("ignores %s", async (_label, make) => {
    const handlers = createSsoHandlers(vi.fn(async () => undefined));
    const page = fakePage();
    await handlers.open(page.event, AUTHORIZATION, "n_1");

    await handlers.complete(make(page, handlers, "n_1"));

    expect(page.set).not.toHaveBeenCalled();
    expect(page.send).not.toHaveBeenCalled();
  });
});
