import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { IDENTITY_CONFIRMATION_REQUIRED } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router-test-support.js";
import { MAX_API_KEYS_PER_ACCOUNT } from "./api-key-routes.js";

const actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: false,
} satisfies Actor;

function setup({
  confirmed = true,
  plans,
  existing = 0,
  maxApiKeysPerAccount,
}: {
  confirmed?: boolean;
  plans?: { status: string | null; trialEndsAt?: Date }[];
  existing?: number;
  maxApiKeysPerAccount?: number;
} = {}) {
  const deleteMany = vi.fn(async ({ where }: { where: { id: string; referenceId: string } }) => ({
    count: where.id === "key-1" && where.referenceId === actor.userId ? 1 : 0,
  }));
  const createApiKey = vi.fn(async (_userId: string, name: string) => ({
    id: "key-2",
    key: "rkz_secret",
    name,
    start: "rkz_se",
    createdAt: new Date("2026-11-25T00:00:00Z"),
  }));
  const held = new Set<string>();
  const deps = {
    billing: plans ? {} : undefined,
    prisma: {
      billingAccount: { findMany: async () => plans },
      $queryRaw: async (sql: TemplateStringsArray, key: string) => {
        if (sql[0]?.includes("DELETE")) {
          held.delete(key);
          return [];
        }
        if (held.has(key)) return [];
        held.add(key);
        return [{ fence: 1n }];
      },
      apiKey: {
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => existing),
        deleteMany,
      },
    } as unknown as PrismaClient,
    events: { publishSpaceChange: vi.fn(async () => undefined) },
    auth: {
      createApiKey,
      hasRecentIdentityConfirmation: vi.fn(async () => confirmed),
    },
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      ...(maxApiKeysPerAccount !== undefined ? { maxApiKeysPerAccount } : {}),
    },
  } as unknown as RouterDeps;
  const client = createRouterClient(createRouter(deps), {
    context: { actor, sessionId: "session-1" } as never,
  });
  return { client, createApiKey, deleteMany };
}

describe("API key procedures", () => {
  it("shows a new key once, for the signed-in person", async () => {
    const { client, createApiKey } = setup();
    await expect(client.apiKeys.create({ name: "laptop" })).resolves.toMatchObject({
      id: "key-2",
      name: "laptop",
      key: "rkz_secret",
      lastUsedAt: null,
    });
    expect(createApiKey).toHaveBeenCalledWith(actor.userId, "laptop");
  });

  it.each([
    { label: "no customer", plans: [] },
    { label: "checkout only", plans: [{ status: null }] },
    { label: "incomplete", plans: [{ status: "incomplete" }] },
    { label: "canceled", plans: [{ status: "canceled" }] },
    { label: "expired trial", plans: [{ status: "trialing", trialEndsAt: new Date(0) }] },
  ])("refuses API key creation with $label", async ({ plans }) => {
    const { client, createApiKey } = setup({ plans });
    await expect(client.apiKeys.create({ name: "laptop" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(createApiKey).not.toHaveBeenCalled();
    await expect(client.apiKeys.list()).resolves.toEqual([]);
  });

  it.each(["active", "trialing"])("allows a member with an %s plan", async (status) => {
    const { client } = setup({
      plans: [{ status: null }, { status, trialEndsAt: new Date("2100-01-01") }],
    });
    await expect(client.apiKeys.create({ name: "laptop" })).resolves.toMatchObject({ id: "key-2" });
  });

  it("asks the person to confirm it's them before making a key", async () => {
    const { client, createApiKey } = setup({ confirmed: false });
    await expect(client.apiKeys.create({ name: "laptop" })).rejects.toMatchObject({
      code: IDENTITY_CONFIRMATION_REQUIRED,
    });
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it("keeps two requests from taking the last slot together", async () => {
    const { client, createApiKey } = setup({ maxApiKeysPerAccount: 1 });
    const started = deferred<void>();
    const finish = deferred<void>();
    const create = createApiKey.getMockImplementation()!;
    createApiKey.mockImplementationOnce(async (userId, name) => {
      started.resolve();
      await finish.promise;
      return create(userId, name);
    });
    const first = client.apiKeys.create({ name: "first" });
    await started.promise;
    try {
      await expect(client.apiKeys.create({ name: "second" })).rejects.toMatchObject({
        kind: "CONFLICT",
      });
      expect(createApiKey).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve();
      await first;
    }
  });

  it("stops at the per-account limit", async () => {
    const { client, createApiKey } = setup({ existing: MAX_API_KEYS_PER_ACCOUNT });
    await expect(client.apiKeys.create({ name: "one more" })).rejects.toMatchObject({
      kind: "CONFLICT",
    });
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it("enforces a configured per-account key limit above or below the default", async () => {
    const tighter = setup({ existing: 2, maxApiKeysPerAccount: 2 });
    await expect(tighter.client.apiKeys.create({ name: "third" })).rejects.toMatchObject({
      kind: "CONFLICT",
    });
    expect(tighter.createApiKey).not.toHaveBeenCalled();

    const wider = setup({ existing: MAX_API_KEYS_PER_ACCOUNT, maxApiKeysPerAccount: 100 });
    await expect(wider.client.apiKeys.create({ name: "fifty-first" })).resolves.toMatchObject({
      id: "key-2",
      name: "fifty-first",
    });
    expect(wider.createApiKey).toHaveBeenCalledWith(actor.userId, "fifty-first");
  });

  it("revokes only the caller's own key", async () => {
    const { client, deleteMany } = setup();
    await expect(client.apiKeys.revoke({ id: "key-1" })).resolves.toEqual({ ok: true });
    await expect(client.apiKeys.revoke({ id: "someone-elses" })).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
    expect(deleteMany).toHaveBeenLastCalledWith({
      where: { id: "someone-elses", referenceId: actor.userId },
    });
  });
});
