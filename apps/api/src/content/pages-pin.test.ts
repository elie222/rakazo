import type { Actor } from "@autobots/contracts";
import { pageChangesScope } from "@autobots/db";
import { describe, expect, it, vi } from "vitest";
import { pinPage } from "./pages.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "user@autobots.test",
  isDeploymentOwner: true,
};

describe("pinPage realtime signal", () => {
  it("signals pages subscribers when pinPage changes pinnedAt", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const row = {
      id: "page-1",
      title: "Plan",
      botId: "bot-1",
      groupId: null,
      visibility: "private",
      currentVersion: 1,
      pinnedAt: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const prisma = {
      page: {
        findFirst: vi.fn(async () => row),
        update: vi.fn(async () => ({ ...row, pinnedAt: new Date(1000) })),
        findUnique: vi.fn(async () => ({
          userId: actor.userId,
          grants: [],
          reviewGrants: [],
        })),
      },
    };

    const result = await pinPage(prisma as never, actor, "page-1", true, {
      publishSpaceChange,
    } as never);

    expect(result.pinned).toBe(true);
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      pageChangesScope(actor.userId),
      "pages",
    );
  });
});
