import { randomUUID } from "node:crypto";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { TransactionalEmail } from "@rakazo/adapter-kit";
import type { ProtectedBrowserLauncher } from "@rakazo/adapters";
import { EncryptedSecretStore, ProtectedBrowserError } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  acceptOrganizationInvitation,
  addOrganizationMember,
  asSystem,
  assertNoOwnedOrganizationWithMembers,
  claimSpacesLeavingWithAccount,
  createDb,
  createThreadEvents,
  installAuditEventStore,
  leaveOrganizationSpaces,
  lockOrganizationJoin,
  lockOrganizationMembers,
  MAX_SPACES_PER_MEMBER,
  OrganizationAdminRequiredError,
  OwnedOrganizationHasMembersError,
  publishOrganizationChange,
  revokeOrganizationMember,
  runAsTenant,
} from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mountArtifactHttpRoutes } from "../content/artifact-routes.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

const webOrigin = "https://app.example.test";

describePostgres("organization members and invitations (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let handler: RPCHandler<Record<string, unknown>>;
  const encryption = new EncryptedSecretStore("fake-organization-session-key");
  const siteStorage = {
    cookies: [],
    origins: [
      {
        origin: "https://example.test",
        localStorage: [{ name: "session", value: "fake-session-value" }],
      },
      {
        origin: "https://unrelated.example.test",
        localStorage: [{ name: "session", value: "fake-unrelated-value" }],
      },
    ],
  };
  const launch = vi.fn<ProtectedBrowserLauncher>(async () => ({ storageState: siteStorage }));
  const signInInput = {
    url: "https://example.test/sign-in",
    usernameLabel: "Username",
    username: "fake-username",
    passwordLabel: "Password",
    password: " fake-password ",
    submitLabel: "Sign in",
    successHeading: "Account",
  };

  const syncSeats = vi.fn(async (_organizationId: string): Promise<void> => undefined);
  const publishRosterChange = vi.fn(async (_change: unknown) => undefined);
  /** The topics organization signals went to, as the fanout received them. */
  const organizationSignals: string[] = [];
  const fanout = {
    publish: async (topic: string) => {
      organizationSignals.push(topic);
    },
  };
  const sent: TransactionalEmail[] = [];
  const email = {
    send: vi.fn(async (message: TransactionalEmail) => {
      sent.push(message);
    }),
    describe: () => ({ id: "test" }),
  };
  const users: string[] = [];
  const organizations: string[] = [];

  type Person = { id: string; email: string; organizationId: string; actor: Actor };

  async function person(
    name: string,
    { verified = true, domain = "example.test" } = {},
  ): Promise<Person> {
    const id = `org-${name.replaceAll(" ", "-").toLowerCase()}-${randomUUID()}`;
    const address = `${id}@${domain}`;
    users.push(id);
    organizations.push(id);
    const createdAt = new Date();
    await system.user.create({ data: { id, name, email: address, emailVerified: verified } });
    await system.organization.create({ data: { id, name: "Personal", slug: id, createdAt } });
    await system.member.create({
      data: { id: `m-${id}`, organizationId: id, userId: id, role: "owner", createdAt },
    });
    await system.space.create({
      data: { id, organizationId: id, name: "Personal", isDefault: true, createdByUserId: id },
    });
    await system.spaceMember.create({
      data: {
        id: `sm-${id}`,
        spaceId: id,
        organizationId: id,
        userId: id,
        role: "owner",
        createdAt,
      },
    });
    return {
      id,
      email: address,
      organizationId: id,
      actor: { userId: id, spaceId: id, email: address, isDeploymentOwner: false },
    };
  }

  async function call(actor: Actor, path: string, input: unknown, signal?: AbortSignal) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: input }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    const body = (await response!.json()) as { json: Record<string, unknown> };
    return { status: response!.status, json: body.json };
  }

  async function invite(inviter: Person, organizationId: string, address: string) {
    const created = await call(inviter.actor, "organizations/invitations/create", {
      organizationId,
      email: address,
    });
    expect(created.status).toBe(200);
    return new URL(created.json.url as string).pathname.split("/").at(-1)!;
  }

  it("backs up an invited seat when checkout commits while acceptance waits", async () => {
    const owner = await person("checkout");
    const invited = await person("invited");
    const { organizationId } = owner;
    const invitationId = await invite(owner, organizationId, invited.email);
    const ready = deferred<void>();
    const checkout = system.$transaction(async (tx) => {
      await tx.billingAccount.create({ data: { organizationId, customerId: randomUUID() } });
      ready.resolve();
      await vi.waitFor(async () => {
        const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity
            WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked
        `;
        expect(row?.blocked).toBe(true);
      });
    });
    await Promise.race([ready.promise, checkout]);
    await Promise.all([
      checkout,
      acceptOrganizationInvitation(system, {
        invitationId,
        userId: invited.id,
        requireVerifiedEmail: true,
      }),
    ]);
    const jobs = await system.$queryRaw`
      SELECT id FROM graphile_worker.jobs WHERE key = ${`billing.sync-seats:${organizationId}`}
    `;
    expect(jobs).toHaveLength(1);
  });

  /** Invites and accepts, returning the new member's actor in their own new Space. */
  async function join(inviter: Person, invitee: Person): Promise<Actor> {
    const invitationId = await invite(inviter, inviter.organizationId, invitee.email);
    const accepted = await call(invitee.actor, "organizations/invitations/accept", {
      invitationId,
    });
    expect(accepted.status).toBe(200);
    return { ...invitee.actor, spaceId: accepted.json.spaceId as string };
  }

  async function sharedSpace(owner: Person, name: string): Promise<string> {
    const spaceId = randomUUID();
    await system.space.create({
      data: { id: spaceId, organizationId: owner.organizationId, name, createdByUserId: owner.id },
    });
    await system.spaceMember.create({
      data: {
        id: randomUUID(),
        spaceId,
        organizationId: owner.organizationId,
        userId: owner.id,
        role: "owner",
        createdAt: new Date(),
      },
    });
    return spaceId;
  }

  function role(organizationId: string, userId: string) {
    return system.member.findUnique({
      where: { organizationId_userId: { organizationId, userId } },
      select: { role: true },
    });
  }

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    system = asSystem(prisma);
    installAuditEventStore(prisma);
    const deps = {
      prisma,
      organizationLoginBrowser: { launch, encryption },
      billing: { syncSeats },
      email,
      jobs: {
        cancel: vi.fn(async () => undefined),
        enqueue: vi.fn(async () => undefined),
        enqueueManyIn: vi.fn(async () => undefined),
      },
      events: {
        ...createThreadEvents(prisma),
        notify: vi.fn(async () => undefined),
        publishRosterChange,
        publishOrganizationChange: (organizationId: string, alsoUserIds?: readonly string[]) =>
          publishOrganizationChange(prisma, fanout as never, organizationId, alsoUserIds),
      },
      env: {
        agentRuntime: "scripted",
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin,
        screenProxySecret: "fake-test-secret",
        invitationRecipientKey: "fake-recipient-key",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-organization-members-test",
    } as unknown as RouterDeps;
    handler = new RPCHandler(createRouter(deps), {
      clientInterceptors: [
        onError((error, { path, signal }) => handleRpcError(error, path, signal)),
      ],
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await system.organization.deleteMany({ where: { id: { in: organizations } } });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
    await db.pool.end();
  });

  it("restricts organization login management to the active organization's admins", async () => {
    const owner = await person("vault-owner");
    const member = await person("vault-member");
    const memberActor = await join(owner, member);
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test/sign-in",
      botIds: [],
    });
    expect(created).toMatchObject({
      status: 200,
      json: { name: "Example account", origin: "https://example.test", botIds: [] },
    });
    expect((await call(memberActor, "organizations/vault/list", undefined)).status).toBe(403);
    const loginId = created.json.id as string;
    expect((await call(member.actor, "organizations/vault/remove", { loginId })).status).toBe(404);
    expect((await call(owner.actor, "organizations/vault/remove", { loginId })).status).toBe(200);
  });

  it("persists only same-site session data, encrypted and absent from RPC responses", async () => {
    const owner = await person("session-owner");
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    const loginId = created.json.id as string;
    const signedIn = await call(owner.actor, "organizations/vault/signIn", {
      loginId,
      ...signInInput,
    });
    expect(launch).toHaveBeenLastCalledWith(
      {
        mode: "sign-in",
        url: signInInput.url,
        steps: [
          { kind: "fill", role: "textbox", name: "Username", text: "fake-username" },
          { kind: "fill", role: "textbox", name: "Password", text: " fake-password " },
          { kind: "click", role: "button", name: "Sign in" },
          { kind: "wait", role: "heading", name: "Account" },
        ],
      },
      expect.any(AbortSignal),
    );
    expect(signedIn).toMatchObject({ status: 200, json: { id: loginId, hasSession: true } });
    expect(signedIn.json).not.toHaveProperty("sessionCipher");
    const row = await system.organizationLogin.findUniqueOrThrow({ where: { id: loginId } });
    expect(row.sessionCipher).toMatch(/^v2:/);
    const decoded = await encryption.load(row.sessionCipher!, loginId);
    expect(JSON.parse(decoded)).toEqual({ cookies: [], origins: [siteStorage.origins[0]] });
  });

  it("rejects caller-supplied browser steps before launch", async () => {
    const owner = await person("script-owner");
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    const previousCalls = launch.mock.calls.length;
    const result = await call(owner.actor, "organizations/vault/signIn", {
      loginId: created.json.id,
      ...signInInput,
      steps: [{ kind: "click", role: "button", name: "Other action" }],
    });
    expect(result.status).toBe(400);
    expect(launch.mock.calls).toHaveLength(previousCalls);
  });

  it.each(["revokeSession", "remove"] as const)(
    "audits committed session saves and %s with only safe metadata",
    async (operation) => {
      const owner = await person(`session-audit-${operation}`);
      const created = await call(owner.actor, "organizations/vault/create", {
        name: "Example account",
        origin: "https://example.test",
        botIds: [],
      });
      const loginId = created.json.id as string;
      expect(
        (await call(owner.actor, "organizations/vault/signIn", { loginId, ...signInInput })).status,
      ).toBe(200);
      expect(
        (await call(owner.actor, `organizations/vault/${operation}`, { loginId })).status,
      ).toBe(200);
      expect(
        await system.auditEvent.findMany({
          where: { organizationId: owner.organizationId, targetType: "organization_login_session" },
          select: { action: true, actorId: true, spaceId: true, metadata: true },
          orderBy: { action: "asc" },
        }),
      ).toEqual([
        {
          action: "credential.changed",
          actorId: owner.id,
          spaceId: owner.actor.spaceId,
          metadata: {
            procedure: "organizations.vault.signIn",
            kind: "organization_login_session",
            loginId,
          },
        },
        {
          action: "credential.deleted",
          actorId: owner.id,
          spaceId: owner.actor.spaceId,
          metadata: {
            procedure: `organizations.vault.${operation}`,
            kind: "organization_login_session",
            loginId,
          },
        },
      ]);
    },
  );

  it.each([
    [new ProtectedBrowserError("sign-in-rejected"), 400],
    [new ProtectedBrowserError("configuration"), 503],
    [new ProtectedBrowserError("capacity"), 503],
    [new ProtectedBrowserError("timeout"), 503],
    [new Error("fake-private-browser-output"), 500],
  ])("returns a safe status for a protected browser failure (%#)", async (error, status) => {
    const owner = await person("session-failure");
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    launch.mockRejectedValueOnce(error);
    const result = await call(owner.actor, "organizations/vault/signIn", {
      loginId: created.json.id,
      ...signInInput,
    });
    expect(result.status).toBe(status);
    expect(JSON.stringify(result.json)).not.toContain("fake-private-browser-output");
  });

  it("keeps a session revoked if a pending sign-in finishes afterward", async () => {
    const owner = await person("revoke-owner");
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    const loginId = created.json.id as string;
    const browserStarted = deferred<void>();
    const browserFinished = deferred<{ storageState: typeof siteStorage }>();
    launch.mockImplementationOnce(() => {
      browserStarted.resolve();
      return browserFinished.promise;
    });
    const pending = call(owner.actor, "organizations/vault/signIn", { loginId, ...signInInput });
    await browserStarted.promise;
    const revoked = await call(owner.actor, "organizations/vault/revokeSession", { loginId });
    browserFinished.resolve({ storageState: siteStorage });
    expect(revoked).toMatchObject({ status: 200, json: { hasSession: false } });
    expect((await pending).status).toBe(409);
    const row = await system.organizationLogin.findUniqueOrThrow({ where: { id: loginId } });
    expect(row.sessionCipher).toBeNull();
    expect(
      await system.auditEvent.count({
        where: { organizationId: owner.organizationId, action: "credential.changed" },
      }),
    ).toBe(0);
  });

  it("admits one sign-in per organization across admins and logins", async () => {
    const owner = await person("concurrent-owner");
    const admin = await person("concurrent-admin");
    const adminActor = await join(owner, admin);
    await system.member.update({
      where: { organizationId_userId: { organizationId: owner.organizationId, userId: admin.id } },
      data: { role: "admin" },
    });
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    const other = await person("concurrent-unrelated");
    const secondLogin = await call(adminActor, "organizations/vault/create", {
      name: "Second account",
      origin: "https://example.test",
      botIds: [],
    });
    const unrelatedLogin = await call(other.actor, "organizations/vault/create", {
      name: "Unrelated account",
      origin: "https://example.test",
      botIds: [],
    });
    const loginId = created.json.id as string;
    const browserStarted = deferred<void>();
    const browserFinished = deferred<{ storageState: typeof siteStorage }>();
    launch.mockImplementationOnce(() => {
      browserStarted.resolve();
      return browserFinished.promise;
    });

    const pending = call(owner.actor, "organizations/vault/signIn", { loginId, ...signInInput });
    await browserStarted.promise;
    const callsBefore = launch.mock.calls.length;
    try {
      const refused = await call(adminActor, "organizations/vault/signIn", {
        loginId: secondLogin.json.id,
        ...signInInput,
      });
      expect(refused.status).toBe(429);
      expect(launch).toHaveBeenCalledTimes(callsBefore);
      const independent = await call(other.actor, "organizations/vault/signIn", {
        loginId: unrelatedLogin.json.id,
        ...signInInput,
      });
      expect(independent.status).toBe(200);
    } finally {
      browserFinished.resolve({ storageState: siteStorage });
      await pending;
    }
    expect((await pending).status).toBe(200);
    const retried = await call(adminActor, "organizations/vault/signIn", {
      loginId: secondLogin.json.id,
      ...signInInput,
    });
    expect(retried.status).toBe(200);
  });

  it("keeps admission until a cancelled launch finishes cleanup", async () => {
    const owner = await person("cancelled-sign-in");
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    const input = { loginId: created.json.id, ...signInInput };
    const started = deferred<AbortSignal>();
    const cleanedUp = deferred<void>();
    launch.mockImplementationOnce(async (_request, signal) => {
      started.resolve(signal!);
      await cleanedUp.promise;
      signal!.throwIfAborted();
      return { storageState: siteStorage };
    });
    const request = new AbortController();
    const pending = Promise.allSettled([
      call(owner.actor, "organizations/vault/signIn", input, request.signal),
    ]);
    const signal = await started.promise;
    try {
      request.abort();
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      expect((await call(owner.actor, "organizations/vault/signIn", input)).status).toBe(429);
    } finally {
      cleanedUp.resolve();
      await pending;
    }
    await vi.waitFor(async () => {
      const rows = await system.$queryRaw<unknown[]>`
        SELECT 1 FROM leases WHERE key = ${`organization-login-sign-in:${owner.organizationId}`}
      `;
      expect(rows).toHaveLength(0);
    });
    expect((await call(owner.actor, "organizations/vault/signIn", input)).status).toBe(200);
  });

  it("rejects unauthorized sign-ins before invoking the launcher", async () => {
    const owner = await person("protected-owner");
    const member = await person("protected-member");
    const memberActor = await join(owner, member);
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    const input = { loginId: created.json.id, ...signInInput };
    const previousCalls = launch.mock.calls.length;
    expect((await call(memberActor, "organizations/vault/signIn", input)).status).toBe(403);
    expect((await call(member.actor, "organizations/vault/signIn", input)).status).toBe(404);
    expect(
      (
        await call(owner.actor, "organizations/vault/signIn", {
          ...input,
          url: "https://other.example.test",
        })
      ).status,
    ).toBe(400);
    expect(launch.mock.calls).toHaveLength(previousCalls);
  });

  it("rejects saving a sign-in after the admin loses permission", async () => {
    const owner = await person("sign-in-demoter");
    const admin = await person("sign-in-demoted");
    const actor = await join(owner, admin);
    const where = {
      organizationId_userId: { organizationId: owner.organizationId, userId: admin.id },
    };
    await system.member.update({ where, data: { role: "admin" } });
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    const loginId = created.json.id as string;
    const browserStarted = deferred<void>();
    const browserFinished = deferred<{ storageState: typeof siteStorage }>();
    launch.mockImplementationOnce(() => {
      browserStarted.resolve();
      return browserFinished.promise;
    });

    const pending = call(actor, "organizations/vault/signIn", { loginId, ...signInInput });
    await browserStarted.promise;
    try {
      await system.$transaction(async (tx) => {
        await lockOrganizationMembers(tx, owner.organizationId);
        await tx.member.update({ where, data: { role: "member" } });
      });
    } finally {
      browserFinished.resolve({ storageState: siteStorage });
    }
    expect((await pending).status).toBe(403);
    expect(
      await system.organizationLogin.findUniqueOrThrow({ where: { id: loginId } }),
    ).toMatchObject({ sessionCipher: null, sessionVersion: 0 });
  });

  it("rechecks vault write authorization after a concurrent demotion", async () => {
    const owner = await person("vault-demoter");
    const admin = await person("vault-demoted");
    const actor = await join(owner, admin);
    const where = {
      organizationId_userId: { organizationId: owner.organizationId, userId: admin.id },
    };
    await system.member.update({ where, data: { role: "admin" } });

    const held = deferred<number>();
    const release = deferred<void>();
    const demotion = system.$transaction(async (tx) => {
      await lockOrganizationMembers(tx, owner.organizationId);
      const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      held.resolve(backend!.pid);
      await release.promise;
      await tx.member.update({ where, data: { role: "member" } });
    });
    const pid = await Promise.race([held.promise, demotion.then(() => 0)]);
    const create = call(actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    try {
      await vi.waitFor(async () => {
        const [row] = await system.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))
          ) AS waiting
        `;
        expect(row?.waiting).toBe(true);
      });
    } finally {
      release.resolve();
      await demotion;
    }
    expect((await create).status).toBe(403);
  });

  it("drops an archived grant from a stale selection and rejects granting it again", async () => {
    const owner = await person("archived-grant-owner");
    const bot = await system.bot.create({
      data: { spaceId: owner.actor.spaceId, userId: owner.id, name: "Test", color: "blue" },
    });
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [bot.id],
    });
    expect(created.status).toBe(200);
    await system.bot.update({ where: { id: bot.id }, data: { archivedAt: new Date() } });
    const list = await call(owner.actor, "organizations/vault/list", undefined);
    expect(list.json).toEqual([expect.objectContaining({ id: created.json.id, botIds: [] })]);
    const replace = () =>
      call(owner.actor, "organizations/vault/setAgents", {
        loginId: created.json.id,
        botIds: [bot.id],
      });
    expect(await replace()).toMatchObject({ status: 200, json: { botIds: [] } });
    expect((await replace()).status).toBe(400);
  });

  it("replaces grants and rejects agents from a different organization", async () => {
    const owner = await person("grant-owner");
    const outsider = await person("grant-outsider");
    const agent = (person: Person) =>
      system.bot.create({
        data: { spaceId: person.actor.spaceId, userId: person.id, name: "Test", color: "blue" },
      });
    const [allowed, foreign] = await Promise.all([agent(owner), agent(outsider)]);
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [allowed.id],
    });
    expect(created).toMatchObject({ status: 200, json: { botIds: [allowed.id] } });
    const loginId = created.json.id as string;
    const replace = (botIds: string[]) =>
      call(owner.actor, "organizations/vault/setAgents", { loginId, botIds });
    expect((await replace([foreign.id])).status).toBe(400);
    expect(await replace([])).toMatchObject({ status: 200, json: { botIds: [] } });
  });

  it("preserves a newer grant when someone submits an older access list", async () => {
    const owner = await person("stale-grant-owner");
    const bot = await system.bot.create({
      data: { spaceId: owner.actor.spaceId, userId: owner.id, name: "Test", color: "blue" },
    });
    const created = await call(owner.actor, "organizations/vault/create", {
      name: "Example account",
      origin: "https://example.test",
      botIds: [],
    });
    expect(created.status).toBe(200);
    const loginId = created.json.id as string;
    const change = (botIds: string[]) =>
      call(owner.actor, "organizations/vault/setAgents", { loginId, botIds, expectedBotIds: [] });
    expect(await change([bot.id])).toMatchObject({ status: 200, json: { botIds: [bot.id] } });
    expect((await change([])).status).toBe(409);
    const saved = await call(owner.actor, "organizations/vault/list", undefined);
    expect(saved.json).toEqual([expect.objectContaining({ id: loginId, botIds: [bot.id] })]);
  });

  it("deduplicates a batch and keeps valid invitations when another recipient is a member", async () => {
    const owner = await person("owner");
    const recipient = await person("recipient");
    const input = {
      organizationId: owner.organizationId,
      emails: [owner.email, recipient.email, recipient.email.toUpperCase()],
    };
    expect(
      (await call(recipient.actor, "organizations/invitations/createMany", input)).status,
    ).toBe(404);
    const response = await call(owner.actor, "organizations/invitations/createMany", input);
    expect(response.json).toEqual({ failed: [owner.email], manual: [] });
    expect(sent.filter((message) => message.to === recipient.email)).toHaveLength(1);
  });

  it("emails an invitation the invited address alone can accept, once", async () => {
    const owner = await person("owner");
    const invitee = await person("invitee");
    const stranger = await person("stranger");
    const organizationId = owner.organizationId;

    const created = await call(owner.actor, "organizations/invitations/create", {
      organizationId,
      email: invitee.email.toUpperCase(),
    });
    expect(created.status).toBe(200);
    expect(created.json.emailed).toBe(true);
    const url = new URL(created.json.url as string);
    expect(url.origin).toBe(webOrigin);
    expect(url.pathname).toMatch(/^\/join\/[0-9a-f-]{36}$/);
    const invitationId = url.pathname.split("/").at(-1)!;
    expect(sent.at(-1)?.to).toBe(invitee.email);
    expect(sent.at(-1)?.text).toContain(url.toString());
    await expect(
      system.invitation.findUniqueOrThrow({ where: { id: invitationId } }),
    ).resolves.toMatchObject({ email: invitee.email, status: "pending", role: "member" });

    // Inviting the same address again sends a new link and retires the old one.
    const sentBefore = sent.length;
    const again = await call(owner.actor, "organizations/invitations/create", {
      organizationId,
      email: invitee.email,
    });
    expect(again.json).toMatchObject({ emailed: true });
    expect(again.json.url).not.toBe(created.json.url);
    expect(
      (await call(invitee.actor, "organizations/invitations/preview", { invitationId })).status,
    ).toBe(404);
    // A third email is the day's last; after that the link comes back unsent.
    const third = await call(owner.actor, "organizations/invitations/create", {
      organizationId,
      email: invitee.email,
    });
    const capped = await call(owner.actor, "organizations/invitations/create", {
      organizationId,
      email: invitee.email,
    });
    expect(capped.json).toEqual({ url: third.json.url, emailed: false });
    expect(sent.length).toBe(sentBefore + 2);
    // Each email is on record, and only a keyed hash names the address.
    const records = await system.securityEvent.findMany({
      where: { type: "organization.invitation.sent", userId: owner.id },
      select: { metadata: true },
    });
    expect(records).toHaveLength(3);
    expect(JSON.stringify(records)).not.toContain(invitee.email);
    const latest = new URL(third.json.url as string).pathname.split("/").at(-1)!;
    // Cancelling does not reset the count either, and another organization's invitations count
    // too; past the limit the inviter still gets a link to share, unsent.
    const other = `other-${invitee.email}`;
    for (let count = 0; count < 3; count += 1) await invite(owner, organizationId, other);
    const pendingOther = await system.invitation.findFirstOrThrow({
      where: { organizationId, email: other, status: "pending" },
    });
    await call(owner.actor, "organizations/invitations/cancel", {
      organizationId,
      invitationId: pendingOther.id,
    });
    const elsewhere = await person("elsewhere");
    for (const inviter of [owner, elsewhere]) {
      const unsent = await call(inviter.actor, "organizations/invitations/create", {
        organizationId: inviter.organizationId,
        email: other,
      });
      expect(unsent.status).toBe(200);
      expect(unsent.json.emailed).toBe(false);
    }
    expect(sent.filter((message) => message.to === other)).toHaveLength(3);

    // A nonrecipient must be refused even while a membership change holds the lock.
    await system.$transaction(async (tx) => {
      await lockOrganizationMembers(tx, organizationId);
      for (const path of ["preview", "accept"]) {
        const refused = await call(stranger.actor, `organizations/invitations/${path}`, {
          invitationId: latest,
        });
        expect(refused.status).toBe(403);
        expect(JSON.stringify(refused.json)).not.toContain(invitee.email);
      }
    });

    const preview = await call(invitee.actor, "organizations/invitations/preview", {
      invitationId: latest,
    });
    expect(preview.json).toEqual({ organizationName: "Personal", inviterName: "owner" });

    const billing = deferred<void>();
    syncSeats.mockImplementationOnce(() => billing.promise);
    const accepted = await call(invitee.actor, "organizations/invitations/accept", {
      invitationId: latest,
    }).finally(() => billing.resolve());
    expect(accepted.status).toBe(200);
    const ownSpaceId = accepted.json.spaceId as string;
    expect(syncSeats).toHaveBeenCalledWith(organizationId);
    await expect(role(organizationId, invitee.id)).resolves.toEqual({ role: "member" });
    // They see none of the owner's Spaces, only one of their own.
    const memberships = await system.spaceMember.findMany({
      where: { organizationId, userId: invitee.id },
      select: { spaceId: true, role: true, space: { select: { isDefault: true } } },
    });
    expect(memberships).toEqual([
      { spaceId: ownSpaceId, role: "owner", space: { isDefault: false } },
    ]);

    expect(
      (await call(invitee.actor, "organizations/invitations/accept", { invitationId: latest }))
        .status,
    ).toBe(404);
    const list = await call(invitee.actor, "organizations/list", {});
    expect(list.json.organizations).toContainEqual(
      expect.objectContaining({
        id: organizationId,
        defaultSpaceId: ownSpaceId,
        spaceIds: [ownSpaceId],
        role: "member",
        canManage: false,
        memberCount: 2,
      }),
    );
    const actions = await system.auditEvent.findMany({
      where: { organizationId },
      select: { action: true },
    });
    expect(actions.map((event) => event.action)).toEqual(
      expect.arrayContaining(["organization.invitation.created", "organization.member.joined"]),
    );
  });

  it("refuses expired, cancelled and unverified acceptances", async () => {
    const owner = await person("owner");
    const late = await person("late");
    const cancelled = await person("cancelled");
    const unverified = await person("unverified", { verified: false });

    const expired = await invite(owner, owner.organizationId, late.email);
    await system.invitation.update({
      where: { id: expired },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(
      (await call(late.actor, "organizations/invitations/accept", { invitationId: expired }))
        .status,
    ).toBe(404);

    const withdrawn = await invite(owner, owner.organizationId, cancelled.email);
    expect(
      (
        await call(owner.actor, "organizations/invitations/cancel", {
          organizationId: owner.organizationId,
          invitationId: withdrawn,
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(cancelled.actor, "organizations/invitations/accept", { invitationId: withdrawn }))
        .status,
    ).toBe(404);

    const unproven = await invite(owner, owner.organizationId, unverified.email);
    expect(
      (await call(unverified.actor, "organizations/invitations/accept", { invitationId: unproven }))
        .status,
    ).toBe(403);
    await expect(role(owner.organizationId, unverified.id)).resolves.toBeNull();
    // An unverified account sends no invitation email; its link is shared by hand.
    const sentBefore = sent.length;
    const unsentInvite = await call(unverified.actor, "organizations/invitations/create", {
      organizationId: unverified.organizationId,
      email: cancelled.email,
    });
    expect(unsentInvite.status).toBe(200);
    expect(unsentInvite.json.emailed).toBe(false);
    expect(sent.length).toBe(sentBefore);

    // A server that sends no email verifies nobody, so the link sent to the address is the proof.
    await expect(
      acceptOrganizationInvitation(system, {
        invitationId: unproven,
        userId: unverified.id,
        requireVerifiedEmail: false,
      }),
    ).resolves.toMatchObject({ organizationId: owner.organizationId });
    await expect(role(owner.organizationId, unverified.id)).resolves.toEqual({ role: "member" });

    // Nor does an account while it is being deleted.
    const leaving = await person("leaving");
    const leavingJoin = await invite(owner, owner.organizationId, leaving.email);
    await system.lease.create({
      data: {
        key: `account-deletion:${leaving.id}`,
        fence: 1n,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect(
      (await call(leaving.actor, "organizations/invitations/accept", { invitationId: leavingJoin }))
        .status,
    ).toBe(409);
    await expect(role(owner.organizationId, leaving.id)).resolves.toBeNull();
    await system.lease.delete({ where: { key: `account-deletion:${leaving.id}` } });

    // Once the owner's account deletion claims the organization, nobody joins it.
    const joiner = await person("joiner");
    const claimedJoin = await invite(owner, owner.organizationId, joiner.email);
    await system.space.update({ where: { id: owner.id }, data: { deletingAt: new Date() } });
    expect(
      (await call(joiner.actor, "organizations/invitations/accept", { invitationId: claimedJoin }))
        .status,
    ).toBe(404);
    await expect(role(owner.organizationId, joiner.id)).resolves.toBeNull();
  });

  it("restricts budgets and monthly costs to managers and isolates usage by organization", async () => {
    const owner = await person("budget-owner");
    const member = await person("budget-member");
    const admin = await person("budget-admin");
    const { organizationId } = owner;
    const actor = await join(owner, member);
    const manager = await join(owner, admin);
    await call(owner.actor, "organizations/members/setRole", {
      organizationId,
      userId: admin.id,
      role: "admin",
    });
    const budget = (by: Actor, userId: string, budgetCents: number | null) =>
      call(by, "organizations/members/setBudget", { organizationId, userId, budgetCents });
    expect((await budget(actor, member.id, 0)).status).toBe(403);
    expect((await budget(manager, admin.id, 0)).status).toBe(403);
    expect((await budget(manager, owner.id, 0)).status).toBe(403);
    expect((await budget(manager, member.id, 0)).status).toBe(200);
    const base = {
      userId: member.id,
      spaceId: actor.spaceId,
      provider: "fixture",
      model: "test",
      costUsd: 1,
      totalTokens: 10,
      costSource: "provider-reported",
    };
    await system.usageRecord.createMany({
      data: [
        base,
        { ...base, costSource: "pi-catalog-estimate", costUsd: 2 },
        { ...base, costUsd: null, totalTokens: null },
        { ...base, spaceId: member.actor.spaceId },
        { ...base, fundingSource: "operator" },
        { ...base, createdAt: new Date(0) },
      ],
    });
    const list = async (by: Actor) =>
      (await call(by, "organizations/members/list", { organizationId })).json.members as {
        userId: string;
        monthlyUsage?: unknown;
      }[];
    expect((await list(actor)).every((row) => !row.monthlyUsage)).toBe(true);
    expect(
      (await list(manager)).find((row) => row.userId === member.id)?.monthlyUsage,
    ).toMatchObject({
      calls: 3,
      tokens: 20,
      missingTokens: 1,
      measuredUsd: 1,
      estimatedUsd: 2,
      unpriced: 1,
      budgetCents: 0,
    });
    expect((await budget(owner.actor, member.id, null)).status).toBe(200);
    expect(
      (await list(owner.actor)).find((row) => row.userId === member.id)?.monthlyUsage,
    ).toMatchObject({ budgetCents: null });
  });

  it("lets only the owner and admins manage members, and never the owner", async () => {
    const owner = await person("owner");
    const admin = await person("admin");
    const member = await person("member");
    const outsider = await person("outsider");
    const organizationId = owner.organizationId;
    const adminActor = await join(owner, admin);
    const memberActor = await join(owner, member);

    // A member sees the list but cannot change it or see invitations.
    const seen = await call(memberActor, "organizations/members/list", { organizationId });
    expect(seen.json).toMatchObject({ canManage: false, invitations: [] });
    expect((seen.json.members as Array<{ role: string }>).map((each) => each.role)).toEqual([
      "owner",
      "member",
      "member",
    ]);
    expect(
      (
        await call(memberActor, "organizations/invitations/create", {
          organizationId,
          email: outsider.email,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(memberActor, "organizations/members/setRole", {
          organizationId,
          userId: admin.id,
          role: "admin",
        })
      ).status,
    ).toBe(403);
    // Someone outside it is told it does not exist.
    expect(
      (await call(outsider.actor, "organizations/members/list", { organizationId })).status,
    ).toBe(404);

    expect(
      (
        await call(owner.actor, "organizations/members/setRole", {
          organizationId,
          userId: admin.id,
          role: "admin",
        })
      ).status,
    ).toBe(200);
    await expect(role(organizationId, admin.id)).resolves.toEqual({ role: "admin" });

    // Nobody makes another owner, demotes or removes the owner.
    expect(
      (
        await call(owner.actor, "organizations/members/setRole", {
          organizationId,
          userId: admin.id,
          role: "owner",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(adminActor, "organizations/members/setRole", {
          organizationId,
          userId: owner.id,
          role: "member",
        })
      ).status,
    ).toBe(400);
    expect(
      (await call(adminActor, "organizations/members/remove", { organizationId, userId: owner.id }))
        .status,
    ).toBe(400);
    await expect(role(organizationId, owner.id)).resolves.toEqual({ role: "owner" });

    // An admin invites; an existing member cannot be invited again.
    expect(
      (
        await call(adminActor, "organizations/invitations/create", {
          organizationId,
          email: outsider.email,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(adminActor, "organizations/invitations/create", {
          organizationId,
          email: member.email,
        })
      ).status,
    ).toBe(409);
    const managed = await call(adminActor, "organizations/members/list", { organizationId });
    expect(managed.json).toMatchObject({
      canManage: true,
      invitations: [{ email: outsider.email }],
    });

    // Once the admin can no longer invite, what they sent stops working.
    expect(
      (
        await call(owner.actor, "organizations/members/setRole", {
          organizationId,
          userId: admin.id,
          role: "member",
        })
      ).status,
    ).toBe(200);
    await expect(
      system.invitation.count({
        where: { organizationId, inviterId: admin.id, status: "pending" },
      }),
    ).resolves.toBe(0);

    // The owner of an organization others belong to cannot delete their account yet.
    await expect(assertNoOwnedOrganizationWithMembers(system, owner.id)).rejects.toBeInstanceOf(
      OwnedOrganizationHasMembersError,
    );
    await expect(assertNoOwnedOrganizationWithMembers(system, member.id)).resolves.toBeUndefined();
  });

  it.each([false, true])(
    "lands an upgraded guest in an available Space at capacity (paused: %s)",
    async (paused) => {
      const owner = await person("owner");
      const guest = await person("guest");
      const { organizationId } = owner;
      const existing = await sharedSpace(owner, "Existing");
      const link = await call(owner.actor, "spaces/invites/create", { spaceId: existing });
      const token = new URL(link.json.url as string).pathname.split("/").at(-1)!;
      expect((await call(guest.actor, "spaces/invites/accept", { token })).status).toBe(200);
      await system.space.createMany({
        data: Array.from({ length: MAX_SPACES_PER_MEMBER - 1 }, () => ({
          id: randomUUID(),
          organizationId,
          name: "Shared",
          createdByUserId: owner.id,
          enrollOrganizationMembers: true,
        })),
      });
      // The guest's existing Space is also shared and must only count once.
      await system.space.update({
        where: { id: existing },
        data: { enrollOrganizationMembers: true, pausedAt: paused ? new Date() : null },
      });
      const landing = (await join(owner, guest)).spaceId;
      if (paused) {
        expect(await system.space.findUnique({ where: { id: landing } })).toMatchObject({
          organizationId,
          pausedAt: null,
          enrollOrganizationMembers: true,
        });
      } else expect(landing).toBe(existing);
      expect(await system.spaceMember.count({ where: { organizationId, userId: guest.id } })).toBe(
        MAX_SPACES_PER_MEMBER,
      );
    },
  );

  it("refuses a pending join if deactivation commits while acceptance waits", async () => {
    const owner = await person("owner");
    const invited = await person("invited");
    const { organizationId } = owner;
    const spaceId = await sharedSpace(owner, "Shared");
    await system.space.update({
      where: { id: spaceId },
      data: { enrollOrganizationMembers: true },
    });
    const invitationId = await invite(owner, organizationId, invited.email);
    const result = await changeWhileWaiting(
      organizationId,
      (tx) => tx.user.update({ where: { id: invited.id }, data: { deactivatedAt: new Date() } }),
      () => call(invited.actor, "organizations/invitations/accept", { invitationId }),
    );
    expect(result).toMatchObject({ status: 404 });
    expect(await role(organizationId, invited.id)).toBeNull();
    expect(await system.invitation.findUnique({ where: { id: invitationId } })).toMatchObject({
      status: "pending",
    });
  });

  it("checks the last Space slot after a pending enrollment commits", async () => {
    const owner = await person("owner");
    const member = await person("member");
    const actor = await join(owner, member);
    const { organizationId } = owner;
    const spaceId = await sharedSpace(owner, "Shared");
    for (let i = 1; i < MAX_SPACES_PER_MEMBER - 1; i++)
      await sharedSpace({ ...member, organizationId }, `Space ${i}`);
    const invite = await call(owner.actor, "spaces/invites/create", {
      spaceId: await sharedSpace(owner, "Invited"),
    });
    const token = new URL(invite.json.url as string).pathname.split("/").at(-1)!;
    const result = await changeWhileWaiting(
      organizationId,
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "member" WHERE "organizationId" = ${organizationId}
          AND "userId" = ${member.id} FOR UPDATE`;
        await tx.spaceMember.create({
          data: {
            id: randomUUID(),
            organizationId,
            spaceId,
            userId: member.id,
            role: "member",
            createdAt: new Date(),
          },
        });
      },
      () =>
        Promise.all([
          call(actor, "spaces/create", { name: "Simultaneous" }),
          call(actor, "spaces/invites/accept", { token }),
        ]),
    );
    expect(result).toMatchObject([{ status: 400 }, { status: 400 }]);
    expect(await system.spaceMember.count({ where: { organizationId, userId: member.id } })).toBe(
      MAX_SPACES_PER_MEMBER,
    );
  });

  it("records whose role changed, from what and to what", async () => {
    const owner = await person("role-owner");
    const member = await person("role-member");
    await join(owner, member);
    const { organizationId } = owner;
    // Setting the role they already have succeeds and records nothing.
    for (const role of ["admin", "admin", "member"]) {
      const changed = await call(owner.actor, "organizations/members/setRole", {
        organizationId,
        userId: member.id,
        role,
      });
      expect(changed.status).toBe(200);
    }
    const target = { targetType: "user", targetId: member.id, targetLabel: member.email };
    expect(
      await system.auditEvent.findMany({
        where: { organizationId, action: "organization.member.role_changed" },
        orderBy: { createdAt: "asc" },
        select: {
          actorId: true,
          targetType: true,
          targetId: true,
          targetLabel: true,
          metadata: true,
        },
      }),
    ).toEqual([
      { actorId: owner.id, ...target, metadata: { previousRole: "member", newRole: "admin" } },
      { actorId: owner.id, ...target, metadata: { previousRole: "admin", newRole: "member" } },
    ]);
  });

  it("skips a reserved default Space on organization and guest acceptance", async () => {
    const owner = await person("default");
    const guest = await person("visitor");
    const peer = await person("member");
    const team = await sharedSpace(owner, "Team");
    expect(
      (
        await call(owner.actor, "spaces/members/setSharedPointAsk", {
          spaceId: owner.id,
          spaceName: "Personal",
          decision: { action: "enable" },
        })
      ).status,
    ).toBe(200);
    const link = await call({ ...owner.actor, spaceId: team }, "spaces/invites/create", {
      spaceId: team,
    });
    const token = new URL(link.json.url as string).pathname.split("/").at(-1)!;
    expect((await call(guest.actor, "spaces/invites/accept", { token })).status).toBe(200);
    await join(owner, peer);
    expect(await system.spaceMember.count({ where: { spaceId: owner.id } })).toBe(1);
    expect(await system.spaceMember.count({ where: { spaceId: team, userId: guest.id } })).toBe(1);
  });

  it("revokes every membership without transferring a removed owner's reserved history", async () => {
    const owner = await person("manager");
    const member = await person("departing");
    const actor = await join(owner, member);
    const { spaceId } = actor;
    const space = await system.space.findUniqueOrThrow({ where: { id: spaceId } });
    expect(
      (
        await call(actor, "spaces/members/setSharedPointAsk", {
          spaceId,
          spaceName: space.name,
          decision: { action: "enable" },
        })
      ).status,
    ).toBe(200);
    const grant = (await call(actor, "spaces/members/list", { spaceId })).json.sharedPointAskGrant;
    const team = await sharedSpace(owner, "Team");
    expect(
      (
        await call({ ...owner.actor, spaceId: team }, "spaces/members/add", {
          spaceId: team,
          userId: member.id,
        })
      ).status,
    ).toBe(200);
    // An older handler would commit the downgrade before its handover fails.
    const membership = { organizationId: owner.id, userId: member.id };
    await expect(
      system.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL app.point_ask_version = ''");
        await tx.member.updateMany({ where: membership, data: { role: "guest" } });
      }),
    ).rejects.toThrow(/Reserved Space removal/);
    expect(await system.member.findFirst({ where: membership })).toMatchObject({ role: "member" });
    expect(await system.spaceMember.count({ where: membership })).toBe(2);
    expect(
      (await system.space.findUniqueOrThrow({ where: { id: spaceId } })).sharedPointAskGrant,
    ).toBe(grant);
    const { id: botId } = await system.bot.create({
      data: { spaceId, userId: member.id, name: "Solo", color: "blue" },
    });
    const { id: expectedThreadId } = await system.thread.create({
      data: { spaceId, userId: member.id, botId },
    });
    expect(
      (
        await call(owner.actor, "organizations/members/remove", {
          organizationId: owner.id,
          userId: member.id,
        })
      ).status,
    ).toBe(200);
    expect(
      await system.spaceMember.count({ where: { organizationId: owner.id, userId: member.id } }),
    ).toBe(0);
    expect(await system.spaceMember.count({ where: { spaceId } })).toBe(0);
    const kept = await system.space.findUniqueOrThrow({ where: { id: spaceId } });
    expect(kept.pausedAt).toBeTruthy();
    expect(kept.sharedPointAskGrant).toBeTruthy();
    expect(kept.sharedPointAskGrant).not.toBe(grant);
    expect(
      (
        await call(actor, "threads/send", {
          botId,
          expectedThreadId,
          sharedPointAskGrant: grant,
          pointSources: [{ app: "Maps", role: "text", label: "Area" }],
        })
      ).status,
    ).not.toBe(200);
    expect(
      (await call({ ...actor, spaceId: team }, "spaces/members/list", { spaceId: team })).status,
    ).not.toBe(200);
  });

  it("checks the same solo grant on upload, commit and send to the existing bot thread", async () => {
    const owner = await person("point");
    const { actor, id: spaceId } = owner;
    const { id: botId } = await system.bot.create({
      data: { spaceId, userId: owner.id, name: "Scout", color: "blue" },
    });
    const { id: expectedThreadId } = await system.thread.create({
      data: { spaceId, botId, userId: owner.id },
    });
    const app = new Hono();
    const remove = vi.fn(async () => {});
    let duringUpload: (() => Promise<unknown>) | undefined;
    const putStream = vi.fn(async ({ bytes }: { bytes: AsyncIterable<Uint8Array> }) => {
      for await (const _chunk of bytes) {
        /* consume the request */
      }
      await duringUpload?.();
      return { id: randomUUID() };
    });
    mountArtifactHttpRoutes(
      app,
      { prisma, artifacts: { putStream, remove }, env: {} } as never,
      async () => actor,
      { webOrigin } as never,
    );
    const upload = (grant?: string, nonce = randomUUID()) =>
      app.request(
        `/api/artifacts?botId=${botId}&expectedThreadId=${expectedThreadId}&pointSource=1&mimeType=image/png&clientNonce=${nonce}`,
        {
          method: "POST",
          body: "crop",
          headers: {
            "content-type": "application/octet-stream",
            "x-rakazo-file-name": "screen.png",
            ...(grant ? { "x-rakazo-point-grant": grant } : {}),
          },
        },
      );
    const set = (grant?: string) =>
      call(actor, "spaces/members/setSharedPointAsk", {
        spaceId,
        spaceName: "Personal",
        decision: grant ? { action: "allowSharing", grant } : { action: "enable" },
      });
    expect((await upload()).status).toBe(400);
    expect((await set()).status).toBe(200);
    const grant = (await call(actor, "spaces/members/list", { spaceId })).json
      .sharedPointAskGrant as string;
    expect((await upload()).status).toBe(400);
    expect((await upload(randomUUID())).status).toBe(400);
    expect(putStream).not.toHaveBeenCalled();
    const response = await upload(grant);
    expect(response.status).toBe(200);
    const { id } = (await response.json()) as { id: string };
    const visible = () => runAsTenant(actor, () => prisma.artifact.count({ where: { spaceId } }));
    expect(await visible()).toBe(0);
    const send = (change: object) =>
      call(actor, "threads/send", {
        botId,
        expectedThreadId,
        sharedPointAskGrant: grant,
        artifactIds: [id],
        pointSources: [{ app: "Maps", role: "region", label: "Area", imageArtifactId: id }],
        ...change,
      });
    expect((await send({ sharedPointAskGrant: undefined })).status).toBe(404);
    expect((await send({ pointSources: undefined, sharedPointAskGrant: undefined })).status).toBe(
      404,
    );
    const textOnly = {
      artifactIds: undefined,
      pointSources: [{ app: "Text", role: "text", label: "Note" }],
    };
    expect((await send({ ...textOnly, sharedPointAskGrant: randomUUID() })).status).toBe(400);
    const other = await system.bot.create({
      data: { spaceId, userId: owner.id, name: "Other", color: "blue" },
    });
    const thread = await system.thread.create({
      data: { spaceId, botId: other.id, userId: owner.id },
    });
    expect((await send({ botId: other.id, expectedThreadId: thread.id })).status).not.toBe(200);
    expect((await send({ ...textOnly, botId: other.id })).status).not.toBe(200);
    expect((await send({ expectedThreadId: undefined })).status).toBe(400);
    expect((await send({ expectedThreadId: randomUUID() })).status).not.toBe(200);
    expect((await send({})).status).toBe(200);
    expect(
      await system.message.count({ where: { threadId: expectedThreadId, role: "user" } }),
    ).toBe(1);
    expect(await visible()).toBe(1);
    await runAsTenant(actor, () =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL app.point_ask_version = ''");
        expect(await tx.artifact.count({ where: { spaceId } })).toBe(0);
      }),
    );
    const nonce = randomUUID();
    const staged = (await (await upload(grant, nonce)).json()) as { id: string };
    expect(await (await upload(grant, nonce)).json()).toMatchObject({ id: staged.id });
    expect(await visible()).toBe(1);
    remove.mockClear();
    duringUpload = () => set(grant);
    expect((await upload(grant)).status).toBe(400);
    expect(remove).toHaveBeenCalledOnce();
    expect((await send({})).status).toBe(400);
    duringUpload = undefined;
    expect((await set()).status).toBe(200);
    const next = (await call(actor, "spaces/members/list", { spaceId })).json
      .sharedPointAskGrant as string;
    expect((await upload(next, nonce)).status).toBe(409);
    expect((await send({ sharedPointAskGrant: next })).status).toBe(400);
    expect(
      (
        await send({
          sharedPointAskGrant: next,
          artifactIds: [staged.id],
          pointSources: [
            { app: "Maps", role: "region", label: "Area", imageArtifactId: staged.id },
          ],
        })
      ).status,
    ).toBe(400);
    expect(await visible()).toBe(1);
    expect(await system.artifact.count({ where: { spaceId } })).toBe(2);
  });

  it("reserves the Space until its owner acknowledges sharing past screen picks", async () => {
    const owner = await person("solo");
    const other = await person("peer");
    await join(owner, other);
    const spaceId = await sharedSpace(owner, "Solo");
    const actor = { ...owner.actor, spaceId };
    const set = (grant?: string) =>
      call(actor, "spaces/members/setSharedPointAsk", {
        spaceId,
        spaceName: "Solo",
        decision: grant ? { action: "allowSharing", grant } : { action: "enable" },
      });
    const grant = async () =>
      (await call(actor, "spaces/members/list", { spaceId })).json.sharedPointAskGrant as string;
    const add = () => call(actor, "spaces/members/add", { spaceId, userId: other.id });
    expect(await grant()).toBeNull();
    expect((await call(actor, "spaces/invites/create", { spaceId })).status).toBe(200);
    expect((await set()).status).toBe(409);
    await call(actor, "spaces/invites/cancel", { spaceId });
    expect((await set()).status).toBe(200);
    const first = await grant();
    expect(first).toBeTruthy();
    expect((await add()).status).toBe(409);
    expect((await call(actor, "spaces/invites/create", { spaceId })).status).toBe(409);
    expect(
      (
        await call(actor, "spaces/members/setEnrollment", {
          spaceId,
          spaceName: "Solo",
          enabled: true,
        })
      ).status,
    ).toBe(409);
    await expect(
      system.spaceMember.create({
        data: {
          id: randomUUID(),
          spaceId,
          organizationId: owner.id,
          userId: other.id,
          createdAt: new Date(),
        },
      }),
    ).rejects.toThrow();
    expect((await set(first)).status).toBe(200);
    expect((await set()).status).toBe(200);
    expect((await set(first)).status).toBe(409);
    expect((await set(await grant())).status).toBe(200);
    expect((await add()).status).toBe(200);
    expect((await set()).status).toBe(409);
    expect(await grant()).toBeUndefined();
  });

  it("serializes enabling shared picks with a concurrent join", async () => {
    const owner = await person("race");
    const other = await person("join");
    await join(owner, other);
    const spaceId = await sharedSpace(owner, "Race");
    const results = await Promise.all([
      call(owner.actor, "spaces/members/setSharedPointAsk", {
        spaceId,
        spaceName: "Race",
        decision: { action: "enable" },
      }),
      call(owner.actor, "spaces/members/add", { spaceId, userId: other.id }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  });

  it("lets a Space owner stop sharing after losing their organization admin role", async () => {
    const owner = await person("owner");
    const admin = await person("admin");
    const actor = await join(owner, admin);
    const { organizationId } = owner;
    const spaceId = await sharedSpace({ ...admin, organizationId }, "Shared");
    const setRole = (role: string) =>
      call(owner.actor, "organizations/members/setRole", {
        organizationId,
        userId: admin.id,
        role,
      });
    const set = (enabled: boolean) =>
      call(actor, "spaces/members/setEnrollment", { spaceId, spaceName: "Shared", enabled });
    const status = async () =>
      (await call(actor, "spaces/members/list", { spaceId })).json.enrollOrganizationMembers;
    expect((await setRole("admin")).status).toBe(200);
    expect((await set(true)).status).toBe(200);
    expect((await setRole("member")).status).toBe(200);
    expect(await status()).toBe(true);
    expect((await set(false)).status).toBe(200);
    expect(await status()).toBeUndefined();
    expect((await set(true)).status).toBe(403);
  });

  it("reserves a private Space for future joiners even when existing members have room", async () => {
    const owner = await person("rollout-owner");
    const spaceId = await sharedSpace(owner, "Team");
    await system.space.createMany({
      data: Array.from({ length: MAX_SPACES_PER_MEMBER - 1 }, (_, index) => ({
        id: randomUUID(),
        organizationId: owner.organizationId,
        name: "Shared",
        pausedAt: index === 0 ? new Date() : null,
        enrollOrganizationMembers: true,
      })),
    });
    const result = await call(owner.actor, "spaces/members/setEnrollment", {
      spaceId,
      spaceName: "Team",
      enabled: true,
    });
    expect(result.status).toBe(400);
    expect(
      (await system.space.findUniqueOrThrow({ where: { id: spaceId } })).enrollOrganizationMembers,
    ).toBe(false);
  });

  it("rolls back enrollment when a colleague has no room for the Space", async () => {
    const owner = await person("owner");
    const member = await person("member");
    await join(owner, member);
    await join(owner, await person("other"));
    const spaceId = await sharedSpace(owner, "Team");
    for (let i = 1; i < MAX_SPACES_PER_MEMBER; i++)
      await sharedSpace({ ...member, organizationId: owner.organizationId }, `Space ${i}`);
    const result = await call(owner.actor, "spaces/members/setEnrollment", {
      spaceId,
      spaceName: "Team",
      enabled: true,
    });
    expect(result.status).toBe(400);
    expect(
      await system.auditEvent.count({
        where: { spaceId, action: "space.enrollment.enabled" },
      }),
    ).toBe(0);
    expect(await system.spaceMember.count({ where: { spaceId } })).toBe(1);
    expect(
      (await call(owner.actor, "spaces/members/list", { spaceId })).json.enrollOrganizationMembers,
    ).toBe(false);
  });

  it("enrolls only full members in the chosen Space and respects departures and opt-out", async () => {
    const owner = await person("owner");
    const member = await person("member");
    const guest = await person("guest");
    const memberActor = await join(owner, member);
    const spaceId = await sharedSpace(owner, "Team");
    const other = await sharedSpace(owner, "Other");
    const inactive = await person("inactive");
    await join(owner, inactive);
    await system.user.update({ where: { id: inactive.id }, data: { deactivatedAt: new Date() } });
    const actor = { ...owner.actor, spaceId };
    const link = await call(owner.actor, "spaces/invites/create", { spaceId: other });
    const token = new URL(link.json.url as string).pathname.split("/").at(-1)!;
    expect((await call(guest.actor, "spaces/invites/accept", { token })).status).toBe(200);

    const path = "spaces/members/setEnrollment";
    const input = { spaceId, spaceName: "Team", enabled: true };
    const roster = () =>
      system.spaceMember.findMany({
        where: { spaceId },
        select: { userId: true, role: true },
      });
    expect(
      (
        await call(owner.actor, path, {
          ...input,
          spaceId: owner.actor.spaceId,
          spaceName: "Personal",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(memberActor, path, {
          ...input,
          spaceId: memberActor.spaceId,
          spaceName: "Personal",
        })
      ).status,
    ).toBe(403);
    expect((await call(actor, path, { ...input, spaceName: "Old name" })).status).toBe(409);
    expect((await call(actor, path, input)).status).toBe(200);
    // The new grant and its audit entry must commit in the same transaction.
    const grants = await system.$queryRaw<Array<{ audited: boolean }>>`
      SELECT m.xmin = a.xmin AS audited FROM space_members m
      JOIN audit_events a ON a."spaceId" = m."spaceId" AND a.action = 'space.enrollment.enabled'
      WHERE m."spaceId" = ${spaceId} AND m."userId" = ${member.id}
    `;
    expect(grants).toEqual([{ audited: true }]);
    await system.user.update({ where: { id: inactive.id }, data: { deactivatedAt: null } });
    expect(await system.spaceMember.count({ where: { spaceId, userId: inactive.id } })).toBe(0);
    expect(publishRosterChange).toHaveBeenCalledWith({ spaceIds: [spaceId], userIds: [member.id] });
    expect(await roster()).toEqual(
      expect.arrayContaining([
        { userId: owner.id, role: "owner" },
        { userId: member.id, role: "member" },
      ]),
    );
    expect(await roster()).toHaveLength(2);
    expect(
      (await call(actor, "spaces/members/list", { spaceId })).json.enrollOrganizationMembers,
    ).toBe(true);
    await call(owner.actor, "organizations/members/setRole", {
      organizationId: owner.organizationId,
      userId: member.id,
      role: "admin",
    });
    expect(
      (await call({ ...memberActor, spaceId }, path, { ...input, enabled: false })).status,
    ).toBe(403);

    expect(
      (await call(actor, "spaces/members/remove", { spaceId, userId: member.id })).status,
    ).toBe(200);
    expect((await call(actor, path, input)).status).toBe(200);
    await system.space.update({ where: { id: spaceId }, data: { pausedAt: new Date() } });
    expect((await call(owner.actor, "spaces/members/list", { spaceId })).status).toBe(403);
    expect((await call(owner.actor, path, { ...input, enabled: false })).status).toBe(403);
    await join(owner, await person("while-paused"));
    expect(await roster()).toHaveLength(1);
    await system.space.update({ where: { id: spaceId }, data: { pausedAt: null } });
    await join(owner, guest);
    const next = await person("next");
    const personal = await join(owner, next);
    expect(personal.spaceId).not.toBe(spaceId);
    expect(await system.spaceMember.count({ where: { userId: next.id, spaceId: other } })).toBe(0);
    expect(await roster()).toHaveLength(3);
    expect(await roster()).toContainEqual({ userId: guest.id, role: "member" });
    expect(await roster()).toContainEqual({ userId: next.id, role: "member" });
    expect(
      (
        await call(owner.actor, "organizations/members/remove", {
          organizationId: owner.organizationId,
          userId: next.id,
        })
      ).status,
    ).toBe(200);
    expect((await call(actor, path, { ...input, enabled: false })).status).toBe(200);
    await join(owner, await person("late"));
    expect(await roster()).toHaveLength(2);
    expect(await roster()).toContainEqual({ userId: guest.id, role: "member" });
    const events = await system.auditEvent.findMany({
      where: {
        organizationId: owner.organizationId,
        targetId: spaceId,
        action: { startsWith: "space.enrollment." },
      },
      select: { action: true },
    });
    expect(events.map((event) => event.action).sort()).toEqual([
      "space.enrollment.disabled",
      "space.enrollment.enabled",
    ]);
  });

  it("adds members to a Space from the organization and hands a removed member's Spaces on", async () => {
    const owner = await person("owner");
    const member = await person("Alex Member");
    const outsider = await person("outsider");
    const organizationId = owner.organizationId;
    const memberActor = await join(owner, member);
    const ownSpaceId = memberActor.spaceId;
    const team = await sharedSpace(owner, "Team");
    const ownerInTeam = { ...owner.actor, spaceId: team };

    const before = await call(ownerInTeam, "spaces/members/list", { spaceId: team });
    expect(before.json.addable).toEqual([
      { userId: member.id, name: "Alex Member", email: member.email, image: null },
    ]);
    // Only people in the organization, and only by the Space's owner.
    expect(
      (await call(ownerInTeam, "spaces/members/add", { spaceId: team, userId: outsider.id }))
        .status,
    ).toBe(404);
    expect(
      (await call(memberActor, "spaces/members/add", { spaceId: team, userId: member.id })).status,
    ).toBe(404);
    expect(
      (await call(ownerInTeam, "spaces/members/add", { spaceId: team, userId: member.id })).status,
    ).toBe(200);
    await expect(
      system.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: team, userId: member.id } },
      }),
    ).resolves.toMatchObject({ role: "member" });

    const bot = await system.bot.create({
      data: { spaceId: ownSpaceId, userId: member.id, name: "Notes", color: "test" },
    });

    const billing = deferred<void>();
    syncSeats.mockImplementationOnce(async () => {
      await billing.promise;
      return undefined;
    });
    try {
      const removal = call(owner.actor, "organizations/members/remove", {
        organizationId,
        userId: member.id,
      });
      await vi.waitFor(async () => {
        expect(
          await system.spaceMember.count({ where: { organizationId, userId: member.id } }),
        ).toBe(0);
      });
      expect((await removal).status).toBe(200);
      await expect(role(organizationId, member.id)).resolves.toBeNull();
    } finally {
      billing.resolve();
    }
    // Their own Space stays with the organization, named after them, for whoever removed them.
    await expect(
      system.space.findUniqueOrThrow({ where: { id: ownSpaceId }, select: { name: true } }),
    ).resolves.toEqual({ name: "Alex Member" });
    await expect(
      system.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: ownSpaceId, userId: owner.id } },
      }),
    ).resolves.toMatchObject({ role: "owner" });
    await expect(
      system.bot.findUniqueOrThrow({ where: { id: bot.id }, select: { userId: true } }),
    ).resolves.toEqual({ userId: owner.id });
    expect(syncSeats).toHaveBeenCalledWith(organizationId);
    // Whoever took over one of their Spaces is told, like everyone left in each.
    for (const spaceId of [ownSpaceId, team])
      expect(publishRosterChange).toHaveBeenCalledWith({ spaceIds: [spaceId] });
    expect((await call(memberActor, "organizations/members/list", { organizationId })).status).toBe(
      404,
    );
  });

  it("invites someone from outside into one Space as a guest, marked for everyone there", async () => {
    const owner = await person("owner");
    const colleague = await person("colleague");
    const outsider = await person("outsider");
    const organizationId = owner.organizationId;
    const colleagueActor = await join(owner, colleague);
    const clients = await sharedSpace(owner, "Clients");
    const ownerIn = { ...owner.actor, spaceId: clients };
    expect(
      (await call(ownerIn, "spaces/members/add", { spaceId: clients, userId: colleague.id }))
        .status,
    ).toBe(200);
    const colleagueIn = { ...colleagueActor, spaceId: clients };
    const spaceOf = async (actor: Actor, spaceId: string) => {
      const listed = await call(actor, "spaces/list", {});
      const spaces = listed.json.spaces as Array<{ id: string; hasGuests?: boolean }>;
      return spaces.find((space) => space.id === spaceId);
    };
    await expect(spaceOf(ownerIn, clients)).resolves.toMatchObject({ hasGuests: false });
    await expect(call(ownerIn, "spaces/members/list", { spaceId: clients })).resolves.toMatchObject(
      { json: { organizationName: "Personal" } },
    );

    // Only the Space's owner invites, whoever they invite.
    expect(
      (
        await call(colleagueIn, "spaces/invites/create", {
          spaceId: clients,
          email: outsider.email,
        })
      ).status,
    ).toBe(403);
    const before = sent.length;
    const created = await call(ownerIn, "spaces/invites/create", {
      spaceId: clients,
      email: outsider.email.toUpperCase(),
    });
    expect(created).toMatchObject({ status: 200, json: { emailed: true } });
    const url = created.json.url as string;
    expect(sent.slice(before)).toHaveLength(1);
    const message = sent.at(-1)!;
    expect(message.to).toBe(outsider.email);
    expect(message.subject).toBe("owner invited you to Clients on Rakazo");
    expect(message.text).toContain(url);
    // Anyone holding the link may join, so the email asks for no particular address.
    expect(message.text).not.toContain("Sign in with this email address");
    // The email counts toward the address's daily limit with organization invitations, named
    // only by a keyed hash.
    const records = await system.securityEvent.findMany({
      where: { type: "organization.invitation.sent", userId: owner.id },
      select: { metadata: true },
    });
    expect(records.map((record) => record.metadata)).toContainEqual({
      spaceId: clients,
      recipient: expect.any(String),
    });
    expect(JSON.stringify(records)).not.toContain(outsider.email);

    const token = new URL(url).pathname.split("/").at(-1)!;
    expect((await call(outsider.actor, "spaces/invites/accept", { token })).status).toBe(200);
    await expect(role(organizationId, outsider.id)).resolves.toEqual({ role: "guest" });
    const outsiderIn = { ...outsider.actor, spaceId: clients };

    // Everyone in the Space sees that it includes someone from outside, and who.
    for (const actor of [ownerIn, colleagueIn, outsiderIn])
      await expect(spaceOf(actor, clients)).resolves.toMatchObject({ hasGuests: true });
    await expect(spaceOf(ownerIn, owner.organizationId)).resolves.toMatchObject({
      hasGuests: false,
    });
    const listed = await call(colleagueIn, "spaces/members/list", { spaceId: clients });
    expect(listed.json.members).toEqual([
      expect.objectContaining({ userId: owner.id, role: "owner", guest: false }),
      expect.objectContaining({ userId: colleague.id, guest: false }),
      expect.objectContaining({ userId: outsider.id, guest: true }),
    ]);

    // A guest sees this Space only: not the organization's people, nor any way to add them.
    expect((await call(outsiderIn, "organizations/members/list", { organizationId })).status).toBe(
      404,
    );
    const organizationList = await call(outsiderIn, "organizations/list", {});
    expect(JSON.stringify(organizationList.json)).not.toContain(organizationId);
    expect(
      (
        await call(outsiderIn, "spaces/invites/create", {
          spaceId: clients,
          email: "x@example.test",
        })
      ).status,
    ).toBe(403);

    // Past the address's daily limit the owner still gets a link, to share by hand.
    for (const emailed of [true, true, true, false]) {
      const again = await call(ownerIn, "spaces/invites/create", {
        spaceId: clients,
        email: `later-${owner.id}@example.test`,
      });
      expect(again).toMatchObject({ status: 200, json: { emailed } });
    }
  });

  it("hands no Space to a remover who has stopped managing the organization", async () => {
    const owner = await person("owner");
    const admin = await person("admin");
    const member = await person("member");
    const organizationId = owner.organizationId;
    await join(owner, admin);
    await system.member.update({
      where: { organizationId_userId: { organizationId, userId: admin.id } },
      data: { role: "admin" },
    });
    const { spaceId: ownSpaceId } = await join(owner, member);

    await revokeOrganizationMember(system, {
      organizationId,
      userId: admin.id,
      memberUserId: member.id,
    });
    // Demoted before their Spaces change hands.
    await system.member.update({
      where: { organizationId_userId: { organizationId, userId: admin.id } },
      data: { role: "member" },
    });
    await expect(
      leaveOrganizationSpaces(
        { prisma, jobs: { enqueueManyIn: async () => undefined } },
        { organizationId, userId: member.id, removedBy: admin.id },
        async () => undefined,
      ),
    ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
    await expect(
      system.spaceMember.findMany({ where: { spaceId: ownSpaceId }, select: { userId: true } }),
    ).resolves.toEqual([{ userId: member.id }]);
    // Still listed, so the removal can be finished.
    const listed = await call(owner.actor, "organizations/members/list", { organizationId });
    expect(listed.json.members).toContainEqual(
      expect.objectContaining({ userId: member.id, manageable: true, roleChangeable: false }),
    );

    // The owner finishes the removal and keeps the Space.
    expect(
      (
        await call(owner.actor, "organizations/members/remove", {
          organizationId,
          userId: member.id,
        })
      ).status,
    ).toBe(200);
    await expect(
      system.spaceMember.findMany({
        where: { spaceId: ownSpaceId },
        select: { userId: true, role: true },
      }),
    ).resolves.toEqual([{ userId: owner.id, role: "owner" }]);
  });

  it("preserves both Spaces when a guest upgrade races removal cleanup", async () => {
    const owner = await person("rejoin-owner");
    const member = await person("rejoin-member");
    const { organizationId } = owner;
    await join(owner, member);
    const spaceId = await sharedSpace(owner, "Shared");
    expect(
      (
        await call({ ...owner.actor, spaceId }, "spaces/members/add", {
          spaceId,
          userId: member.id,
        })
      ).status,
    ).toBe(200);
    await revokeOrganizationMember(system, {
      organizationId,
      userId: owner.id,
      memberUserId: member.id,
    });

    const departures = await changeWhileWaiting(
      organizationId,
      (tx) =>
        tx.member.update({
          where: { organizationId_userId: { organizationId, userId: member.id } },
          data: { role: "member" },
        }),
      () =>
        leaveOrganizationSpaces(
          { prisma: system, jobs: { enqueueManyIn: async () => undefined } },
          { organizationId, userId: member.id, removedBy: owner.id },
          async () => undefined,
        ),
    );
    expect(departures).toEqual([]);
    expect(await system.spaceMember.count({ where: { organizationId, userId: member.id } })).toBe(
      2,
    );
  });

  it("revokes a member before their Spaces change hands, so they cannot outrun the removal", async () => {
    const owner = await person("owner");
    const member = await person("member");
    const organizationId = owner.organizationId;
    const memberActor = await join(owner, member);

    // A link they made to their own Space before the removal.
    const saved = await call(memberActor, "spaces/invites/create", {
      spaceId: memberActor.spaceId,
    });
    expect(saved.status).toBe(200);
    const savedToken = new URL(saved.json.url as string).pathname.split("/").at(-1)!;
    await revokeOrganizationMember(system, {
      organizationId,
      userId: owner.id,
      memberUserId: member.id,
    });
    // Mid-removal they make no new links.
    expect(
      (await call(memberActor, "spaces/invites/create", { spaceId: memberActor.spaceId })).status,
    ).toBe(403);
    // Mid-removal they are a guest: a new Space goes to their own organization, and nobody can
    // add them to another of this one's.
    const created = await call(memberActor, "spaces/create", { name: "Escape" });
    expect(created.status).toBe(200);
    await expect(
      system.space.findUniqueOrThrow({
        where: { id: created.json.id as string },
        select: { organizationId: true },
      }),
    ).resolves.toEqual({ organizationId: member.organizationId });
    const team = await sharedSpace(owner, "Team");
    expect(
      (
        await call({ ...owner.actor, spaceId: team }, "spaces/members/add", {
          spaceId: team,
          userId: member.id,
        })
      ).status,
    ).toBe(404);
    // Nor, owning a Space there, do they see or add the organization's people.
    const ownSpaceId = memberActor.spaceId;
    const ownList = await call(memberActor, "spaces/members/list", { spaceId: ownSpaceId });
    expect(ownList.json.addable).toEqual([]);
    expect(
      (await call(memberActor, "spaces/members/add", { spaceId: ownSpaceId, userId: owner.id }))
        .status,
    ).toBe(403);
    const list = await call(memberActor, "organizations/list", {});
    expect(
      (list.json.organizations as Array<{ id: string }>).map((organization) => organization.id),
    ).not.toContain(organizationId);

    // Rejoining before the removal finishes stops it: they keep their Spaces.
    await system.member.update({
      where: { organizationId_userId: { organizationId, userId: member.id } },
      data: { role: "member" },
    });
    await expect(
      leaveOrganizationSpaces(
        { prisma: system, jobs: { enqueueManyIn: async () => undefined } },
        { organizationId, userId: member.id, removedBy: owner.id },
        async () => undefined,
      ),
    ).resolves.toEqual([]);
    await system.member.update({
      where: { organizationId_userId: { organizationId, userId: member.id } },
      data: { role: "guest" },
    });

    // Asking again finishes the removal.
    expect(
      (
        await call(owner.actor, "organizations/members/remove", {
          organizationId,
          userId: member.id,
        })
      ).status,
    ).toBe(200);
    // The link they saved no longer brings them back into the Space that was theirs.
    expect((await call(memberActor, "spaces/invites/accept", { token: savedToken })).status).toBe(
      404,
    );
    await expect(role(organizationId, member.id)).resolves.toBeNull();
    await expect(
      system.spaceMember.count({ where: { organizationId, userId: member.id } }),
    ).resolves.toBe(0);
  });

  it("lets only the owner and admins limit new members to allowed domains", async () => {
    const owner = await person("domains-owner");
    const admin = await person("domains-admin");
    const member = await person("domains-member");
    const outsider = await person("domains-outsider");
    const organizationId = owner.organizationId;
    await join(owner, admin);
    await call(owner.actor, "organizations/members/setRole", {
      organizationId,
      userId: admin.id,
      role: "admin",
    });
    const memberActor = await join(owner, member);
    const add = (actor: Actor, domain: string) =>
      call(actor, "organizations/members/addAllowedDomain", { organizationId, domain });
    const remove = (actor: Actor, domain: string) =>
      call(actor, "organizations/members/removeAllowedDomain", { organizationId, domain });

    expect((await add(memberActor, "acme.test")).status).toBe(403);
    expect((await remove(memberActor, "acme.test")).status).toBe(403);
    expect((await add(outsider.actor, "acme.test")).status).toBe(404);
    for (const invalid of ["*.acme.test", "https://acme.test", "acme", " "])
      expect(await add(owner.actor, invalid)).toMatchObject({
        status: 400,
        json: { message: "Enter a domain such as example.com" },
      });

    const kept = await invite(owner, organizationId, "kept@acme.test");
    const dropped = await invite(owner, organizationId, "dropped@other.test");
    expect(await add(admin.actor, " @ACME.test ")).toMatchObject({
      status: 200,
      json: { allowedDomains: ["acme.test"] },
    });
    const statuses = await system.invitation.findMany({
      where: { id: { in: [kept, dropped] } },
      select: { id: true, status: true },
    });
    expect(Object.fromEntries(statuses.map((row) => [row.id, row.status]))).toEqual({
      [kept]: "pending",
      [dropped]: "pending",
    });
    // Everyone who already belongs stays, whatever their address.
    await expect(role(organizationId, member.id)).resolves.toEqual({ role: "member" });
    await expect(
      call(memberActor, "organizations/members/list", { organizationId }),
    ).resolves.toMatchObject({ status: 200, json: { allowedDomains: ["acme.test"] } });
    // A duplicate add is a no-op and records no second audit row.
    expect(await add(admin.actor, "acme.test")).toMatchObject({
      status: 200,
      json: { allowedDomains: ["acme.test"] },
    });
    const addAudits = await system.auditEvent.findMany({
      where: { organizationId, action: "organization.allowed_domains.updated" },
      select: { metadata: true },
    });
    expect(addAudits).toEqual([
      {
        metadata: { operation: "add", domain: "acme.test", domains: 1 },
      },
    ]);

    expect(await remove(owner.actor, "ACME.test")).toMatchObject({
      status: 200,
      json: { allowedDomains: [] },
    });
    // Removing a domain that is already absent records no audit row either.
    expect(await remove(owner.actor, "acme.test")).toMatchObject({
      status: 200,
      json: { allowedDomains: [] },
    });
    const allAudits = await system.auditEvent.findMany({
      where: { organizationId, action: "organization.allowed_domains.updated" },
      orderBy: { createdAt: "asc" },
      select: { metadata: true },
    });
    expect(allAudits).toEqual([
      {
        metadata: { operation: "add", domain: "acme.test", domains: 1 },
      },
      {
        metadata: { operation: "remove", domain: "acme.test", domains: 0 },
      },
    ]);
    expect(
      (
        await call(owner.actor, "organizations/invitations/create", {
          organizationId,
          email: "anyone@other.test",
        })
      ).status,
    ).toBe(200);
  });

  it("applies two managers' domain edits each to the list as it is, never to a stale copy", async () => {
    const owner = await person("domain-edits-owner");
    const admin = await person("domain-edits-admin");
    const organizationId = owner.organizationId;
    const adminActor = await join(owner, admin);
    await system.member.update({
      where: { organizationId_userId: { organizationId, userId: admin.id } },
      data: { role: "admin" },
    });
    const edit = (actor: Actor, path: string, domain: string) =>
      call(actor, `organizations/members/${path}`, { organizationId, domain });
    await edit(owner.actor, "addAllowedDomain", "a.test");

    // Both saw ["a.test"]: one adds a domain while the other removes the one they saw.
    await Promise.all([
      edit(owner.actor, "addAllowedDomain", "b.test"),
      edit(adminActor, "removeAllowedDomain", "a.test"),
    ]);
    await expect(
      system.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { allowedDomains: true },
      }),
    ).resolves.toEqual({ allowedDomains: ["b.test"] });
    expect(
      (
        await call(owner.actor, "organizations/invitations/create", {
          organizationId,
          email: "someone@other.test",
        })
      ).status,
    ).toBe(403);
  });

  it("counts a domain once toward the limit, however it is written", async () => {
    const owner = await person("domain-limit-owner");
    const organizationId = owner.organizationId;
    const add = (domain: string) =>
      call(owner.actor, "organizations/members/addAllowedDomain", { organizationId, domain });
    for (let index = 1; index < 20; index += 1) await add(`d${index}.test`);
    expect(await add("acme.test")).toMatchObject({ status: 200 });
    expect(await add("@ACME.test")).toMatchObject({ status: 200 });
    const listed = await call(owner.actor, "organizations/members/list", { organizationId });
    expect(listed.json.allowedDomains).toHaveLength(20);
    expect(await add("d21.test")).toMatchObject({
      status: 400,
      json: { message: "Add at most 20 allowed domains" },
    });
  });

  it("blocks new guests even on old links but preserves existing access until a manager removes it", async () => {
    const owner = await person("owner");
    const colleague = await person("member");
    const admin = await person("admin");
    const guest = await person("guest");
    const outsider = await person("outsider");
    const organizationId = owner.organizationId;
    const memberActor = await join(owner, colleague);
    const adminActor = await join(owner, admin);
    await system.member.update({
      where: { organizationId_userId: { organizationId, userId: admin.id } },
      data: { role: "admin" },
    });
    const spaceId = await sharedSpace(owner, "Client work");
    const actor = { ...owner.actor, spaceId };
    const link = async () => {
      const created = await call(actor, "spaces/invites/create", { spaceId });
      return new URL(created.json.url as string).pathname.split("/").at(-1)!;
    };
    const used = await link();
    expect((await call(guest.actor, "spaces/invites/accept", { token: used })).status).toBe(200);
    const another = await sharedSpace(owner, "Other work");
    const second = await call({ ...owner.actor, spaceId: another }, "spaces/invites/create", {
      spaceId: another,
    });
    expect(
      (
        await call(guest.actor, "spaces/invites/accept", {
          token: new URL(second.json.url as string).pathname.split("/").at(-1)!,
        })
      ).status,
    ).toBe(200);
    const token = await link();
    const policy = { organizationId, key: "allowGuests", allowed: false };
    expect((await call(memberActor, "organizations/setPolicy", policy)).status).toBe(403);
    expect((await call(adminActor, "organizations/setPolicy", policy)).status).toBe(200);
    await expect(
      system.auditEvent.findMany({
        where: { organizationId, action: "organization.policy.changed" },
        select: { metadata: true },
      }),
    ).resolves.toEqual([{ metadata: { key: "allowGuests", allowed: false } }]);

    expect(
      (await call(actor, "spaces/invites/create", { spaceId, email: outsider.email })).status,
    ).toBe(403);
    for (const path of ["spaces/invites/preview", "spaces/invites/accept"]) {
      expect((await call(outsider.actor, path, { token })).status).toBe(403);
      expect(await call(guest.actor, path, { token: used })).toMatchObject({ status: 200 });
    }
    expect((await call(memberActor, "spaces/invites/accept", { token })).status).toBe(200);
    const listed = await call(adminActor, "organizations/members/list", { organizationId });
    expect(listed.json.members).toContainEqual(
      expect.objectContaining({
        userId: guest.id,
        guest: true,
        manageable: true,
        roleChangeable: false,
      }),
    );
    const regular = await call(memberActor, "organizations/members/list", { organizationId });
    expect(regular.json.members).not.toContainEqual(expect.objectContaining({ userId: guest.id }));
    expect(
      (await call(adminActor, "organizations/members/remove", { organizationId, userId: guest.id }))
        .status,
    ).toBe(200);
    await expect(role(organizationId, guest.id)).resolves.toBeNull();
    await expect(
      system.spaceMember.count({ where: { organizationId, userId: guest.id } }),
    ).resolves.toBe(0);
  });

  it("invites and admits only addresses on an organization's allowed domains", async () => {
    const owner = await person("allowlist-owner");
    const insider = await person("allowlist-insider", { domain: "acme.test" });
    const outsider = await person("allowlist-outsider");
    const organizationId = owner.organizationId;
    // Invited before the limit, and the limit set without cancelling it, as a change racing
    // the invitation would leave it.
    const invitationId = await invite(owner, organizationId, outsider.email);
    await system.organization.update({
      where: { id: organizationId },
      data: { allowedDomains: ["acme.test"] },
    });
    for (const path of ["organizations/invitations/preview", "organizations/invitations/accept"]) {
      const refused = await call(outsider.actor, path, { invitationId });
      expect(refused).toMatchObject({
        status: 403,
        json: { message: "Your email domain is not allowed to join this organization" },
      });
      expect(JSON.stringify(refused.json)).not.toContain("acme");
    }
    await expect(role(organizationId, outsider.id)).resolves.toBeNull();
    await expect(
      system.invitation.findUnique({ where: { id: invitationId }, select: { status: true } }),
    ).resolves.toEqual({ status: "pending" });

    // Refused before the daily limits, so no email goes and none is counted.
    const sentBefore = sent.length;
    const countSent = () =>
      system.securityEvent.count({
        where: { type: "organization.invitation.sent", userId: owner.id },
      });
    const recordedBefore = await countSent();
    expect(
      await call(owner.actor, "organizations/invitations/create", {
        organizationId,
        email: "someone@other.test",
      }),
    ).toMatchObject({
      status: 403,
      json: {
        message: "Only email addresses on this organization's allowed domains can be invited",
      },
    });
    expect(sent.length).toBe(sentBefore);
    await expect(countSent()).resolves.toBe(recordedBefore);
    await expect(
      system.invitation.count({ where: { organizationId, email: "someone@other.test" } }),
    ).resolves.toBe(0);

    await join(owner, insider);
    await expect(role(organizationId, insider.id)).resolves.toEqual({ role: "member" });
  });

  it("keeps a Space link for those the allowed domains admit, without using it up", async () => {
    const owner = await person("link-owner");
    const colleague = await person("link-colleague");
    const outsider = await person("link-outsider");
    const unverified = await person("link-unverified", { domain: "acme.test", verified: false });
    const insider = await person("link-insider", { domain: "acme.test" });
    const organizationId = owner.organizationId;
    await join(owner, colleague);
    await call(owner.actor, "organizations/members/addAllowedDomain", {
      organizationId,
      domain: "acme.test",
    });
    const clients = await sharedSpace(owner, "Clients");
    const ownerIn = { ...owner.actor, spaceId: clients };
    const links = () => system.spaceInvite.count({ where: { spaceId: clients } });

    const sentBefore = sent.length;
    expect(
      (await call(ownerIn, "spaces/invites/create", { spaceId: clients, email: outsider.email }))
        .status,
    ).toBe(403);
    expect(sent.length).toBe(sentBefore);
    await expect(links()).resolves.toBe(0);
    // Someone already in the organization may be emailed a link to one more of its Spaces.
    expect(
      (await call(ownerIn, "spaces/invites/create", { spaceId: clients, email: colleague.email }))
        .status,
    ).toBe(200);

    const link = async () => {
      const created = await call(ownerIn, "spaces/invites/create", { spaceId: clients });
      return new URL(created.json.url as string).pathname.split("/").at(-1)!;
    };
    const token = await link();
    const unused = () =>
      system.spaceInvite.count({ where: { spaceId: clients, acceptedAt: null } });
    const open = await unused();
    for (const [someone, message] of [
      [outsider, "Your email domain is not allowed to join this organization"],
      [unverified, "Verify your email address to accept this invitation"],
    ] as const)
      for (const path of ["spaces/invites/preview", "spaces/invites/accept"])
        expect(await call(someone.actor, path, { token })).toMatchObject({
          status: 403,
          json: { message },
        });
    await expect(unused()).resolves.toBe(open);
    await expect(role(organizationId, outsider.id)).resolves.toBeNull();

    // The organization's own members and verified addresses on its domains may join.
    expect((await call(colleague.actor, "spaces/invites/preview", { token })).status).toBe(200);
    expect((await call(colleague.actor, "spaces/invites/accept", { token })).status).toBe(200);
    const next = await link();
    expect((await call(insider.actor, "spaces/invites/accept", { token: next })).status).toBe(200);
    await expect(role(organizationId, insider.id)).resolves.toEqual({ role: "guest" });
    // Someone already in the Space reopens their link whatever its domain rules.
    expect(await call(colleague.actor, "spaces/invites/preview", { token })).toMatchObject({
      status: 200,
      json: { alreadyMember: true },
    });
  });

  async function changeWhileWaiting(
    organizationId: string,
    update: (tx: Prisma.TransactionClient) => Promise<unknown>,
    request: () => Promise<unknown>,
  ) {
    const held = deferred<number>();
    const release = deferred<void>();
    const change = system.$transaction(async (tx) => {
      await lockOrganizationMembers(tx, organizationId);
      await update(tx);
      const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      held.resolve(backend!.pid);
      await release.promise;
    });
    const pid = await Promise.race([held.promise, change.then(() => 0)]);
    const pending = request();
    try {
      await vi.waitFor(async () => {
        const [row] = await system.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))
          ) AS waiting
        `;
        expect(row?.waiting).toBe(true);
      });
    } finally {
      release.resolve();
      await change;
    }
    return pending;
  }

  it("keeps a guest from becoming a full member during Space teardown", async () => {
    const owner = await person("owner");
    const guest = await person("guest");
    const spaceId = await sharedSpace(owner, "Existing");
    const link = await call(owner.actor, "spaces/invites/create", { spaceId });
    const token = new URL(link.json.url as string).pathname.split("/").at(-1)!;
    expect((await call(guest.actor, "spaces/invites/accept", { token })).status).toBe(200);
    const invitationId = await invite(owner, owner.organizationId, guest.email);
    await system.space.update({ where: { id: spaceId }, data: { deletingAt: new Date() } });
    const result = await call(guest.actor, "organizations/invitations/accept", { invitationId });
    expect(result.status).toBe(409);
    expect(await role(owner.organizationId, guest.id)).toEqual({ role: "guest" });
  });

  it("does not claim a Space for account deletion while another member joins it", async () => {
    const owner = await person("owner");
    const leaver = await person("leaver");
    const newcomer = await person("newcomer");
    const { organizationId } = owner;
    await join(owner, leaver);
    const spaceId = await sharedSpace({ ...leaver, organizationId }, "Team");
    await system.space.update({
      where: { id: spaceId },
      data: { enrollOrganizationMembers: true },
    });

    const result = await changeWhileWaiting(
      organizationId,
      async (tx) => {
        await lockOrganizationJoin(tx, organizationId, { userId: newcomer.id });
        await addOrganizationMember(tx, organizationId, { userId: newcomer.id }, "member");
      },
      () => claimSpacesLeavingWithAccount(system, leaver.id),
    );
    expect(result).toMatchObject({ spaceIds: expect.not.arrayContaining([spaceId]) });
    expect(
      (await system.space.findUniqueOrThrow({ where: { id: spaceId } })).deletingAt,
    ).toBeNull();
  });

  it("uses the current sharing choices after waiting to join and signals the invitee", async () => {
    const owner = await person("sharing-owner");
    const invited = await person("sharing-invited");
    const { organizationId } = owner;
    const before = await sharedSpace(owner, "Before");
    const after = await sharedSpace(owner, "After");
    await system.space.update({ where: { id: before }, data: { enrollOrganizationMembers: true } });
    const invitationId = await invite(owner, organizationId, invited.email);
    const billing = deferred<undefined>();
    syncSeats.mockImplementationOnce(() => billing.promise);
    const accepting = changeWhileWaiting(
      organizationId,
      async (tx) => {
        await tx.space.update({
          where: { id: before },
          data: { enrollOrganizationMembers: false },
        });
        await tx.space.update({ where: { id: after }, data: { enrollOrganizationMembers: true } });
      },
      () => call(invited.actor, "organizations/invitations/accept", { invitationId }),
    );
    try {
      await vi.waitFor(() =>
        expect(publishRosterChange).toHaveBeenCalledWith({
          spaceIds: [after],
          userIds: [invited.id],
        }),
      );
    } finally {
      billing.resolve(undefined);
    }
    const result = await accepting;
    expect(result).toMatchObject({ status: 200 });
    expect(
      await system.spaceMember.findMany({
        where: { userId: invited.id, spaceId: { in: [before, after] } },
        select: { spaceId: true },
      }),
    ).toEqual([{ spaceId: after }]);
  });

  function limitWhileWaiting(organizationId: string, request: () => Promise<unknown>) {
    return changeWhileWaiting(
      organizationId,
      (tx) =>
        tx.organization.update({
          where: { id: organizationId },
          data: { allowedDomains: ["acme.test"] },
        }),
      request,
    );
  }

  it("refuses a join when the allowed domains change while it waits", async () => {
    const owner = await person("racing-owner");
    const invited = await person("racing-invited");
    const linked = await person("racing-linked");
    const organizationId = owner.organizationId;
    const invitationId = await invite(owner, organizationId, invited.email);
    expect(
      await limitWhileWaiting(organizationId, () =>
        call(invited.actor, "organizations/invitations/accept", { invitationId }),
      ),
    ).toMatchObject({ status: 403 });
    await expect(role(organizationId, invited.id)).resolves.toBeNull();

    await system.organization.update({
      where: { id: organizationId },
      data: { allowedDomains: [] },
    });
    const clients = await sharedSpace(owner, "Clients");
    const created = await call({ ...owner.actor, spaceId: clients }, "spaces/invites/create", {
      spaceId: clients,
    });
    const token = new URL(created.json.url as string).pathname.split("/").at(-1)!;
    expect(
      await limitWhileWaiting(organizationId, () =>
        call(linked.actor, "spaces/invites/accept", { token }),
      ),
    ).toMatchObject({ status: 403 });
    await expect(
      system.spaceInvite.count({ where: { spaceId: clients, acceptedAt: null } }),
    ).resolves.toBe(1);
  });

  it("signals managers and the departed guests, not other members, when cleanup deletes guests", async () => {
    const owner = await person("owner");
    const admin = await person("admin");
    const member = await person("member");
    const guest = await person("guest");
    const another = await person("another");
    const organizationId = owner.organizationId;
    const rows = [
      [admin, "member, admin"],
      [member, "member"],
      [guest, "guest"],
      [another, "guest"],
    ] as const;
    await system.member.createMany({
      data: rows.map(([user, role]) => ({
        id: randomUUID(),
        organizationId,
        userId: user.id,
        role,
        createdAt: new Date(),
      })),
    });
    const listener = await db.pool.connect();
    const topic = (who: Person) => `organization-changes:${who.id}`;
    const topics = [owner, admin, member, guest, another].map(topic);
    const received: { topic: string; payload: string }[] = [];
    listener.on("notification", ({ payload }) => {
      if (!payload) return;
      const signal = JSON.parse(payload);
      if (topics.includes(signal.topic)) received.push(signal);
    });
    try {
      await listener.query("LISTEN rakazo_events");
      await system.member.deleteMany({ where: { organizationId, role: "guest" } });
      await listener.query("SELECT 1");
      expect(received.sort((a, b) => a.topic.localeCompare(b.topic))).toEqual(
        [owner, admin, guest, another]
          .map(topic)
          .sort()
          .map((topic) => ({ topic, payload: "" })),
      );
    } finally {
      listener.release(true);
    }
  });

  it("signals each member, and only them, after every change to the members", async () => {
    const owner = await person("owner");
    const alice = await person("alice");
    const bob = await person("bob");
    const organizationId = owner.organizationId;
    const topic = (who: Person) => `organization-changes:${who.id}`;
    const signalled = async (action: () => Promise<unknown>, expected: Person[]) => {
      organizationSignals.length = 0;
      await action();
      await vi.waitFor(() =>
        expect([...new Set(organizationSignals)].sort()).toEqual(expected.map(topic).sort()),
      );
    };

    // Exactly the members hear each change: never the invitee, nor anyone removed earlier.
    // Accepting signals the member who joined as well as the ones already there.
    await signalled(() => join(owner, alice), [owner, alice]);
    let invitationId = "";
    await signalled(async () => {
      invitationId = await invite(owner, organizationId, bob.email);
    }, [owner, alice]);
    await signalled(
      () =>
        call(owner.actor, "organizations/members/setRole", {
          organizationId,
          userId: alice.id,
          role: "admin",
        }),
      [owner, alice],
    );
    // Someone removed hears it too, so their own list drops the organization.
    await signalled(
      () => call(owner.actor, "organizations/members/remove", { organizationId, userId: alice.id }),
      [owner, alice],
    );
    await signalled(
      () => call(owner.actor, "organizations/invitations/cancel", { organizationId, invitationId }),
      [owner],
    );
  });
});
