import { describe, expect, it, vi } from "vitest";
import { pageImageSourceLabels } from "./run-tools-page-images.js";

describe("chat files a page picture can use", () => {
  const labels = async (privateMemberUserId: string | null, workspaceId?: string) => {
    const findMany = vi.fn(async () => [{ id: "file-1", name: "plan.png" }]);
    const ctx = {
      run: { spaceId: "space-1", userId: "user-1" },
      bot: { id: "bot-1" },
      thread: { groupId: "group-1", externalConversationId: workspaceId ?? null },
      privateMemberUserId,
      deps: {
        prisma: {
          artifact: { findMany },
          run: {
            findUnique: async () => ({
              thread: { externalConversation: { workspaceId, userId: "user-1" } },
            }),
          },
        },
      },
    };
    await pageImageSourceLabels(ctx as never, { plan: "file-1" });
    return (findMany.mock.calls[0] as unknown as [{ where: { AND: unknown } }])[0].where.AND;
  };

  it("leaves out the run's user's private-chat files in a group", async () => {
    expect(await labels(null)).toEqual([{ OR: [{ memberUserId: null }] }]);
  });

  it("reaches them from that member's own private chat", async () => {
    expect(await labels("user-1")).toEqual([
      { OR: [{ memberUserId: null }, { memberUserId: "user-1" }] },
    ]);
  });

  it("reaches a Business chat's files from that chat, and none from a shared channel", async () => {
    expect(await labels(null, "biz:conn-1:bot-1")).toEqual([
      { OR: [{ memberUserId: null }, { memberUserId: "user-1" }] },
    ]);
    expect(await labels(null, "T-1")).toEqual([{ OR: [{ memberUserId: null }] }]);
  });
});
