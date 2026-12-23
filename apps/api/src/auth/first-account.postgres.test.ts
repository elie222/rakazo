import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeSandboxProvider } from "@rakazo/adapters";
import { deferred } from "@rakazo/core/test-async";
import { runAsSystem } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { issueFirstAccountLink } from "./first-account-link.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const webOrigin = "http://127.0.0.1:5173";
const password = "fake-owner-password-123";
const account = { email: "first@example.test", password };
const otherEmail = "second@example.test";
const messagingEmail = "msg-fixture@messaging.invalid";

describe.skipIf(!databaseUrl)("first-account setup", () => {
  let dataDir: string | undefined;
  let handles: Awaited<ReturnType<typeof createApp>>;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-first-account-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      firstAccountSetup: true,
      breachedPasswordCheck: true,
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
    await runAsSystem("reset first-account fixtures", async () => {
      await handles.prisma.user.deleteMany({
        where: { email: { in: [account.email, otherEmail, messagingEmail] } },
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

  function post(path: string, body: object) {
    return handles.app.request(`/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin },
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
