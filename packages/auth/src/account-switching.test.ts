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
    plugins: [signedBearer, accountSwitching()],
  });
  const jar = new Map<string, string>();
  async function call(path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
    const response = await auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          origin,
          "content-type": "application/json",
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
          ...extraHeaders,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    for (const [name, cookie] of parseSetCookieHeader(response.headers.get("set-cookie") ?? "")) {
      if (cookie["max-age"] === 0) jar.delete(name);
      else jar.set(name, cookie.value);
    }
    return {
      status: response.status,
      headers: response.headers,
      body: await response.json().catch(() => null),
    };
  }
  const signUp = (email: string) =>
    call("/sign-up/email", { email, password: "a-long-test-password", name: email });
  const signUpBearer = async (email: string) => {
    const response = await auth.handler(
      new Request(`${origin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ email, password: "a-long-test-password", name: email }),
      }),
    );
    const token = response.headers.get("set-auth-token");
    if (!token) throw new Error("Missing set-auth-token header");
    const body = (await response.json()) as { user: { id: string } };
    return { token, userId: body.user.id };
  };
  const signedInEmail = async () =>
    ((await call("/get-session")).body as { user?: { email: string } } | null)?.user?.email;
  const otherAccounts = async () =>
    ((await call("/account-switching/accounts")).body as { id: string; email: string }[]).map(
      (account) => account.email,
    );
  const sessionsOf = async (userId: string) =>
    (await auth.$context).internalAdapter.listSessions(userId);
  return { call, signUp, signUpBearer, signedInEmail, otherAccounts, sessionsOf, jar };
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

  it("logs out of every account when a bearer header it cannot use comes along", async () => {
    const { call, signUp, signedInEmail, sessionsOf } = browser();
    const first = (await signUp("first@example.test")).body as { user: { id: string } };
    await signUp("second@example.test");
    await call("/sign-out", {}, { authorization: "Bearer not-a-signed-token" });

    expect(await signedInEmail()).toBeUndefined();
    expect(await sessionsOf(first.user.id)).toEqual([]);
  });

  it("leaves browser cookies and sessions alone when a signed bearer signs out", async () => {
    const { call, signUp, signUpBearer, signedInEmail, otherAccounts, sessionsOf } = browser();
    const first = (await signUp("first@example.test")).body as { user: { id: string } };
    const second = (await signUp("second@example.test")).body as { user: { id: string } };
    const bearerClient = await signUpBearer("bearer@example.test");

    const signedOut = await call(
      "/sign-out",
      {},
      { authorization: `Bearer ${bearerClient.token}` },
    );

    expect(signedOut.status).toBe(200);
    expect(signedOut.headers.getSetCookie()).toEqual([]);
    expect(await sessionsOf(bearerClient.userId)).toEqual([]);
    expect(await signedInEmail()).toBe("second@example.test");
    expect(await otherAccounts()).toEqual(["first@example.test"]);
    expect(await sessionsOf(first.user.id)).toHaveLength(1);
    expect(await sessionsOf(second.user.id)).toHaveLength(1);
  });
});
