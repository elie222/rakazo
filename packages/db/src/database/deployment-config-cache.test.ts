import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../generated/prisma/client.js";
import {
  withDeploymentConfigCache,
  withDeploymentConfigTransactionTracking,
} from "./deployment-config-cache.js";

type QueryCallback = (params: {
  model?: string;
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
  __internalParams?: { transaction?: { kind?: string }; dataPath?: unknown[] };
}) => Promise<unknown>;

function makeWrappedClient(scope: string, now: () => number, ttlMs = 15_000) {
  let handler: QueryCallback | undefined;
  const base = {
    $extends(ext: { query: { $allModels: { $allOperations: QueryCallback } } }) {
      handler = ext.query.$allModels.$allOperations;
      return base;
    },
  } as unknown as PrismaClient;
  withDeploymentConfigCache(base, scope, { ttlMs, now });
  return handler!;
}

describe("withDeploymentConfigCache", () => {
  it("caches reads until TTL expires and isolates returned clones", async () => {
    let clock = 1_000;
    const run = makeWrappedClient("test-ttl-scope", () => clock, 5_000);
    const query = vi.fn(async () => ({ id: "default", modelCreditsEnabled: true }));

    const first = (await run({
      model: "DeploymentSettings",
      operation: "findUnique",
      args: { where: { id: "default" } },
      query,
    })) as { modelCreditsEnabled: boolean };
    first.modelCreditsEnabled = false;

    const second = (await run({
      model: "DeploymentSettings",
      operation: "findUnique",
      args: { where: { id: "default" } },
      query,
    })) as { modelCreditsEnabled: boolean };
    expect(second.modelCreditsEnabled).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);

    clock += 5_001;
    await run({
      model: "DeploymentSettings",
      operation: "findUnique",
      args: { where: { id: "default" } },
      query,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("invalidates across clients sharing the same scope on writes and bypasses transactions", async () => {
    let version = 1;
    const reader = makeWrappedClient("test-shared-scope", () => 1_000);
    const writer = makeWrappedClient("test-shared-scope", () => 1_000);
    const query = vi.fn(async () => ({ id: "default", version }));

    expect(
      await reader({
        model: "DeploymentSettings",
        operation: "findUnique",
        args: { where: { id: "default" } },
        query,
      }),
    ).toEqual({ id: "default", version: 1 });

    // Reads inside a transaction always bypass the cache.
    version = 2;
    expect(
      await reader({
        model: "DeploymentSettings",
        operation: "findUnique",
        args: { where: { id: "default" } },
        query,
        __internalParams: { transaction: { kind: "itx" } },
      }),
    ).toEqual({ id: "default", version: 2 });

    // A write on a separate client for the same DB scope invalidates the reader's cache.
    await writer({
      model: "DeploymentSettings",
      operation: "upsert",
      args: { where: { id: "default" } },
      query: vi.fn(async () => ({ id: "default", version: 2 })),
    });

    expect(
      await reader({
        model: "DeploymentSettings",
        operation: "findUnique",
        args: { where: { id: "default" } },
        query,
      }),
    ).toEqual({ id: "default", version: 2 });
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("does not cache pre-commit reads while a write transaction is open and invalidates on commit", async () => {
    let committedVersion = 1;
    const reader = makeWrappedClient("test-tx-commit-scope", () => 1_000);
    const writer = makeWrappedClient("test-tx-commit-scope", () => 1_000);
    const txClient = withDeploymentConfigTransactionTracking({
      $transaction: async <R>(fn: () => Promise<R>) => fn(),
    });
    const readQuery = vi.fn(async () => ({ id: "composio", ciphertext: `v${committedVersion}` }));

    // Prime cache with v1.
    expect(
      await reader({
        model: "IntegrationProviderConfig",
        operation: "findUnique",
        args: { where: { id: "composio" } },
        query: readQuery,
      }),
    ).toEqual({ id: "composio", ciphertext: "v1" });

    const commitGate = deferred();

    const txPromise = txClient.$transaction(async () => {
      await writer({
        model: "IntegrationProviderConfig",
        operation: "upsert",
        args: { where: { id: "composio" } },
        query: vi.fn(async () => ({ id: "composio", ciphertext: "v2" })),
        __internalParams: { transaction: { kind: "itx" } },
      });
      // Concurrent read before commit sees v1 from Postgres but must NOT refill the cache.
      expect(
        await reader({
          model: "IntegrationProviderConfig",
          operation: "findUnique",
          args: { where: { id: "composio" } },
          query: readQuery,
        }),
      ).toEqual({ id: "composio", ciphertext: "v1" });
      await commitGate.promise;
      committedVersion = 2;
    });

    commitGate.resolve();
    await txPromise;

    // After commit, the next read must see v2, not the pre-commit v1.
    expect(
      await reader({
        model: "IntegrationProviderConfig",
        operation: "findUnique",
        args: { where: { id: "composio" } },
        query: readQuery,
      }),
    ).toEqual({ id: "composio", ciphertext: "v2" });
    expect(readQuery).toHaveBeenCalledTimes(3);
  });

  it("does not cache non-config models", async () => {
    const run = makeWrappedClient("test-other-model", () => 1_000);
    const query = vi.fn(async () => ({ id: "m-1" }));

    await run({ model: "Message", operation: "findUnique", args: { where: { id: "m-1" } }, query });
    await run({ model: "Message", operation: "findUnique", args: { where: { id: "m-1" } }, query });
    expect(query).toHaveBeenCalledTimes(2);
  });
});
