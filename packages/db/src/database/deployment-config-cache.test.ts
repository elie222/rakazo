import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../generated/prisma/client.js";
import { withDeploymentConfigCache } from "./deployment-config-cache.js";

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

  it("does not cache non-config models", async () => {
    const run = makeWrappedClient("test-other-model", () => 1_000);
    const query = vi.fn(async () => ({ id: "m-1" }));

    await run({ model: "Message", operation: "findUnique", args: { where: { id: "m-1" } }, query });
    await run({ model: "Message", operation: "findUnique", args: { where: { id: "m-1" } }, query });
    expect(query).toHaveBeenCalledTimes(2);
  });
});
