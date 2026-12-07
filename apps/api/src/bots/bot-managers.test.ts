import { describe, expect, it, vi } from "vitest";
import { changesBotBehavior, requireBotManager } from "./bot-managers.js";

const actor = {
  userId: "member-fixture",
  spaceId: "space-fixture",
  email: "member@example.test",
  isDeploymentOwner: false,
};
const prismaWithRole = (role: string | null) => ({
  spaceMember: { findUnique: vi.fn(async () => (role ? { role } : null)) },
});

describe("requireBotManager", () => {
  it("lets the bot's creator through without a membership lookup", async () => {
    const prisma = prismaWithRole(null);
    await expect(requireBotManager(prisma as never, actor, { userId: actor.userId })).resolves.toBe(
      undefined,
    );
    expect(prisma.spaceMember.findUnique).not.toHaveBeenCalled();
  });

  it("lets the space owner manage someone else's bot", async () => {
    await expect(
      requireBotManager(prismaWithRole("owner") as never, actor, { userId: "creator-fixture" }),
    ).resolves.toBe(undefined);
  });

  it("refuses another member", async () => {
    await expect(
      requireBotManager(prismaWithRole("member") as never, actor, { userId: "creator-fixture" }),
    ).rejects.toMatchObject({ name: "SpaceOwnerRequiredError" });
  });
});

describe("changesBotBehavior", () => {
  const existing = {
    instructions: "Answer briefly.",
    modelId: "model-fixture",
    thinkingLevel: "low",
    disabledBuiltinTools: ["tool-a", "tool-b"],
  };

  it("leaves looks and placement open to every member", () => {
    const input = { name: "x", color: "gray", pinned: true, sectionId: null };
    expect(changesBotBehavior(existing, input as never)).toBe(false);
  });

  it("ignores behavior settings resent unchanged with another edit", () => {
    const input = { thinkingLevel: "low", disabledBuiltinTools: ["tool-b", "tool-a"] };
    expect(changesBotBehavior(existing, input)).toBe(false);
  });

  it("covers instructions, model and tools, including clearing them", () => {
    expect(changesBotBehavior(existing, { instructions: "" })).toBe(true);
    expect(changesBotBehavior(existing, { modelId: null })).toBe(true);
    expect(changesBotBehavior(existing, { disabledBuiltinTools: [] })).toBe(true);
  });
});
