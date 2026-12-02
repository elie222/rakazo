import { createRouterClient } from "@orpc/server";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { managesToolCallRecords } from "./spaces.js";

const actor = {
  userId: "user-fixture",
  spaceId: "space-fixture",
  email: "fixture@example.test",
  isDeploymentOwner: false,
};

function withRole(role: string | null) {
  const findUnique = vi.fn().mockResolvedValue(role === null ? null : { role });
  return { prisma: { spaceMember: { findUnique } } as unknown as PrismaClient, findUnique };
}

describe("who may change whether a Space keeps tool call details", () => {
  it("lets any owner of the Space decide, including one who did not create it", async () => {
    const { prisma, findUnique } = withRole("owner");
    await expect(managesToolCallRecords(prisma, actor)).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { role: true },
    });
  });

  it("reads an owner role inside a list of roles", async () => {
    await expect(managesToolCallRecords(withRole("member, owner").prisma, actor)).resolves.toBe(
      true,
    );
  });

  it("refuses a plain member and someone outside the Space", async () => {
    await expect(managesToolCallRecords(withRole("member").prisma, actor)).resolves.toBe(false);
    await expect(managesToolCallRecords(withRole(null).prisma, actor)).resolves.toBe(false);
  });
});

describe("spaceSettings.keepToolCallRecords", () => {
  function routerClient(role: string | null, keeps = true) {
    const spaceFindUnique = vi.fn().mockResolvedValue({ keepToolCallRecords: keeps });
    const router = createRouter({
      prisma: {
        $queryRaw: vi.fn().mockResolvedValue([{ bypass: null }]),
        spaceMember: {
          findUnique: vi.fn().mockResolvedValue(role === null ? null : { role }),
        },
        space: { findUnique: spaceFindUnique },
      },
      env: { webOrigin: "http://localhost:5173", defaultProvider: "fake", defaultModel: "fake" },
      dataDir: "/tmp/spaces-tool-call-records-test",
    } as unknown as RouterDeps);
    return {
      client: createRouterClient(router, { context: { actor } }),
      spaceFindUnique,
    };
  }

  it("refuses a plain member reading whether a Space keeps tool call details", async () => {
    const { client, spaceFindUnique } = routerClient("member");
    await expect(client.spaceSettings.keepToolCallRecords()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(spaceFindUnique).not.toHaveBeenCalled();
  });

  it("lets a Space owner read whether the Space keeps tool call details", async () => {
    const { client } = routerClient("owner", false);
    await expect(client.spaceSettings.keepToolCallRecords()).resolves.toEqual({ keeps: false });
  });
});
