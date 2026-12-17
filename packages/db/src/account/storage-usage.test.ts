import { StorageFullError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { assertUserStorageAvailable } from "./storage-usage.js";

function prisma(used: number) {
  return {
    artifact: { aggregate: async () => ({ _sum: { size: used } }) },
    computer: { aggregate: async () => ({ _sum: { homeStorageBytes: 0n } }) },
  } as unknown as PrismaClient;
}

describe("assertUserStorageAvailable", () => {
  it("counts bytes an import has admitted but not inserted yet", async () => {
    await expect(assertUserStorageAvailable(prisma(40), "user", 100, 50, 20)).rejects.toMatchObject(
      { message: "Storage is full: 60 B of 100 B used. Delete files in Artifacts to free space." },
    );
    await expect(
      assertUserStorageAvailable(prisma(40), "user", 100, 50, 20),
    ).rejects.toBeInstanceOf(StorageFullError);
    // The same file fits when those bytes are not reserved, and when the reserved total still fits.
    await expect(assertUserStorageAvailable(prisma(40), "user", 100, 50)).resolves.toBeUndefined();
    await expect(
      assertUserStorageAvailable(prisma(40), "user", 100, 40, 20),
    ).resolves.toBeUndefined();
  });

  it("does not query when the deployment sets no limit", async () => {
    await expect(
      assertUserStorageAvailable(prisma(40), "user", undefined, 1, 10_000),
    ).resolves.toBeUndefined();
  });
});
