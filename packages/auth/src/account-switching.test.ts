import { MAX_SIGNED_IN_ACCOUNTS } from "@rakazo/contracts";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseSetCookieHeader } from "better-auth/cookies";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signedBearer } from "./account-security.js";
import { accountSwitching } from "./account-switching.js";

const origin = "https://app.example.test";

function browser() {
  const auth = betterAuth({
    baseURL: origin,
    secret: "offline-auth-secret-at-least-32-characters",
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true },
    plugins: [accountSwitching()],
  });
  const jar = new Map<string, string>();
  async function call(path: string, body?: unknown) {
    const response = await auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          origin,
          "content-type": "application/json",
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    for (const [name, cookie] of parseSetCookieHeader(response.headers.get("set-cookie") ?? "")) {
      if (cookie["max-age"] === 0) jar.delete(name);
      else jar.set(name, cookie.value);
    }
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  const signUp = (email: string) =>
    call("/sign-up/email", { email, password: "a-long-test-password", name: email });
  const signedInEmail = async () =>
    ((await call("/get-session")).body as { user?: { email: string } } | null)?.user?.email;
  const otherAccounts = async () =>
    ((await call("/account-switching/accounts")).body as { id: string; email: string }[]).map(
      (account) => account.email,
    );
  return { call, signUp, signedInEmail, otherAccounts, jar };
}

describe("account switching", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("signs out of the account used longest ago when the browser is full", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { signUp, otherAccounts } = browser();
    const emails = Array.from(
      { length: MAX_SIGNED_IN_ACCOUNTS + 1 },
      (_, index) => `user${index}@example.test`,
    );
    for (const [index, email] of emails.entries()) {
      vi.setSystemTime(Date.UTC(2026, 0, 1, 0, index));
      await signUp(email);
    }
    const kept = await otherAccounts();
    expect(kept).toHaveLength(MAX_SIGNED_IN_ACCOUNTS - 1);
    expect(kept).not.toContain(emails[0]);
    expect(kept[0]).toBe(emails.at(-2));
  });

  it("never signs out the account being left, even when it signed in longest ago", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { call, signUp, signedInEmail, otherAccounts } = browser();
    const ids: string[] = [];
    for (let index = 0; index < MAX_SIGNED_IN_ACCOUNTS; index++) {
      vi.setSystemTime(Date.UTC(2026, 0, 1, 0, index));
      const created = (await signUp(`user${index}@example.test`)).body as { user: { id: string } };
      ids.push(created.user.id);
    }
    vi.setSystemTime(Date.UTC(2026, 0, 1, 1));
    await call("/account-switching/switch", { userId: ids[0] });
    vi.setSystemTime(Date.UTC(2026, 0, 1, 2));
    await call("/account-switching/remember", {});
    vi.setSystemTime(Date.UTC(2026, 0, 1, 3));
    await signUp("newest@example.test");

    expect(await signedInEmail()).toBe("newest@example.test");
    const kept = await otherAccounts();
    expect(kept).toContain("user0@example.test");
    expect(kept).not.toContain("user1@example.test");
  });

  it("keeps every account signed in and switches between them", async () => {
    const { call, signUp, signedInEmail, otherAccounts } = browser();
    const first = (await signUp("first@example.test")).body as { user: { id: string } };
    await signUp("second@example.test");

    expect(await signedInEmail()).toBe("second@example.test");
    expect(await otherAccounts()).toEqual(["first@example.test"]);

    expect((await call("/account-switching/switch", { userId: first.user.id })).status).toBe(200);
    expect(await signedInEmail()).toBe("first@example.test");
    expect(await otherAccounts()).toEqual(["second@example.test"]);
  });

  it("never lists session tokens", async () => {
    const { call, signUp } = browser();
    await signUp("first@example.test");
    await signUp("second@example.test");
    const [account] = (await call("/account-switching/accounts")).body as object[];
    expect(Object.keys(account ?? {}).sort()).toEqual(["email", "id", "image", "name"]);
  });

  it("refuses an account this browser is not signed in to", async () => {
    const { call, signUp, signedInEmail } = browser();
    await signUp("first@example.test");
    const result = await call("/account-switching/switch", { userId: "someone-else" });
    expect(result.status).toBe(401);
    expect(await signedInEmail()).toBe("first@example.test");
  });

  it("signs out the accounts left behind when the session in use ended another way", async () => {
    const { call, signUp, otherAccounts, jar } = browser();
    const first = (await signUp("first@example.test")).body as { user: { id: string } };
    await signUp("second@example.test");
    // The session in use expired or was revoked: the browser shows sign-in.
    for (const name of [...jar.keys()]) if (!name.includes("_account-")) jar.delete(name);

    expect((await call("/account-switching/switch", { userId: first.user.id })).status).toBe(401);
    await signUp("someone-else@example.test");
    expect(await otherAccounts()).toEqual([]);
  });

  it("keeps the other accounts when one changes its password", async () => {
    const { call, signUp, otherAccounts } = browser();
    await signUp("first@example.test");
    await signUp("second@example.test");
    const changed = await call("/change-password", {
      currentPassword: "a-long-test-password",
      newPassword: "another-long-test-password",
      revokeOtherSessions: true,
    });
    expect(changed.status).toBe(200);
    expect(await otherAccounts()).toEqual(["first@example.test"]);
  });

  it("logs out of every account", async () => {
    const { call, signUp, signedInEmail } = browser();
    const first = (await signUp("first@example.test")).body as { user: { id: string } };
    await signUp("second@example.test");
    await call("/sign-out", {});

    expect(await signedInEmail()).toBeUndefined();
    expect((await call("/account-switching/switch", { userId: first.user.id })).status).toBe(401);
  });

  it("keeps another account's browser cookies when a signed bearer token signs out", async () => {
    const auth = betterAuth({
      baseURL: origin,
      secret: "offline-auth-secret-at-least-32-characters",
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      emailAndPassword: { enabled: true },
      plugins: [signedBearer, accountSwitching()],
    });
    const jar = new Map<string, string>();
    const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const applyCookies = (response: Response) => {
      for (const [name, cookie] of parseSetCookieHeader(response.headers.get("set-cookie") ?? "")) {
        if (cookie["max-age"] === 0) jar.delete(name);
        else jar.set(name, cookie.value);
      }
    };
    const browserCall = async (path: string, body?: unknown, extra?: Record<string, string>) => {
      const response = await auth.handler(
        new Request(`${origin}/api/auth${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            origin,
            "content-type": "application/json",
            cookie: cookieHeader(),
            ...extra,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      applyCookies(response);
      return response;
    };
    const signUpBearer = async (email: string) => {
      const response = await auth.handler(
        new Request(`${origin}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ email, password: "a-long-test-password", name: email }),
        }),
      );
      return response.headers.get("set-auth-token");
    };
    const sessionEmail = async (headers: Record<string, string>) => {
      const response = await auth.handler(
        new Request(`${origin}/api/auth/get-session`, { headers: { origin, ...headers } }),
      );
      return ((await response.json()) as { user?: { email: string } } | null)?.user?.email;
    };

    const first = (await (
      await browserCall("/sign-up/email", {
        email: "remembered-owner@example.test",
        password: "a-long-test-password",
        name: "remembered-owner@example.test",
      })
    ).json()) as { user: { id: string } };
    const firstCookies = cookieHeader();
    await browserCall("/sign-up/email", {
      email: "cookie-owner@example.test",
      password: "a-long-test-password",
      name: "cookie-owner@example.test",
    });
    const secondCookies = cookieHeader();
    const bearer = await signUpBearer("bearer-caller@example.test");
    expect(bearer).toBeTruthy();

    const signOut = await browserCall("/sign-out", {}, { authorization: `Bearer ${bearer}` });
    expect(signOut.status).toBe(200);
    expect(signOut.headers.getSetCookie()).toEqual([]);
    expect(await sessionEmail({ authorization: `Bearer ${bearer}` })).toBeUndefined();
    expect(await sessionEmail({ cookie: cookieHeader() })).toBe("cookie-owner@example.test");
    expect(await (await browserCall("/account-switching/accounts")).json()).toEqual([
      expect.objectContaining({ id: first.user.id, email: "remembered-owner@example.test" }),
    ]);

    // An invalid bearer falls back to the browser cookies and signs every kept account out.
    const cookieSignOut = await browserCall(
      "/sign-out",
      {},
      { authorization: "Bearer forged.signature" },
    );
    expect(cookieSignOut.status).toBe(200);
    expect(jar.size).toBe(0);
    expect(await sessionEmail({ cookie: secondCookies })).toBeUndefined();
    expect(await sessionEmail({ cookie: firstCookies })).toBeUndefined();
    expect((await browserCall("/account-switching/switch", { userId: first.user.id })).status).toBe(
      401,
    );
  });
});
