import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TransactionalEmail } from "@rakazo/adapter-kit";
import { FakeSandboxProvider } from "@rakazo/adapters";
import { MAX_PASSWORD_LENGTH, MIN_FIRST_ACCOUNT_PASSWORD_LENGTH } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { bootstrapUserSpace, runAsSystem } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { issueFirstAccountLink } from "./first-account-link.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const webOrigin = "http://127.0.0.1:5173";
const password = "fake-owner-password-123";
const account = { email: "first@example.test", password };
const otherEmail = "second@example.test";
const messagingEmail = "msg-fixture@messaging.invalid";
const hostedEmail = "first.fixture@gmail.com";
const otherHostedEmail = "second.fixture@gmail.com";
const signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

function idToken(claims: object) {
  const now = Math.floor(Date.now() / 1000);
  const body = [
    { alg: "RS256", kid: "fixture" },
    {
      iss: "https://accounts.google.com",
      aud: "fixture-client",
      iat: now,
      exp: now + 300,
      ...claims,
    },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), signingKey.privateKey).toString("base64url")}`;
}

function cookiesFrom(response: Response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

describe.skipIf(!databaseUrl)("first-account setup", () => {
  let dataDir: string | undefined;
  let handles: Awaited<ReturnType<typeof createApp>>;
  const sent: TransactionalEmail[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-first-account-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      firstAccountSetup: true,
      breachedPasswordCheck: true,
      email: {
        describe: () => ({
          id: "offline-email",
          contractVersion: "1",
          adapterVersion: "1",
          capabilities: { transactional: true },
        }),
        send: async (message) => {
          sent.push(message);
        },
      },
      social: {
        providers: [
          {
            id: "google",
            name: "Google",
            clientId: "fixture-client",
            clientSecret: "fixture-secret",
          },
        ],
      },
      signupsEnabled: "false",
      authSecret: "first-account-test-secret-at-least-32-characters",
      authUrl: webOrigin,
      webOrigin,
      sandbox: new FakeSandboxProvider(),
      wakeupDriver: "memory",
    });
  });

  beforeEach(() =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("")),
    ),
  );

  afterEach(async () => {
    vi.unstubAllGlobals();
    sent.length = 0;
    await runAsSystem("reset first-account fixtures", async () => {
      await handles.prisma.user.deleteMany({
        where: {
          email: {
            in: [account.email, otherEmail, messagingEmail, hostedEmail, otherHostedEmail],
          },
        },
      });
      await handles.prisma.deploymentSettings.update({
        where: { id: "default" },
        data: { firstAccountCreatedAt: null },
      });
    });
  });

  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
    }
  });

  function post(path: string, body: object, cookie = "") {
    return handles.app.request(`/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin, cookie },
      body: JSON.stringify(body),
    });
  }

  async function issueToken(now?: number) {
    const link = await issueFirstAccountLink(handles.prisma, webOrigin, now);
    if (!link) throw new Error("Expected first-account setup to be open");
    return new URLSearchParams(link.hash.slice(1)).get("setup")!;
  }

  function claim(token: string, credentials = account) {
    return post("first-account", { ...credentials, token });
  }

  function createVerifiedAccount(email: string) {
    return runAsSystem("create an ordinary verified account", async () => {
      const user = await handles.prisma.user.create({
        data: { id: randomUUID(), name: "Fixture", email, emailVerified: true },
      });
      await bootstrapUserSpace(handles.prisma, user);
    });
  }

  function sentCode() {
    return sent.map(({ text }) => text.match(/\b\d{6}\b/)?.[0]).find(Boolean)!;
  }

  /** Completes a provider round trip and returns where it lands. */
  async function useProvider(path: "sign-in/social" | "link-social", email: string, cookie = "") {
    const started = await post(path, { provider: "google", callbackURL: "/app" }, cookie);
    const { searchParams } = new URL(((await started.json()) as { url: string }).url);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const { hostname } = new URL(input instanceof Request ? input.url : String(input));
        if (hostname === "oauth2.googleapis.com")
          return Response.json({
            access_token: "fixture-access",
            token_type: "Bearer",
            expires_in: 300,
            id_token: idToken({
              sub: `subject-${email}`,
              email,
              email_verified: true,
              nonce: searchParams.get("nonce"),
            }),
          });
        return Response.json({
          keys: [
            { ...signingKey.publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" },
          ],
        });
      }),
    );
    const finished = await handles.app.request(
      `/api/auth/callback/google?code=fixture&state=${searchParams.get("state")}`,
      { headers: { cookie: [cookie, cookiesFrom(started)].filter(Boolean).join("; ") } },
    );
    return finished.headers.get("location");
  }

  it("offers first-account setup with registration closed", async () => {
    expect(await (await handles.app.request("/api/auth/capabilities")).json()).toMatchObject({
      firstAccountSetup: true,
      registrationOpen: false,
    });
  });

  it("refuses an unissued setup token", async () => {
    expect((await claim("A".repeat(43))).status).toBe(403);
  });

  it("refuses a truncated setup token as an invalid link", async () => {
    const token = await issueToken();
    expect((await claim(token.slice(0, -1))).status).toBe(403);
  });

  it("expires setup links after fifteen minutes", async () => {
    const token = await issueToken(Date.now() - 15 * 60 * 1000);
    expect((await claim(token)).status).toBe(403);
  });

  it("replaces earlier setup links when issuing a new one", async () => {
    const previous = await issueToken();
    const current = await issueToken();
    expect((await claim(previous)).status).toBe(403);
    expect((await claim(current)).status).toBe(204);
  });

  it("does not issue a setup link for a completed deployment", async () => {
    await runAsSystem("mark first-account setup complete for the fixture", () =>
      handles.prisma.deploymentSettings.update({
        where: { id: "default" },
        data: { firstAccountCreatedAt: new Date() },
      }),
    );
    expect(await issueFirstAccountLink(handles.prisma, webOrigin)).toBeNull();
  });

  it("does not issue a setup link when an account already exists", async () => {
    await runAsSystem("add an account to the setup fixture", () =>
      handles.prisma.user.create({
        data: { id: "first-account-fixture", name: "Fixture", email: account.email },
      }),
    );
    expect(await issueFirstAccountLink(handles.prisma, webOrigin)).toBeNull();
  });

  it("allows setup when only an internal messaging identity exists", async () => {
    await runAsSystem("add a messaging identity to the setup fixture", () =>
      handles.prisma.user.create({
        data: { id: "first-account-messaging-fixture", name: "Fixture", email: messagingEmail },
      }),
    );
    expect((await claim(await issueToken())).status).toBe(204);
  });

  it("rejects reserved email addresses without consuming the link", async () => {
    const token = await issueToken();
    const response = await claim(token, { email: "owner@messaging.invalid", password });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "EMAIL_NOT_AVAILABLE" });
    expect((await claim(token)).status).toBe(204);
  });

  it("identifies an invalid email without consuming the link", async () => {
    const token = await issueToken();
    const response = await claim(token, { email: "owner..team@example.test", password });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "INVALID_EMAIL" });
    expect((await claim(token)).status).toBe(204);
  });

  it("identifies a password outside the length bounds without consuming the link", async () => {
    const token = await issueToken();
    const short = await claim(token, {
      email: account.email,
      password: "a".repeat(MIN_FIRST_ACCOUNT_PASSWORD_LENGTH - 1),
    });
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({
      code: "PASSWORD_TOO_SHORT",
      minLength: MIN_FIRST_ACCOUNT_PASSWORD_LENGTH,
    });
    const long = await claim(token, {
      email: account.email,
      password: "a".repeat(MAX_PASSWORD_LENGTH + 1),
    });
    expect(long.status).toBe(400);
    expect(await long.json()).toEqual({ code: "PASSWORD_TOO_LONG" });
    expect(
      (
        await claim(token, {
          email: account.email,
          password: "a".repeat(MIN_FIRST_ACCOUNT_PASSWORD_LENGTH),
        })
      ).status,
    ).toBe(204);
  });

  it("honors the configured password breach check", async () => {
    const breachedPassword = "fake-breached-password-123";
    // The synthetic breach-service response for the test password above.
    const range = "CA2E5BF2CFF8CED9EFE3626810AC716C377:42";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(range)),
    );
    const response = await claim(await issueToken(), { ...account, password: breachedPassword });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "PASSWORD_COMPROMISED" });
  });

  it("rejects concurrent claims before they can do password work", async () => {
    const lookup = deferred<Response>();
    const fetch = vi.fn(() => lookup.promise);
    vi.stubGlobal("fetch", fetch);
    const token = await issueToken();
    const pending = claim(token);
    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      expect((await claim(token, { email: otherEmail, password })).status).toBe(429);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      lookup.resolve(new Response(""));
      expect((await pending).status).toBe(204);
    }
  });

  it("makes the first account, and no later claim, a server admin", async () => {
    const token = await issueToken();
    expect((await claim(token)).status).toBe(204);
    expect((await claim(token, { email: otherEmail, password })).status).toBe(409);
    const users = await runAsSystem("read first-account admin grants", () =>
      handles.prisma.user.findMany({
        where: { email: { in: [account.email, otherEmail] } },
        select: { email: true, serverAdmin: true },
      }),
    );
    expect(users).toEqual([{ email: account.email, serverAdmin: true }]);
  });

  it("creates credentials the first account can sign in with", async () => {
    expect((await claim(await issueToken())).status).toBe(204);
    expect((await post("sign-in/email", account)).status).toBe(200);
  });

  it("adds a provider to the first account only when its owner links it", async () => {
    const credentials = { email: hostedEmail, password };
    expect((await claim(await issueToken(), credentials)).status).toBe(204);
    await createVerifiedAccount(otherHostedEmail);

    expect(await useProvider("sign-in/social", otherHostedEmail)).toBe("/app");
    expect(await useProvider("sign-in/social", hostedEmail)).toContain("error=account_not_linked");

    const session = cookiesFrom(await post("sign-in/email", credentials));
    expect(await useProvider("link-social", hostedEmail, session)).toBe("/app");
    expect(await useProvider("sign-in/social", hostedEmail)).toBe("/app");
  });

  it("keeps an unconfirmed first account closed to provider sign-in after its admin grant is revoked", async () => {
    expect((await claim(await issueToken(), { email: hostedEmail, password })).status).toBe(204);
    await runAsSystem("revoke the first account's admin grant", () =>
      handles.prisma.user.update({
        where: { email: hostedEmail },
        data: { serverAdmin: false },
      }),
    );
    expect(await useProvider("sign-in/social", hostedEmail)).toContain("error=account_not_linked");
  });

  it("sends the first account no sign-in email until its owner confirms the address", async () => {
    expect((await claim(await issueToken())).status).toBe(204);
    await createVerifiedAccount(otherEmail);
    const requestEmails = (email: string, cookie = "") =>
      Promise.all(
        [
          post("request-password-reset", { email }, cookie),
          post("email-otp/send-verification-otp", { email, type: "sign-in" }, cookie),
        ].map(async (pending) => {
          const response = await pending;
          return { status: response.status, body: await response.json() };
        }),
      );
    const signInWithCode = (email: string, otp: string, cookie = "") =>
      post("sign-in/email-otp", { email, otp }, cookie);
    const { id } = await runAsSystem("read the first account", () =>
      handles.prisma.user.findUniqueOrThrow({ where: { email: account.email } }),
    );
    const usableSecrets = () =>
      handles.prisma.verification.count({
        where: { OR: [{ value: id }, { identifier: `sign-in-otp-${account.email}` }] },
      });

    // An ordinary account still gets both, and its session does not count as the first account's.
    await requestEmails(otherEmail);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const otherSession = cookiesFrom(await signInWithCode(otherEmail, sentCode()));
    const unknown = await requestEmails("nobody@example.test");
    expect(await requestEmails(account.email)).toEqual(unknown);
    expect(await requestEmails(account.email, otherSession)).toEqual(unknown);
    expect(await usableSecrets()).toBe(0);
    expect(sent.map(({ to }) => to)).toEqual([otherEmail, otherEmail]);

    // The owner asks for a code while signed in, and only that session can use it.
    sent.length = 0;
    const session = cookiesFrom(await post("sign-in/email", account));
    await requestEmails(account.email, session);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const code = sentCode();
    const refused = await signInWithCode(account.email, code);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "INVALID_OTP" });
    expect((await signInWithCode(account.email, code, otherSession)).status).toBe(400);
    const malformed = async (email: string) => (await post("sign-in/email-otp", { email })).json();
    expect(await malformed(account.email)).toEqual(await malformed(otherEmail));
    await post("sign-out", {}, otherSession);
    const signedOut = await post(
      "email-otp/send-verification-otp",
      { email: account.email, type: "sign-in" },
      otherSession,
    );
    expect(signedOut.headers.getSetCookie()).toEqual([]);
    expect((await signInWithCode(account.email, code, session)).status).toBe(200);

    sent.length = 0;
    await requestEmails(account.email);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect((await signInWithCode(account.email, sentCode())).status).toBe(200);
  });

  it("records the new account's signup in the audit log", async () => {
    expect((await claim(await issueToken())).status).toBe(204);
    const signups = await runAsSystem("read the first-account signup event", async () => {
      const { id } = await handles.prisma.user.findUniqueOrThrow({
        where: { email: account.email },
      });
      return handles.prisma.securityEvent.findMany({
        where: { type: "auth.sign_up", userId: id },
        select: { metadata: true },
      });
    });
    expect(signups).toEqual([{ metadata: { via: "/first-account", serverAdmin: true } }]);
  });

  it("keeps setup closed after deleting the first account", async () => {
    const token = await issueToken();
    expect((await claim(token)).status).toBe(204);
    await runAsSystem("delete the first-account fixture", () =>
      handles.prisma.user.delete({ where: { email: account.email } }),
    );
    expect((await claim(token)).status).toBe(409);
  });
});
