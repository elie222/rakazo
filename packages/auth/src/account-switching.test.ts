import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseSetCookieHeader } from "better-auth/cookies";
import { describe, expect, it } from "vitest";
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
  return { call, signUp, signedInEmail, otherAccounts };
}

describe("account switching", () => {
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

  it("logs out of every account", async () => {
    const { call, signUp, signedInEmail } = browser();
    const first = (await signUp("first@example.test")).body as { user: { id: string } };
    await signUp("second@example.test");
    await call("/sign-out", {});

    expect(await signedInEmail()).toBeUndefined();
    expect((await call("/account-switching/switch", { userId: first.user.id })).status).toBe(401);
  });
});
