import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  getBotComputerSize,
  getLocalComputerSize,
  saveBotComputerSize,
  saveLocalComputerSize,
} from "./local-computer-size.js";

const localSizes = { memoryGb: [2, 4], cpus: [1, 2], defaults: { memoryGb: 2, cpus: 2 } };
const actor = { userId: "user-1" };

function fixture({
  sizes = localSizes,
  botsRunOn = "local-vm",
  memoryGb = null,
}: {
  sizes?: typeof localSizes | null;
  botsRunOn?: string;
  memoryGb?: number | null;
} = {}) {
  const update = vi.fn();
  const publishSpaceChange = vi.fn();
  const deps = {
    events: { publishSpaceChange },
    prisma: {
      user: {
        findUniqueOrThrow: async () => ({
          localComputerMemoryGb: memoryGb,
          localComputerCpus: null,
        }),
        update,
      },
    },
    sandbox: {
      describe: () => ({ id: "local-vm", capabilities: sizes ? { localSizes: sizes } : {} }),
      provisionKind: async () => botsRunOn,
    },
  } as unknown as Parameters<typeof getLocalComputerSize>[0];
  return { deps, update, publishSpaceChange };
}

describe("local computer size", () => {
  it.each([
    ["the provider offers no sizes", { sizes: null }],
    ["bots work on the Mac itself", { botsRunOn: "desktop" }],
  ])("has nothing to choose when %s", async (_when, setup) => {
    const { deps, update } = fixture(setup);
    expect(await getLocalComputerSize(deps, actor)).toBeNull();
    await expect(
      saveLocalComputerSize(deps, actor, { memoryGb: 2, cpus: 1 }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps showing a saved size this Mac no longer offers", async () => {
    await expect(getLocalComputerSize(fixture({ memoryGb: 3 }).deps, actor)).resolves.toEqual({
      saved: { memoryGb: 3, cpus: null },
      options: { ...localSizes, memoryGb: [2, 3, 4] },
    });
  });

  it("saves an offered size or the default to the account, and refuses any other", async () => {
    const { deps, update, publishSpaceChange } = fixture();
    await saveLocalComputerSize(deps, actor, { memoryGb: 4 });
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith("preferences:user-1", "preferences");
    expect(update).toHaveBeenLastCalledWith({
      where: { id: "user-1" },
      data: { localComputerMemoryGb: 4, localComputerCpus: undefined },
    });
    await saveLocalComputerSize(deps, actor, { cpus: null });
    expect(update).toHaveBeenLastCalledWith({
      where: { id: "user-1" },
      data: { localComputerMemoryGb: undefined, localComputerCpus: null },
    });
    for (const size of [{ memoryGb: 64 }, { cpus: 64 }])
      await expect(saveLocalComputerSize(deps, actor, size)).rejects.toMatchObject({
        kind: "BAD_REQUEST",
      });
    expect(update).toHaveBeenCalledTimes(2);
  });
});

describe("bot computer size", () => {
  const member = { userId: "member", spaceId: "space-1" } as Actor;

  /** A bot of "owner", whose account chose 16 GB on a larger Mac, opened by a member who may edit it or not. */
  function botFixture({ scope = "dedicated", mayEdit = true } = {}) {
    const row = {
      id: "bot-1",
      userId: "owner",
      conversationMode: "shared",
      access: "space",
      spaceRole: mayEdit ? "editor" : "user",
    };
    const { deps, publishSpaceChange } = fixture({ memoryGb: 16 });
    const findOwner = vi.spyOn(deps.prisma.user, "findUniqueOrThrow");
    const update = vi.fn();
    Object.assign(deps.prisma, {
      bot: {
        findFirst: async () => ({
          ...row,
          localComputerMemoryGb: null,
          localComputerCpus: 1,
          computer: { id: "computer-1", scope, userId: "owner" },
        }),
      },
      $transaction: (work: (tx: unknown) => unknown) =>
        work({ $queryRaw: async () => [row], bot: { update } }),
    });
    return { deps, findOwner, update, publishSpaceChange };
  }

  it("follows the account of the bot's owner, not of the person asking", async () => {
    const { deps, findOwner } = botFixture();
    await expect(getBotComputerSize(deps, member, "bot-1")).resolves.toEqual({
      saved: { memoryGb: null, cpus: 1 },
      options: { ...localSizes, defaults: { memoryGb: 16, cpus: 2 } },
    });
    expect(findOwner.mock.calls[0]![0].where).toEqual({ id: "owner" });
  });

  it("has nothing to choose while the bot uses the shared computer", async () => {
    const { deps, update } = botFixture({ scope: "team" });
    await expect(getBotComputerSize(deps, member, "bot-1")).resolves.toBeNull();
    await expect(
      saveBotComputerSize(deps, member, { botId: "bot-1", memoryGb: 2 }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    expect(update).not.toHaveBeenCalled();
  });

  it("saves to the bot for someone who may edit it, tells its Space, and refuses anyone else", async () => {
    const editor = botFixture();
    await saveBotComputerSize(editor.deps, member, { botId: "bot-1", memoryGb: 2 });
    expect(editor.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "bot-1" },
      data: { localComputerMemoryGb: 2, localComputerCpus: undefined },
    });
    expect(editor.publishSpaceChange).toHaveBeenCalledExactlyOnceWith("space-1", "computerUpdates");
    const viewer = botFixture({ mayEdit: false });
    await expect(getBotComputerSize(viewer.deps, member, "bot-1")).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    await expect(
      saveBotComputerSize(viewer.deps, member, { botId: "bot-1", memoryGb: 2 }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(viewer.update).not.toHaveBeenCalled();
  });
});
