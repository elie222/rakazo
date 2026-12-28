import { describe, expect, it, vi } from "vitest";
import { getLocalComputerSize, saveLocalComputerSize } from "./local-computer-size.js";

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
