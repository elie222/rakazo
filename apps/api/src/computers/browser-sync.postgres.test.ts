import { randomUUID } from "node:crypto";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { PageBrowserCommand } from "@rakazo/adapter-kit";
import {
  authenticateBrowserSyncToken,
  clearRunningSpaceBrowsers,
  EncryptedSecretStore,
  FakeSandboxProvider,
  hydrateSyncedBrowserSession,
  revokeMemberBrowserSync,
  toComputerRef,
  upsertBrowserSyncSites,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, createThreadEvents, runAsTenant } from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";
import { mountBrowserSync } from "./browser-sync-http.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

const TEST_ENCRYPTION_KEY = "test-browser-sync-encryption-key-0123456789";

describePostgres("browser sync (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  const organizations: string[] = [];
  const users: string[] = [];
  const publishSpaceChange = vi.fn(async () => undefined);

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    system = asSystem(prisma);
  });

  afterAll(async () => {
    if (prisma) {
      await system.organization.deleteMany({ where: { id: { in: organizations } } });
      await system.user.deleteMany({ where: { id: { in: users } } });
      await system.rateLimit.deleteMany({ where: { key: { startsWith: "bsync:" } } });
      await prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function seedSpace() {
    const id = randomUUID();
    const userId = `u-${id}`;
    const orgId = `org-${id}`;
    const spaceId = `sp-${id}`;
    users.push(userId);
    organizations.push(orgId);
    const now = new Date();
    await system.user.create({
      data: {
        id: userId,
        email: `bs-${id}@example.test`,
        name: "Owner",
        createdAt: now,
        updatedAt: now,
      },
    });
    await system.organization.create({
      data: { id: orgId, name: "Home Org", slug: `org-${id}`, createdAt: now },
    });
    await system.space.create({
      data: { id: spaceId, organizationId: orgId, name: "Home", createdByUserId: userId },
    });
    await system.member.create({
      data: { id: `m-${id}`, organizationId: orgId, userId, role: "owner", createdAt: now },
    });
    await system.spaceMember.create({
      data: {
        id: `sm-${id}`,
        spaceId,
        organizationId: orgId,
        userId,
        role: "owner",
        createdAt: now,
      },
    });
    return {
      userId,
      orgId,
      spaceId,
      actor: {
        userId,
        spaceId,
        email: `bs-${id}@example.test`,
        isDeploymentOwner: false,
      } satisfies Actor,
    };
  }

  async function addMember(orgId: string, spaceId: string, role: "owner" | "member") {
    const id = randomUUID();
    const userId = `u-${id}`;
    users.push(userId);
    const now = new Date();
    await system.user.create({
      data: {
        id: userId,
        email: `bs-${id}@example.test`,
        name: role,
        createdAt: now,
        updatedAt: now,
      },
    });
    await system.member.create({
      data: { id: `m-${id}`, organizationId: orgId, userId, role, createdAt: now },
    });
    await system.spaceMember.create({
      data: {
        id: `sm-${id}`,
        spaceId,
        organizationId: orgId,
        userId,
        role,
        createdAt: now,
      },
    });
    return {
      userId,
      actor: {
        userId,
        spaceId,
        email: `bs-${id}@example.test`,
        isDeploymentOwner: false,
      } satisfies Actor,
    };
  }

  async function seedComputer(
    spaceId: string,
    userId: string,
    scope: "member" | "dedicated" | "team",
  ) {
    const id = `comp-${randomUUID()}`;
    const homeKey = `home:${id}`;
    const providerRef = `ref-${id}`;
    await system.computer.create({
      data: {
        id,
        spaceId,
        userId,
        kind: "docker",
        scope,
        scopeKey: `${scope}:${spaceId}:${id}`,
        homeKey,
        providerRef,
        state: "running",
      },
    });
    // Match real production ComputerRef shape (id = providerRef, botId = homeKey).
    return toComputerRef({ homeKey, kind: "docker", providerRef });
  }

  function makeRpc(browserSyncEnabled: boolean) {
    const secrets = new EncryptedSecretStore(TEST_ENCRYPTION_KEY);
    const deps = {
      prisma,
      secrets,
      sandbox: new FakeSandboxProvider(),
      events: { ...createThreadEvents(prisma), publishSpaceChange },
      env: {
        webOrigin: "http://127.0.0.1:3000",
        apiUrl: "http://127.0.0.1:3001",
        sandboxProvider: "fake",
        screenProxySecret: "screen-secret",
        invitationRecipientKey: "invite-key",
        browserSyncEnabled,
      },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps), {
      clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
    });
    return async (actor: Actor, path: string, input?: unknown) => {
      const response = await runAsTenant(actor, async () => {
        const res = await handler.handle(
          new Request(`http://127.0.0.1:3001/rpc/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input === undefined ? {} : { json: input }),
          }),
          { prefix: "/rpc", context: { actor } },
        );
        return res.response!;
      });
      return { status: response.status, body: (await response.json()) as { json?: unknown } };
    };
  }

  it("blocks RPC and HTTP browser sync when disabled (Cloud default)", async () => {
    const { actor } = await seedSpace();
    const rpc = makeRpc(false);
    const status = await rpc(actor, "browserSync/status");
    expect(status.status).toBe(200);
    expect(status.body.json).toEqual({ enabled: false, connection: null, sites: [] });

    const connect = await rpc(actor, "browserSync/connect", {});
    expect(connect.status).toBe(403);

    const app = new Hono();
    mountBrowserSync(app, {
      enabled: false,
      prisma,
      encryptionKey: TEST_ENCRYPTION_KEY,
      events: { publishSpaceChange },
    });
    const res = await app.request("/api/browser-sync/status");
    expect(res.status).toBe(403);
  });

  it("enforces Chrome-side consent, parent/excluded cookie boundaries, computer isolation, fail-closed cleanup, and revocation", async () => {
    const { actor, orgId, spaceId, userId } = await seedSpace();
    const rpc = makeRpc(true);
    const app = new Hono();
    mountBrowserSync(app, {
      enabled: true,
      prisma,
      encryptionKey: TEST_ENCRYPTION_KEY,
      events: { publishSpaceChange },
    });

    // 1. Connect starts in empty allowlist with pairedAt = null until Chrome calls status.
    const connected = await rpc(actor, "browserSync/connect", { name: "Work Chrome" });
    expect(connected.status).toBe(200);
    const connResult = connected.body.json as {
      connection: { id: string; mode: string; allowedHosts: string[]; pairedAt: string | null };
      token: string;
      connectionCode: string;
    };
    expect(connResult.connectionCode.startsWith("rks1_")).toBe(true);
    expect(connResult.token.startsWith("rks_")).toBe(true);
    expect(connResult.connection.mode).toBe("allowlist");
    expect(connResult.connection.allowedHosts).toEqual([]);
    expect(connResult.connection.pairedAt).toBeNull();

    // First extension status call marks the connection as paired.
    const firstStatus = await app.request("/api/browser-sync/status", {
      headers: { Authorization: `Bearer ${connResult.token}` },
    });
    expect(firstStatus.status).toBe(200);
    const firstStatusJson = (await firstStatus.json()) as {
      connection: { pairedAt: string | null };
    };
    expect(firstStatusJson.connection.pairedAt).not.toBeNull();

    // Extension (local consent authority) allows example.test and excludes bank.example.test.
    const patchRes = await app.request("/api/browser-sync/config", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${connResult.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        allowedHosts: ["example.test"],
        excludedHosts: ["bank.example.test"],
      }),
    });
    expect(patchRes.status).toBe(200);

    // Reject mismatched origin/siteKey and cross-domain cookies before storage.
    const badOrigin = await app.request("/api/browser-sync/sites", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${connResult.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sites: [
          {
            siteKey: "app.example.test",
            origin: "https://other.example.test",
            cookies: [],
          },
        ],
      }),
    });
    expect(badOrigin.status).toBe(400);

    // Upload app.example.test with BOTH a host-only cookie AND a parent `.example.test` cookie
    // (which crosses excluded `bank.example.test` and must be stripped!), plus excluded bank.example.test.
    const uploadRes = await app.request("/api/browser-sync/sites", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${connResult.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sites: [
          {
            siteKey: "app.example.test",
            origin: "https://app.example.test",
            cookies: [
              {
                name: "session_id",
                value: "secret-cookie-value",
                domain: "app.example.test",
                path: "/",
                httpOnly: true,
                secure: true,
                sameSite: "Lax",
                hostOnly: true,
              },
              {
                name: "shared_parent",
                value: "must-be-stripped",
                domain: ".example.test",
                path: "/",
                httpOnly: true,
                secure: true,
                hostOnly: false,
              },
            ],
            localStorage: [{ name: "auth_token", value: "tok-123" }],
            indexedDB: [],
          },
          {
            siteKey: "bank.example.test",
            origin: "https://bank.example.test",
            cookies: [
              {
                name: "bank_sid",
                value: "never-stored",
                domain: "bank.example.test",
                path: "/",
                httpOnly: true,
                secure: true,
                hostOnly: true,
              },
            ],
          },
        ],
      }),
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as {
      accepted: number;
      skipped: number;
      sites: Array<{ siteKey: string; cookieCount: number; storageCount: number }>;
    };
    expect(uploaded.accepted).toBe(1);
    expect(uploaded.skipped).toBe(1);
    expect(uploaded.sites).toHaveLength(1);
    // Parent cookie crossing excluded bank.example.test was stripped; only host-only session_id remains.
    expect(uploaded.sites[0]).toMatchObject({
      siteKey: "app.example.test",
      cookieCount: 1,
      storageCount: 1,
    });

    // Verify ciphertext in Postgres is sealed (v2:...) and contains no plaintext secret.
    const dbRow = await system.browserSyncSite.findFirstOrThrow({
      where: { connectionId: connResult.connection.id, siteKey: "app.example.test" },
    });
    expect(dbRow.ciphertext.startsWith("v2:")).toBe(true);
    expect(dbRow.ciphertext).not.toContain("secret-cookie-value");
    expect(dbRow.ciphertext).not.toContain("tok-123");

    // 2. Computer isolation: missing Computer row fails closed, Team Computer NEVER hydrates,
    // Member Computer and single-member Dedicated Computer DO hydrate.
    const secrets = new EncryptedSecretStore(TEST_ENCRYPTION_KEY);
    const ctx = {
      spaceId,
      userId,
      botId: "bot-1",
      operationId: "op-1",
      traceId: "tr-1",
      signal: new AbortController().signal,
    };
    const calls: PageBrowserCommand[] = [];
    const sandbox = {
      pageBrowser: vi.fn(async (_c: unknown, command: PageBrowserCommand) => {
        calls.push(command);
        return { ok: true };
      }),
    };

    const missingResult = await hydrateSyncedBrowserSession(
      { browserSyncEnabled: true, prisma, secrets, sandbox },
      { id: "missing-comp", botId: "bot-1", kind: "docker", providerRef: "ref-missing" },
      ctx,
    );
    expect(missingResult).toEqual({ hydrated: false });
    expect(calls).toHaveLength(0);

    const teamComp = await seedComputer(spaceId, userId, "team");
    const teamResult = await hydrateSyncedBrowserSession(
      { browserSyncEnabled: true, prisma, secrets, sandbox },
      teamComp,
      ctx,
    );
    expect(teamResult).toEqual({ hydrated: false });
    // Team computer reconciles clearAll on first access, never receives synced cookies.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "hydrate_session", clearAll: true, sites: [] });

    const memberComp = await seedComputer(spaceId, userId, "member");
    const dedicatedComp = await seedComputer(spaceId, userId, "dedicated");
    const memberHydrate = await hydrateSyncedBrowserSession(
      { browserSyncEnabled: true, prisma, secrets, sandbox },
      memberComp,
      ctx,
    );
    expect(memberHydrate.hydrated).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      command: "hydrate_session",
      keepOrigins: ["https://app.example.test"],
    });
    // Repeat call consults the live computer helper (force: false) so restarted Chromium instances
    // are always re-hydrated while live matching browsers return skipped: true via their UUID marker.
    const memberRepeat = await hydrateSyncedBrowserSession(
      { browserSyncEnabled: true, prisma, secrets, sandbox },
      memberComp,
      ctx,
    );
    expect(memberRepeat.hydrated).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toMatchObject({
      command: "hydrate_session",
      force: false,
      revision: memberHydrate.revision,
    });

    const dedicatedSingle = await hydrateSyncedBrowserSession(
      { browserSyncEnabled: true, prisma, secrets, sandbox },
      dedicatedComp,
      ctx,
    );
    expect(dedicatedSingle.hydrated).toBe(true);
    expect(calls).toHaveLength(4);

    // 3. Second owner joins: dedicated computer becomes ineligible and clears;
    // second owner CANNOT pause or remove sites on first owner's connection.
    const secondOwner = await addMember(orgId, spaceId, "owner");
    const dedicatedAfterJoin = await hydrateSyncedBrowserSession(
      { browserSyncEnabled: true, prisma, secrets, sandbox },
      dedicatedComp,
      ctx,
    );
    expect(dedicatedAfterJoin).toEqual({ hydrated: false });
    expect(calls[calls.length - 1]).toMatchObject({
      command: "hydrate_session",
      clearAll: true,
      sites: [],
    });

    const otherOwnerPause = await rpc(secondOwner.actor, "browserSync/update", { paused: true });
    expect(otherOwnerPause.status).toBe(403);
    const otherOwnerRemove = await rpc(secondOwner.actor, "browserSync/removeSite", {
      siteKey: "app.example.test",
    });
    expect(otherOwnerRemove.status).toBe(403);

    // 4. Disabling BROWSER_SYNC_ENABLED still reconciles cleanup AND fails closed if CDP clear fails.
    const failingSandbox = {
      pageBrowser: vi.fn(async () => ({
        ok: false,
        cleanupFailed: true,
        error: "CDP unavailable",
      })),
    };
    await expect(
      hydrateSyncedBrowserSession(
        { browserSyncEnabled: false, prisma, secrets, sandbox: failingSandbox },
        memberComp,
        ctx,
      ),
    ).rejects.toBeInstanceOf(ClientError);

    // Partial revocation (while another site remains) also fails closed when removed-origin clear fails.
    await expect(
      hydrateSyncedBrowserSession(
        { browserSyncEnabled: true, prisma, secrets, sandbox: failingSandbox },
        memberComp,
        ctx,
      ),
    ).rejects.toBeInstanceOf(ClientError);

    // Proactive clearRunningSpaceBrowsers targets production ComputerRef (id = providerRef, botId = homeKey).
    const clearCalls: Array<{ refId: string; refBotId: string; ctxBotId?: string }> = [];
    await clearRunningSpaceBrowsers(
      {
        prisma,
        sandbox: {
          pageBrowser: vi.fn(async (ref, _cmd, callCtx) => {
            clearCalls.push({ refId: ref.id, refBotId: ref.botId, ctxBotId: callCtx.botId });
            return { ok: true };
          }),
        },
      },
      spaceId,
    );
    expect(
      clearCalls.some((c) => c.refId === memberComp.providerRef && c.refBotId === memberComp.botId),
    ).toBe(true);

    // 5. Removing parent host `example.test` prunes descendant `app.example.test`.
    const removeParent = await rpc(actor, "browserSync/removeSite", { siteKey: "example.test" });
    expect(removeParent.status).toBe(200);
    expect((removeParent.body.json as { sites: unknown[] }).sites).toHaveLength(0);

    // 6. Member departure revokes connection so extension token returns 401.
    expect(await revokeMemberBrowserSync(prisma, spaceId, userId)).toBe(true);
    const afterDeparture = await app.request("/api/browser-sync/status", {
      headers: { Authorization: `Bearer ${connResult.token}` },
    });
    expect(afterDeparture.status).toBe(401);
  });

  it("refuses the extension once its owner's account is deactivated", async () => {
    const { actor, userId, spaceId } = await seedSpace();
    const app = new Hono();
    mountBrowserSync(app, {
      enabled: true,
      prisma,
      encryptionKey: TEST_ENCRYPTION_KEY,
      events: { publishSpaceChange },
    });
    const connected = await makeRpc(true)(actor, "browserSync/connect", {});
    const { token } = connected.body.json as { token: string };
    const status = async () =>
      (
        await app.request("/api/browser-sync/status", {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status;
    expect(await status()).toBe(200);
    const authenticated = await authenticateBrowserSyncToken(prisma, token);
    expect(authenticated).not.toBeNull();

    await system.user.update({ where: { id: userId }, data: { deactivatedAt: new Date() } });

    // The account keeps its own Space, so ownership alone does not refuse it.
    expect(await system.spaceMember.count({ where: { spaceId, userId, role: "owner" } })).toBe(1);
    expect(await status()).toBe(401);
    // An upload that was already authenticated when the account was turned off stores nothing.
    const site = {
      siteKey: "app.example.test",
      origin: "https://app.example.test",
      cookies: [],
      localStorage: [],
      indexedDB: [],
    };
    await expect(
      upsertBrowserSyncSites(
        prisma,
        new EncryptedSecretStore(TEST_ENCRYPTION_KEY),
        { ...authenticated!, allowedHosts: ["example.test"] },
        [site],
      ),
    ).rejects.toMatchObject({ kind: "UNAUTHORIZED" });
    expect(await system.browserSyncSite.count({ where: { spaceId } })).toBe(0);
  });
});
