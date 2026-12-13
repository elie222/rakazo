import type { Actor } from "@rakazo/contracts";
import { pageChangesScope } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { pinPage, setPageChatUpdates } from "./pages.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

describe("pinPage realtime signal", () => {
  it("signals pages and pins subscribers when pinPage adds a pin", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const row = {
      id: "page-1",
      title: "Plan",
      botId: "bot-1",
      groupId: null,
      visibility: "private",
      currentVersion: 1,
      sidebarPins: [],
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: "page-1" }]),
      page: {
        findUniqueOrThrow: vi.fn(async () => row),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      sidebarPin: {
        count: vi.fn(async () => 0),
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: "pin-1" })),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
      page: {
        findFirst: vi.fn(async () => row),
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
    expect(tx.sidebarPin.create).toHaveBeenCalledOnce();
    expect(publishSpaceChange).toHaveBeenCalledWith(pageChangesScope(actor.userId), "pages");
    expect(publishSpaceChange).toHaveBeenCalledWith(actor.spaceId, "pins");
  });
});

describe("setPageChatUpdates realtime signal", () => {
  const row = {
    id: "page-1",
    title: "Plan",
    botId: "bot-1",
    groupId: null,
    visibility: "private",
    currentVersion: 1,
    pinnedAt: null,
    chatUpdates: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    sidebarPins: [],
  };
  const prismaFor = () => ({
    page: {
      findFirst: vi.fn(async () => row),
      findUnique: vi.fn(async () => ({ userId: actor.userId, grants: [], reviewGrants: [] })),
      update: vi.fn(async () => ({ ...row, chatUpdates: false })),
    },
  });

  it("signals pages subscribers when the setting changes", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const prisma = prismaFor();
    const result = await setPageChatUpdates(prisma as never, actor, "page-1", false, {
      publishSpaceChange,
    } as never);
    expect(result.chatUpdates).toBe(false);
    expect(publishSpaceChange).toHaveBeenCalledWith(pageChangesScope(actor.userId), "pages");
  });

  it("signals nothing when the setting already matches", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const prisma = prismaFor();
    await setPageChatUpdates(prisma as never, actor, "page-1", true, {
      publishSpaceChange,
    } as never);
    expect(prisma.page.update).not.toHaveBeenCalled();
    expect(publishSpaceChange).not.toHaveBeenCalled();
  });
});
