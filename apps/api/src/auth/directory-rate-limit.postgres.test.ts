import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeSandboxProvider } from "@rakazo/adapters";
import { asSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppHandles } from "../app.js";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const describePostgres = databaseUrl ? describe : describe.skip;
const webOrigin = "http://127.0.0.1:5173";
const token = "scim-test-token-0123456789abcdef0123456789";

describePostgres("rate limits with directory provisioning on (PostgreSQL)", () => {
  let handles: AppHandles;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-directory-limit-"));
    // Both limiters are off outside production.
    vi.stubEnv("NODE_ENV", "production");
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      contentEncryption: true,
      sandboxProvider: "docker",
      sandbox: new FakeSandboxProvider(),
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin,
      authUrl: webOrigin,
      authSecret: "directory-test-secret-with-32-characters",
      scimBearerToken: token,
    });
  });
  afterAll(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await handles?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("keeps a sign-in limit in force while the directory syncs", async () => {
    const signIn = () =>
      handles.app.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: { origin: webOrigin, "content-type": "application/json" },
        body: JSON.stringify({ email: "nobody@example.test", password: "wrong-password-123" }),
      });
    const sync = () =>
      handles.app.request("/api/auth/scim/v2/Users", {
        headers: { authorization: `Bearer ${token}` },
      });
    const counters = () =>
      asSystem(handles.prisma).rateLimit.findMany({ where: { key: { contains: "/sign-in/" } } });

    vi.useFakeTimers({ toFake: ["Date"] });
    for (let attempt = 0; attempt < 10; attempt++) expect((await signIn()).status).toBe(401);
    expect((await signIn()).status).toBe(429);
    const before = await counters();
    expect(before).toHaveLength(1);

    expect((await sync()).status).toBe(200);
    // Past the directory's window, well inside the sign-in one.
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await sync()).status).toBe(200);

    expect(await counters()).toEqual(before);
    expect((await signIn()).status).toBe(429);
  });

  it("caps sign-in attempts per target email across rotating client IPs in Postgres", async () => {
    const signIn = (ip: string, email: string) =>
      handles.app.request(
        "/api/auth/sign-in/email",
        {
          method: "POST",
          headers: {
            origin: webOrigin,
            "content-type": "application/json",
            "x-forwarded-for": ip,
          },
          body: JSON.stringify({ email, password: "wrong-password-123" }),
        },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );

    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 10; i++) {
      expect((await signIn(`198.51.100.${i + 1}`, "distributed@example.test")).status).toBe(401);
    }

    const blocked = await signIn("203.0.113.42", "DISTRIBUTED@example.test");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);

    expect((await signIn("203.0.113.43", "someone-else@example.test")).status).toBe(401);

    vi.setSystemTime(Date.now() + 15 * 60_000);
    expect((await signIn("203.0.113.44", "distributed@example.test")).status).toBe(401);
  });
});
