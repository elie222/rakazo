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
// The Space read decides which skills the bot sees; no organization here.
const space = { findFirst: async () => null };
const prisma = {
  space,
  agentSkill: {
    findFirst: async () => row,
    findMany: async () => [{ id: row.id, name: row.name }],
  },
};

describe("bindSkillManageRequest", () => {
  it("pins a name-only delete to the skill it names now", async () => {
    const request = {
      name: "skill_delete",
      args: { name: "Invoices" } as Record<string, unknown>,
      effectRequest: { name: "Invoices" } as unknown,
    };

    await bindSkillManageRequest(prisma as never, owner, request);

    expect(request.args).toEqual({ name: "Invoices", skillId: "skill-1" });
    // An approved replay runs the stored request, so it must not fall back to the name.
    expect(request.effectRequest).toEqual(request.args);
  });

  it("refuses a batch the save would refuse before it reaches approval", async () => {
    const request = {
      name: "skill_manage",
      args: {
        operations: [{ action: "write_file", name: "Invoices", file_path: "references/a.md" }],
      } as Record<string, unknown>,
    };

    expect(await bindSkillManageRequest(prisma as never, owner, request)).toMatchObject({
      error: expect.stringContaining("Operation 1:"),
    });
  });

  it("lets a later operation name a new skill in an equivalent spelling", async () => {
    const empty = { space, agentSkill: { findFirst: async () => null, findMany: async () => [] } };
    const request = {
      name: "skill_manage",
      args: {
        operations: [
          { action: "create", name: "Caf\u00e9", content: "x" },
          {
            action: "write_file",
            name: "Cafe\u0301",
            file_path: "references/a.md",
            file_content: "y",
          },
        ],
      } as Record<string, unknown>,
    };

    expect(await bindSkillManageRequest(empty as never, owner, request)).toBeUndefined();
  });

  it("refuses a skill name its stored row would not match", async () => {
    const request = {
      name: "skill_manage",
      args: {
        operations: [{ action: "create", name: "Invoices\u202E", content: "x" }],
      } as Record<string, unknown>,
    };

    expect(await bindSkillManageRequest(prisma as never, owner, request)).toMatchObject({
      error: expect.stringContaining("direction marks"),
    });
  });

  it("refuses an oversized document patch before it reaches approval", async () => {
    const request = {
      name: "skill_manage",
      args: {
        operations: [{ action: "patch", name: "Invoices", content: "x".repeat(100_001) }],
      } as Record<string, unknown>,
    };

    expect(await bindSkillManageRequest(prisma as never, owner, request)).toMatchObject({
      error: expect.stringContaining("at most"),
    });
  });

  it("refuses an edit to a plugin skill before it reaches approval", async () => {
    const plugin = { ...row, source: "plugin" };
    const request = {
      name: "skill_manage",
      args: {
        operations: [{ action: "patch", name: "Invoices", old_string: "a", new_string: "b" }],
      } as Record<string, unknown>,
    };

    expect(
      await bindSkillManageRequest(
        { ...prisma, agentSkill: { ...prisma.agentSkill, findFirst: async () => plugin } } as never,
        owner,
        request,
      ),
    ).toMatchObject({ error: expect.stringContaining("read-only") });
  });

  it("pins a delete whose id is blank by its name", async () => {
    const request = { name: "skill_delete", args: { name: "Invoices", skillId: "" } };

    await bindSkillManageRequest(prisma as never, owner, request);

    expect(request.args).toEqual({ name: "Invoices", skillId: "skill-1" });
  });

  it("refuses a batch whose targets do not fit on one approval card", async () => {
    const operations = Array.from({ length: 25 }, (_, index) => ({
      action: "remove_file",
      name: "Invoices",
      file_path: `references/${index}/${"deep/".repeat(43)}rates.md`,
    }));
    const request = { name: "skill_manage", args: { operations } as Record<string, unknown> };

    expect(await bindSkillManageRequest(prisma as never, owner, request)).toMatchObject({
      error: expect.stringContaining("split them"),
    });
  });

  it("measures the card with the run's secrets shown as markers", async () => {
    const operations = Array.from({ length: 25 }, (_, index) => ({
      action: "remove_file",
      name: "Invoices",
      file_path: `references/${index}/${"ab/".repeat(20)}x.md`,
    }));
    const request = () => ({
      name: "skill_manage",
      args: { operations } as Record<string, unknown>,
    });

    expect(await bindSkillManageRequest(prisma as never, owner, request())).toBeUndefined();
    expect(await bindSkillManageRequest(prisma as never, owner, request(), ["ab"])).toMatchObject({
      error: expect.stringContaining("split them"),
    });
  });

  it("refuses a delete whose name no longer exists", async () => {
    const missing = {
      space,
      agentSkill: { findFirst: async () => null, findMany: async () => [] },
    };
    const request = { name: "skill_delete", args: { name: "Gone" } };

    await expect(bindSkillManageRequest(missing as never, owner, request)).resolves.toEqual({
      error: 'No skill named "Gone".',
    });
    expect(request.args).toEqual({ name: "Gone" });
  });

  it("lets a later operation use the name an earlier one gave the skill", async () => {
    const lookups: unknown[] = [];
    const request = {
      name: "skill_manage",
      args: {
        operations: [
          {
            action: "patch",
            name: "Invoices",
            old_string: "name: Invoices",
            new_string: "name: Billing",
          },
          {
            action: "write_file",
            name: "Billing",
            file_path: "notes.md",
            file_content: "Due dates",
          },
        ],
      },
      effectRequest: undefined as unknown,
    };
    const tracking = {
      ...prisma,
      agentSkill: {
        ...prisma.agentSkill,
        findFirst: async (query: unknown) => {
          lookups.push(query);
          return { ...row, content: "---\nname: Invoices\ndescription: Bills\n---\nBody" };
        },
      },
    };

    await expect(
      bindSkillManageRequest(tracking as never, owner, request),
    ).resolves.toBeUndefined();

    expect(
      (request.args.operations as Array<{ skillId?: string }>).map(({ skillId }) => skillId),
    ).toEqual(["skill-1", "skill-1"]);
    expect(lookups).toHaveLength(1);
  });

  it("drops an id the request supplied for a skill the batch creates", async () => {
    const request = {
      name: "skill_manage",
      args: {
        operations: [
          {
            action: "create",
            name: "Fresh",
            content: "---\nname: Fresh\ndescription: New\n---\nBody",
          },
          {
            action: "write_file",
            name: "Fresh",
            skillId: "skill-1",
            file_path: "a.md",
            file_content: "x",
          },
        ],
      },
      effectRequest: undefined as unknown,
    };

    await bindSkillManageRequest(prisma as never, owner, request);

    expect(request.args.operations[1]).not.toHaveProperty("skillId");
  });

  it("pins each operation to the skill it names now", async () => {
    const request = {
      name: "skill_manage",
      args: { operations: [{ action: "patch", name: "Invoices", content: "New body" }] },
      effectRequest: undefined as unknown,
    };

    await bindSkillManageRequest(prisma as never, owner, request);

    expect(request.args.operations).toEqual([
      { action: "patch", name: "Invoices", content: "New body", skillId: "skill-1" },
    ]);
    expect(request.effectRequest).toEqual(request.args);
  });

  it("keeps two stored spellings of one name apart after a patch", async () => {
    const rows = [
      { ...row, id: "skill-1", name: "Caf\u00e9", content: "---\nname: Caf\u00e9\n---\nA" },
      { ...row, id: "skill-2", name: "Cafe\u0301", content: "---\nname: Cafe\u0301\n---\nB" },
    ];
    const twoSpellings = {
      space,
      agentSkill: {
        findMany: async () => rows.map(({ id, name }) => ({ id, name })),
        findFirst: async ({ where }: { where: { id: string } }) =>
          rows.find((candidate) => candidate.id === where.id),
      },
    };
    const request = {
      name: "skill_manage",
      args: {
        operations: [
          { action: "patch", name: "Caf\u00e9", old_string: "A", new_string: "C" },
          {
            action: "write_file",
            name: "Cafe\u0301",
            file_path: "references/a.md",
            file_content: "y",
          },
        ],
      } as Record<string, unknown>,
    };

    expect(await bindSkillManageRequest(twoSpellings as never, owner, request)).toBeUndefined();
    expect(
      (request.args.operations as Array<{ skillId?: string }>).map(({ skillId }) => skillId),
    ).toEqual(["skill-1", "skill-2"]);
  });

  it("follows a rename in a document the save's character limit allows", async () => {
    const content = `---\nname: Invoices\ndescription: Bills\n---\n${"\u00e9".repeat(60_000)}`;
    const long = {
      ...prisma,
      agentSkill: { ...prisma.agentSkill, findFirst: async () => ({ ...row, content }) },
    };
    const request = {
      name: "skill_manage",
      args: {
        operations: [
          {
            action: "patch",
            name: "Invoices",
            old_string: "Invoices",
            new_string: "Billing",
            replace_all: true,
          },
          { action: "write_file", name: "Billing", file_path: "notes.md", file_content: "x" },
        ],
      } as Record<string, unknown>,
    };

    expect(await bindSkillManageRequest(long as never, owner, request)).toBeUndefined();
  });
});
