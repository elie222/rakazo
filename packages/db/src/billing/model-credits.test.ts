import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../generated/prisma/client.js";
import { creditAccount, hasFinalModelCost } from "./model-credits.js";

describe("creditAccount", () => {
  const organizationId = "credit-race-fixture";
  const account = { organizationId, balanceMicros: 0n, mode: null };

  function fixture({
    existing = null,
    error,
  }: {
    existing?: typeof account | null;
    error?: Error;
  } = {}) {
    const findUnique = vi.fn().mockResolvedValue(existing);
    const create = error
      ? vi.fn().mockRejectedValueOnce(error)
      : vi.fn().mockResolvedValue(account);
    const findUniqueOrThrow = vi.fn().mockResolvedValue(account);
    const prisma = {
      modelCreditAccount: { findUnique, create, findUniqueOrThrow },
    } as unknown as PrismaClient;
    return { prisma, findUnique, create, findUniqueOrThrow };
  }

  it("returns an existing account without opening a write transaction", async () => {
    const { prisma, create, findUniqueOrThrow } = fixture({ existing: account });

    await expect(creditAccount(prisma, organizationId)).resolves.toBe(account);
    expect(create).not.toHaveBeenCalled();
    expect(findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("returns the winning account after a concurrent first create conflicts", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
      meta: { modelName: "ModelCreditAccount", target: ["organizationId"] },
    });
    const { prisma, create, findUniqueOrThrow } = fixture({ error: conflict });

    await expect(creditAccount(prisma, organizationId)).resolves.toBe(account);
    expect(create).toHaveBeenCalledOnce();
    expect(findUniqueOrThrow).toHaveBeenCalledExactlyOnceWith({ where: { organizationId } });
  });

  it("returns the account without another read when create succeeds", async () => {
    const { prisma, create, findUniqueOrThrow } = fixture();

    await expect(creditAccount(prisma, organizationId)).resolves.toBe(account);
    expect(create).toHaveBeenCalledOnce();
    expect(findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it.each([
    new Error("Connection failed"),
    new Prisma.PrismaClientKnownRequestError("Foreign key constraint failed", {
      code: "P2003",
      clientVersion: "test",
    }),
  ])("propagates other failures without reading an account: %s", async (error) => {
    const { prisma, findUniqueOrThrow } = fixture({ error });

    await expect(creditAccount(prisma, organizationId)).rejects.toBe(error);
    expect(findUniqueOrThrow).not.toHaveBeenCalled();
  });
});

describe("hasFinalModelCost", () => {
  it("treats a free local call as final, but not a catalog estimate", () => {
    expect(
      hasFinalModelCost({ costUsd: 0, costSource: "free-endpoint", usageSource: "provider" }),
    ).toBe(true);
    expect(
      hasFinalModelCost({ costUsd: 0, costSource: "pi-catalog-estimate", usageSource: "provider" }),
    ).toBe(false);
  });
});
