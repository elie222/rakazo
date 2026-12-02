import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeSandboxProvider } from "@rakazo/adapters";
import { runAsSystem } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { firstAccountLink } from "./first-account-link.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

it.skipIf(!databaseUrl)("a signed first-account link admits exactly one claim", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "rakazo-first-account-"));
  const webOrigin = "http://127.0.0.1:5173";
  const authSecret = "first-account-test-secret-at-least-32-characters";
  const handles = await createApp({
    databaseUrl: databaseUrl!,
    dataDir,
    firstAccountSetup: true,
    breachedPasswordCheck: true,
    signupsEnabled: "false",
    authSecret,
    authUrl: webOrigin,
    webOrigin,
    sandbox: new FakeSandboxProvider(),
    wakeupDriver: "memory",
  });
  const post = (path: string, body: object) =>
    handles.app.request(`/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin },
      body: JSON.stringify(body),
    });
  const token = new URLSearchParams(firstAccountLink(webOrigin, authSecret).hash.slice(1)).get(
    "setup",
  );
  const password = "fake-owner-password-123";
  const breachedPassword = "fake-breached-password-123";
  const breachedHash = createHash("sha1").update(breachedPassword).digest("hex").toUpperCase();
  const accounts = ["first@example.test", "second@example.test"].map((email) => ({
    email,
    password,
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(`${breachedHash.slice(5)}:42`)),
  );
  try {
    expect(await (await handles.app.request("/api/auth/capabilities")).json()).toMatchObject({
      firstAccountSetup: true,
      registrationOpen: false,
    });
    expect((await post("first-account", { ...accounts[0], token: "invalid" })).status).toBe(403);
    const reserved = await post("first-account", {
      email: "owner@messaging.invalid",
      password,
      token,
    });
    expect(reserved.status).toBe(400);
    expect(await reserved.json()).toEqual({ code: "EMAIL_NOT_AVAILABLE" });
    const breached = await post("first-account", {
      ...accounts[0],
      password: breachedPassword,
      token,
    });
    expect(breached.status).toBe(400);
    expect(await breached.json()).toEqual({ code: "PASSWORD_COMPROMISED" });
    const claims = await Promise.all(
      accounts.map((account) => post("first-account", { ...account, token })),
    );
    expect(claims.map((claim) => claim.status).sort()).toEqual([204, 409]);
    const winner = accounts[claims.findIndex((claim) => claim.status === 204)]!;
    const signups = await runAsSystem("read the first-account signup event", () =>
      handles.prisma.securityEvent.findMany({
        where: { type: "auth.sign_up" },
        select: { userId: true, metadata: true },
      }),
    );
    expect(signups).toEqual([{ userId: expect.any(String), metadata: { via: "/first-account" } }]);
    expect((await post("sign-in/email", winner)).status).toBe(200);
    await runAsSystem("delete the first-account fixture", () =>
      handles.prisma.user.delete({ where: { email: winner.email } }),
    );
    expect((await post("first-account", { ...winner, token })).status).toBe(409);
  } finally {
    vi.unstubAllGlobals();
    await handles.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
