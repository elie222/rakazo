import { describe, expect, it, vi } from "vitest";
import { pageImageSourceLabels } from "./run-tools-page-images.js";

describe("chat files a page picture can use", () => {
  const labels = async (privateMemberUserId: string | null) => {
    const findMany = vi.fn(async () => [{ id: "file-1", name: "plan.png" }]);
    const ctx = {
      run: { spaceId: "space-1", userId: "user-1" },
      bot: { id: "bot-1" },
      thread: { groupId: "group-1" },
      privateMemberUserId,
      deps: { prisma: { artifact: { findMany } } },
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
});
