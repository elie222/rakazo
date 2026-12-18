import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { AdminContext } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";
import { computerDeleteCommand } from "./computer-delete.js";

const computer = {
  id: "computer_1",
  spaceId: "space_1",
  userId: "user_1",
  homeKey: "home_1",
  kind: "fake",
  providerRef: "ref_1",
  scope: "team",
  state: "suspended",
};

function run(
  bots: { id: string }[],
  confirm: boolean,
  kind = computer.kind,
  memberBotId: string | null = null,
) {
  const findUnique = vi.fn().mockResolvedValue({ ...computer, kind, bots, memberBotId });
  const context = {
    prisma: { computer: { findUnique } } as unknown as PrismaClient,
    signal: new AbortController().signal,
  } as AdminContext;
  return computerDeleteCommand.parse(["computer_1"], { confirm })!(context);
}

describe("computer delete", () => {
  it("previews the deletion without --confirm", async () => {
    await expect(run([], false)).resolves.toMatchObject({
      json: { computerId: "computer_1", deleted: false },
    });
  });

  it("refuses a computer a bot still uses, even with --confirm", async () => {
    await expect(run([{ id: "bot_1" }], true)).rejects.toBeInstanceOf(AdminCommandError);
  });

  it("refuses a member's own computer while their private chat still uses it", async () => {
    await expect(run([], true, computer.kind, "bot_1")).rejects.toBeInstanceOf(AdminCommandError);
  });

  it("refuses a computer that runs on its owner's machine", async () => {
    await expect(run([], true, "desktop")).rejects.toBeInstanceOf(AdminCommandError);
  });
});
