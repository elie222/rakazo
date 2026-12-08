import { describe, expect, it } from "vitest";
import { bindSkillManageRequest } from "./skill-bind.js";

const owner = { spaceId: "space-1", userId: "user-1" };
const row = {
  id: "skill-1",
  name: "Invoices",
  description: "",
  content: "---\nname: Invoices\n---\nBody",
  files: {},
  source: "user",
  organizationId: null,
};
const prisma = {
  agentSkill: {
    findFirst: async () => row,
    findMany: async () => [{ id: row.id, name: row.name }],
  },
};

describe("bindSkillManageRequest", () => {
  it("pins a name-only delete to the skill it names now", async () => {
    const request = { name: "skill_delete", args: { name: "Invoices" } };

    await bindSkillManageRequest(prisma as never, owner, request);

    expect(request.args).toEqual({ name: "Invoices", skillId: "skill-1" });
  });

  it("refuses a delete whose name no longer exists", async () => {
    const missing = {
      agentSkill: { findFirst: async () => null, findMany: async () => [] },
    };
    const request = { name: "skill_delete", args: { name: "Gone" } };

    await expect(bindSkillManageRequest(missing as never, owner, request)).resolves.toEqual({
      error: 'No skill named "Gone".',
    });
    expect(request.args).toEqual({ name: "Gone" });
  });

  it("pins each operation to the skill it names now", async () => {
    const request = {
      name: "skill_manage",
      args: { operations: [{ action: "patch", name: "Invoices", content: "New body" }] },
    };

    await bindSkillManageRequest(prisma as never, owner, request);

    expect(request.args.operations).toEqual([
      { action: "patch", name: "Invoices", content: "New body", skillId: "skill-1" },
    ]);
  });
});
