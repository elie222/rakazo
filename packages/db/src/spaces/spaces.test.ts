import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createSpaceForMember } from "./spaces.js";

describe("createSpaceForMember", () => {
  it("refuses an explicit destination organization that is not the caller's home", async () => {
    const tx = {
      spaceMember: {
        findUnique: vi.fn(async () => ({
          organizationId: "org-current",
          member: { role: "member" },
        })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => run(tx)),
    } as unknown as PrismaClient;

    await expect(
      createSpaceForMember(
        prisma,
        {
          currentSpaceId: "space-1",
          userId: "user-1",
          name: "New Space",
        },
        "org-other",
      ),
    ).rejects.toMatchObject({
      kind: "FORBIDDEN",
      message: "Only full organization members can create a space",
    });
    expect(tx.spaceMember.findUnique).toHaveBeenCalledOnce();
  });
});
