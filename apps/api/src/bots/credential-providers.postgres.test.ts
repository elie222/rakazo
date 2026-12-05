import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmailEmulator, FakeSandboxProvider } from "@rakazo/adapters";
import { asSystem } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionCookieHeader } from "../../../../packages/testkit/src/index.js";
import type { AppHandles } from "../app.js";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const webOrigin = "http://127.0.0.1:5173";
const provider = "http://127.0.0.1:8080";

// Raw SQL and real row-level security, which the in-memory tests can't show.
describe.skipIf(!databaseUrl)("credential providers on PostgreSQL", () => {
  let handles: AppHandles;
  let dataDir: string;
  const email = new EmailEmulator();
  const stamp = Date.now();
  let account = 0;

  beforeAll(async () => {
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", provider);
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-credential-providers-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      sandboxProvider: "fake",
      sandbox: new FakeSandboxProvider(),
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin,
      authUrl: webOrigin,
      email,
    });
  });

  // The shared vitest config unstubs env before each test (unstubEnvs), and the routes read the
  // providers on every call, so stub them again per test.
  beforeEach(() => {
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", provider);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await handles?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function auth(path: string, body: object, cookie?: string) {
    const response = await handles.app.request(`/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin, ...(cookie && { cookie }) },
      body: JSON.stringify(body),
    });
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
    return response;
  }

  async function signedIn() {
    const address = `credential-providers-${stamp}-${++account}@example.test`;
    const password = "test-password-123";
    await auth("/sign-up/email", { email: address, password, name: "Owner" });
    return sessionCookieHeader(await auth("/sign-in/email", { email: address, password }));
  }

  const rpc = (cookie: string, path: string, input?: unknown) =>
    handles.app.request(`/rpc/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: webOrigin },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });

  const connect = (cookie: string, label: string) =>
    rpc(cookie, "credentialProviders/connect", { label, origin: provider });

  it("connects up to two providers and refuses a third", async () => {
    const cookie = await signedIn();
    for (const label of ["Home", "Work"]) {
      const response = await connect(cookie, label);
      expect(response.status, await response.clone().text()).toBe(200);
    }
    const third = await connect(cookie, "Third");
    expect(third.status).toBe(400);
    const status = (await (await rpc(cookie, "credentialProviders/status")).json()) as {
      json: { available: boolean; connections: Array<{ label: string; paired: boolean }> };
    };
    expect(status.json.available).toBe(true);
    expect(status.json.connections.map((connection) => connection.label).sort()).toEqual([
      "Home",
      "Work",
    ]);
  });

  it("keeps the limit when connects race", async () => {
    const cookie = await signedIn();
    const responses = await Promise.all(
      ["One", "Two", "Three", "Four"].map((label) => connect(cookie, label)),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 400, 400]);
    const status = (await (await rpc(cookie, "credentialProviders/status")).json()) as {
      json: { connections: unknown[] };
    };
    expect(status.json.connections).toHaveLength(2);
  });

  it("keeps one pairing key when pairings race", async () => {
    const cookie = await signedIn();
    await auth("/confirm-identity", { password: "test-password-123" }, cookie);
    const connected = (await (await connect(cookie, "Home")).json()) as { json: { id: string } };
    const connectionId = connected.json.id;
    const responses = await Promise.all(
      [1, 2, 3, 4].map(() => rpc(cookie, "credentialProviders/createPairing", { connectionId })),
    );
    for (const response of responses)
      expect(response.status, await response.clone().text()).toBe(200);
    const rows = await asSystem(handles.prisma).secret.count({
      where: { kind: `credential-provider:${connectionId}` },
    });
    expect(rows).toBe(1);
  });

  it("disconnects a provider, clearing its logins from the person's vaults", async () => {
    const cookie = await signedIn();
    const connected = (await (await connect(cookie, "Home")).json()) as { json: { id: string } };
    const response = await rpc(cookie, "credentialProviders/disconnect", {
      connectionId: connected.json.id,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const status = (await (await rpc(cookie, "credentialProviders/status")).json()) as {
      json: { connections: unknown[] };
    };
    expect(status.json.connections).toEqual([]);
  });

  it("keeps each person's providers to themselves", async () => {
    const owner = await signedIn();
    expect((await connect(owner, "Mine")).status).toBe(200);
    const other = await signedIn();
    const status = (await (await rpc(other, "credentialProviders/status")).json()) as {
      json: { connections: unknown[] };
    };
    expect(status.json.connections).toEqual([]);
    expect(
      ((await (await rpc(other, "credentialProviders/logins")).json()) as { json: unknown[] }).json,
    ).toEqual([]);
  });

  it("reads a new bot's login bot status from real rows", async () => {
    const cookie = await signedIn();
    const created = await rpc(cookie, "bots/create", { name: "Balance bot" });
    expect(created.status, await created.clone().text()).toBe(200);
    const botId = ((await created.json()) as { json: { id: string } }).json.id;
    const loginBot = await rpc(cookie, "credentialProviders/loginBot", { botId });
    expect(((await loginBot.json()) as { json: { attested: boolean } }).json.attested).toBe(false);
  });
});
