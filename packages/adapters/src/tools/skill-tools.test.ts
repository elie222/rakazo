import { buildSkillMd, formatSkillsCatalogInstruction, parseSkillMd } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { builtinAgentTools } from "./builtin.tool-definition.js";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.prompt.js";
import { skillsListFromTool } from "./skill-catalog.js";
import {
  replaceInText,
  skillFiles,
  skillFilesForWrite,
  updateSkillFiles,
} from "./skill-file-operations.js";
import {
  findOwnedSkillRow,
  listAgentSkillRecords,
  skillCreateFromTool,
  skillDeleteFromTool,
  skillManageFromTool,
  skillReadFromTool,
  skillUpdateFromTool,
} from "./skill-tools.js";

type Scope = {
  organization?: unknown;
  organizationId?: string | null;
  allSpaces?: boolean;
  availableIn?: { some: { spaceId: string } };
  spaceId?: string;
  userId?: string;
  name?: { equals: string } | string;
  NOT?: { id: string };
  OR?: Scope[];
};
/** The owner's rows here: added in this space or available in all of the owner's spaces. */
function inScope(row: Record<string, unknown>, where: Scope): boolean {
  if (where.organization) return Boolean(row.organizationId);
  if (where.organizationId === null && row.organizationId) return false;
  if (where.organizationId && row.organizationId !== where.organizationId) return false;
  if (where.availableIn && !Array.isArray(row.availableIn)) return false;
  if (where.allSpaces && !row.allSpaces) return false;
  if (where.userId && row.userId !== where.userId) return false;
  if (where.spaceId && row.spaceId !== where.spaceId) return false;
  if (
    typeof where.name === "object" &&
    String(row.name).toLowerCase() !== where.name.equals.toLowerCase()
  )
    return false;
  if (where.NOT && row.id === where.NOT.id) return false;
  if (where.OR && !where.OR.some((branch) => inScope(row, branch))) return false;
  return true;
}

function makePrisma(
  rows: Array<Record<string, unknown>> = [],
  routines: Array<{ id: string; userId: string; spaceId: string; prompt: string }> = [],
) {
  const store = [...rows];
  const client = {
    space: {
      findFirst: vi.fn(async () => ({
        organizationId: "org-1",
        organization: { allowPersonalPlugins: true, members: [{ id: "member" }] },
      })),
    },
    agentSkill: {
      // Personal rows first, as VISIBLE_SKILL_ORDER sorts them.
      findMany: vi.fn(async ({ where }: { where?: Scope } = {}) =>
        store
          .filter((row) => !where || inScope(row, where))
          .sort(
            (a, b) =>
              Number(Boolean(a.organizationId)) - Number(Boolean(b.organizationId)) ||
              String(a.name).localeCompare(String(b.name)) ||
              String(a.id).localeCompare(String(b.id)),
          )
          .map((row) => ({ ...row })),
      ),
      findFirst: vi.fn(async ({ where }: { where: Scope & { id?: string } }) => {
        const row = store
          .filter(
            (item) =>
              (where.id === undefined || item.id === where.id) &&
              (where.name === undefined ||
                (typeof where.name === "object"
                  ? String(item.name).toLowerCase() === where.name.equals.toLowerCase()
                  : item.name === where.name)) &&
              inScope(item, where),
          )
          .sort(
            (a, b) =>
              Number(Boolean(a.organizationId)) - Number(Boolean(b.organizationId)) ||
              String(a.id).localeCompare(String(b.id)),
          )[0];
        return row
          ? {
              ...row,
              files: row.files ?? null,
              spaceId: row.spaceId,
              allSpaces: row.allSpaces === true,
              availableIn: [],
            }
          : null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `skill-${store.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          source: "user",
          ...data,
        };
        store.push(row);
        return row;
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const index = store.findIndex((row) => row.id === where.id);
          if (index < 0) throw new Error("missing");
          store[index] = { ...store[index], ...data, updatedAt: new Date() };
          return store[index];
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Scope & Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const index = store.findIndex(
            (row) =>
              row.id === where.id &&
              inScope(row, where) &&
              (where.source === undefined || row.source === where.source) &&
              (where.name === undefined || row.name === where.name),
          );
          if (index < 0) return { count: 0 };
          store[index] = { ...store[index], ...data, updatedAt: new Date() };
          return { count: 1 };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const index = store.findIndex((row) => row.id === where.id);
        if (index < 0) throw new Error("missing");
        const [removed] = store.splice(index, 1);
        return removed;
      }),
      deleteMany: vi.fn(async ({ where }: { where: Scope & Record<string, unknown> }) => {
        const index = store.findIndex(
          (row) => row.id === where.id && inScope(row, where) && row.source === where.source,
        );
        if (index < 0) return { count: 0 };
        store.splice(index, 1);
        return { count: 1 };
      }),
    },
    routine: {
      findMany: vi.fn(
        async ({ where }: { where: { userId: string; spaceId?: { in: string[] } } }) =>
          routines.filter(
            (row) =>
              row.userId === where.userId &&
              (!where.spaceId || where.spaceId.in.includes(row.spaceId)) &&
              row.prompt.includes("@"),
          ),
      ),
      updateMany: vi.fn(
        async ({ where, data }: { where: { id: string; prompt: string }; data: object }) => {
          const row = routines.find((r) => r.id === where.id && r.prompt === where.prompt);
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      ),
    },
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => [{ bypass: null, key: null, login: "test" }]),
    _store: store,
    _routines: routines,
  };
  return Object.assign(client, {
    $transaction: vi.fn(async (run: (tx: typeof client) => unknown) => {
      const snapshot = store.map((row) => ({ ...row }));
      const tx = { ...client } as typeof client & { $transaction?: unknown };
      delete tx.$transaction;
      try {
        return await run(tx as typeof client);
      } catch (error) {
        store.length = 0;
        store.push(...snapshot);
        throw error;
      }
    }),
  });
}

const owner = { spaceId: "ws-1", userId: "user-1" };

describe("skill tools", () => {
  it.each(["recipe-한글", "recipe-café"])(
    "reads and deletes %s when the name uses a different Unicode normalization form",
    async (name) => {
      const prisma = makePrisma();
      const storedName = name.normalize("NFD");
      const skill = await skillCreateFromTool(prisma as never, owner, {
        name: storedName,
        description: "A sample recipe",
      });
      expect(skill).toMatchObject({ ok: true, name: storedName });
      expect(await listAgentSkillRecords(prisma as never, owner)).toContainEqual(
        expect.objectContaining({ name: storedName }),
      );
      expect(await skillReadFromTool(prisma as never, owner, { name: storedName })).toMatchObject({
        name: storedName,
      });

      const read = await skillReadFromTool(prisma as never, owner, { name });
      const deleted = await skillDeleteFromTool(prisma as never, owner, { name });
      expect({ read, deleted }).toMatchObject({
        read: { name: storedName },
        deleted: { ok: true, name: storedName },
      });
    },
  );

  it("keeps exact lookups distinct and refuses a Unicode fallback that matches two skills", async () => {
    const name = "recipe-가é";
    const otherName = name.normalize("NFD");
    const prisma = makePrisma();
    for (const storedName of [name, otherName]) {
      expect(
        await skillCreateFromTool(prisma as never, owner, {
          name: storedName,
          description: "A sample recipe",
        }),
      ).toMatchObject({ ok: true, name: storedName });
    }

    const mixedName = "recipe-가e\u0301";
    expect(await skillDeleteFromTool(prisma as never, owner, { name: mixedName })).toEqual({
      error: "Skill not found.",
    });
    for (const storedName of [name, otherName]) {
      expect(await skillReadFromTool(prisma as never, owner, { name: storedName })).toMatchObject({
        name: storedName,
      });
    }
  });

  it("describes the skill tools without naming a vendor, runtime or how skills are stored", () => {
    const skillTools = builtinAgentTools.filter((tool) => tool.name.startsWith("skill"));
    expect(skillTools.map((tool) => tool.name).sort()).toEqual([
      "skill_delete",
      "skill_manage",
      "skill_read",
      "skills_list",
    ]);
    for (const tool of skillTools) {
      expect(tool.description).not.toMatch(/claude|anthropic|\bpi\b|runtime|persist|inject/i);
    }
  });

  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    prisma = makePrisma();
  });

  it("creates a personal skill with the same name as an organization skill", async () => {
    const prisma = makePrisma([{ id: "shared", name: "Daily standup", organizationId: "org-1" }]);
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare notes",
    });
    expect(created).toMatchObject({ ok: true, name: "Daily standup" });
  });

  it("creates, reads, updates, and deletes user skills", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "1. Summarize yesterday.\n2. List blockers.",
    });
    expect(created).toMatchObject({ ok: true, name: "Daily standup" });
    expect(String(created.hint)).toContain("/Daily standup");

    const read = await skillReadFromTool(prisma as never, owner, { name: "Daily standup" });
    expect(read).toMatchObject({
      name: "Daily standup",
      description: "Prepare standup notes",
      readOnly: false,
    });
    expect(String(read.content)).toContain("Summarize yesterday");

    const updated = await skillUpdateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Updated when-to-use",
    });
    expect(updated).toMatchObject({ ok: true, description: "Updated when-to-use" });

    const deleted = await skillDeleteFromTool(prisma as never, owner, { name: "Daily standup" });
    expect(deleted).toEqual({ ok: true, name: "Daily standup" });
    expect(await skillReadFromTool(prisma as never, owner, { name: "Daily standup" })).toEqual({
      error: "Skill not found.",
    });
  });

  it("creates a categorized skill and lists it by category", async () => {
    const created = await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content:
          "---\nname: Invoices\ndescription: Handle invoices\ncategory: finance\n---\n\n1. Collect.",
      },
    ]);
    expect(created).toMatchObject({ ok: true, results: [{ category: "finance" }] });

    const listed = await skillsListFromTool(prisma as never, owner, "FINANCE");
    expect(listed.skills).toEqual([
      {
        name: "Invoices",
        description: "Handle invoices",
        category: "finance",
        source: "user",
        readOnly: false,
      },
    ]);
    expect((await skillsListFromTool(prisma as never, owner, "legal")).skills).toEqual([]);
  });

  it("filters a category the way the saved label is normalized", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Spaced",
        content: '---\nname: Spaced\ndescription: Reports\ncategory: "finance  ops"\n---\n\nBody.',
      },
    ]);
    const listed = await skillsListFromTool(prisma as never, owner, "finance ops");
    expect(listed.skills.map((skill) => skill.name)).toContain("Spaced");
  });

  it("bounds a SKILL.md patch by characters, not file bytes", () => {
    const text = "é".repeat(60_000);
    // 120k UTF-8 bytes but 60k characters: a document patch must still fit.
    expect(replaceInText(text, "é", "é", true)).toHaveLength(100_001);
    expect(replaceInText(text, "é", "é", true, { unit: "chars", value: 100_000 })).toBe(text);
  });

  it("writes, patches, reads and removes a reference file", async () => {
    const setup = await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: Handle invoices\n---\n\n1. Collect.",
      },
      {
        action: "write_file",
        name: "Invoices",
        file_path: "references/rates.md",
        file_content: "old rate",
      },
    ]);
    expect(setup).toMatchObject({ ok: true });

    expect(
      await skillReadFromTool(prisma as never, owner, {
        name: "Invoices",
        file: "references/rates.md",
      }),
    ).toMatchObject({ content: "old rate" });

    await skillManageFromTool(prisma as never, owner, [
      {
        action: "patch",
        name: "Invoices",
        file_path: "references/rates.md",
        old_string: "old rate",
        new_string: "new rate",
      },
    ]);
    expect(
      await skillReadFromTool(prisma as never, owner, {
        name: "Invoices",
        file: "references/rates.md",
      }),
    ).toMatchObject({ content: "new rate" });

    await skillManageFromTool(prisma as never, owner, [
      { action: "remove_file", name: "Invoices", file_path: "references/rates.md" },
    ]);
    expect(
      await skillReadFromTool(prisma as never, owner, {
        name: "Invoices",
        file: "references/rates.md",
      }),
    ).toMatchObject({ error: expect.stringContaining("No file") });
  });

  it("requires a skill's content name to match the requested create name", async () => {
    const created = await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "asked",
        content: "---\nname: other\ndescription: d\n---\n\nbody",
      },
    ]);
    expect(created).toMatchObject({ error: expect.stringContaining("does not match") });
  });

  it("does not treat inherited property names as skill files", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    expect(
      await skillManageFromTool(prisma as never, owner, [
        {
          action: "patch",
          name: "Invoices",
          file_path: "toString",
          old_string: "x",
          new_string: "y",
        },
      ]),
    ).toMatchObject({ error: expect.stringContaining("No file") });
  });

  it("signals renamed routines after a document patch", async () => {
    prisma = makePrisma(
      [],
      [{ id: "r1", userId: "user-1", spaceId: "ws-1", prompt: "Run @Original." }],
    );
    const publishSpaceChange = vi.fn(async () => undefined);
    await skillManageFromTool(
      prisma as never,
      owner,
      [
        {
          action: "create",
          name: "Original",
          content: "---\nname: Original\ndescription: d\n---\n\nbody",
        },
      ],
      { publishSpaceChange },
    );
    await skillManageFromTool(
      prisma as never,
      owner,
      [
        {
          action: "patch",
          name: "Original",
          content: "---\nname: Renamed\ndescription: d\n---\n\nbody",
        },
      ],
      { publishSpaceChange },
    );
    expect(prisma._routines.map((row) => row.prompt)).toEqual(["Run @Renamed."]);
    expect(publishSpaceChange.mock.calls).toEqual([["ws-1", "routines"]]);
  });

  it("edits the personal copy when an organization skill shares its name", async () => {
    const content = (name: string) => `---\nname: ${name}\ndescription: d\n---\n\nold`;
    prisma = makePrisma([
      {
        id: "org",
        spaceId: owner.spaceId,
        userId: owner.userId,
        organizationId: "org-1",
        name: "Shared",
        description: "d",
        content: content("Shared"),
        source: "user",
      },
      {
        id: "personal",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name: "Shared",
        description: "d",
        content: content("Shared"),
        source: "user",
      },
    ]);
    const patched = await skillManageFromTool(prisma as never, owner, [
      { action: "patch", name: "Shared", old_string: "old", new_string: "new" },
    ]);
    expect(patched).toMatchObject({ ok: true });
    expect(prisma._store.find((row) => row.id === "personal")?.content).toContain("new");
    expect(prisma._store.find((row) => row.id === "org")?.content).toContain("old");
  });

  it("refuses full content for a supporting-file path", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    expect(
      await skillManageFromTool(prisma as never, owner, [
        {
          action: "patch",
          name: "Invoices",
          file_path: "references/rates.md",
          content: "---\nname: Invoices\ndescription: d\n---\n\nother",
        },
      ]),
    ).toMatchObject({ error: expect.stringContaining("rewrites SKILL.md") });
  });

  it("refuses an ambiguous patch instead of editing the first match", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nstep\nstep",
      },
    ]);
    expect(
      await skillManageFromTool(prisma as never, owner, [
        { action: "patch", name: "Invoices", old_string: "step", new_string: "changed" },
      ]),
    ).toMatchObject({ error: expect.stringContaining("more than once") });
  });

  it("refuses to rewrite malformed file data", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    prisma._store[0]!.files = { broken: 1 };
    expect(
      await skillManageFromTool(prisma as never, owner, [
        {
          action: "write_file",
          name: "Invoices",
          file_path: "references/rates.md",
          file_content: "rate",
        },
      ]),
    ).toMatchObject({ error: expect.stringContaining("malformed") });
  });

  it("refuses a file write when the skill stopped being personal", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    // A concurrent change moved the skill into an organization after it was read.
    prisma._store[0]!.organizationId = "org-1";
    expect(
      await updateSkillFiles(
        prisma as never,
        owner,
        { id: "skill-1", files: { "references/rates.md": "rate" } },
        { "references/rates.md": "new rate" },
      ),
    ).toMatchObject({ error: expect.stringContaining("changed") });
  });

  it("surfaces an unexpected failure instead of reporting a rejected save", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    vi.mocked(prisma.agentSkill.updateMany).mockRejectedValueOnce(new Error("database is down"));
    await expect(
      skillManageFromTool(prisma as never, owner, [
        { action: "patch", name: "Invoices", old_string: "body", new_string: "changed" },
      ]),
    ).rejects.toThrow("database is down");
  });

  it("treats null optional fields as absent", async () => {
    const created = await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
        category: null,
      },
    ]);
    expect(created).toMatchObject({ ok: true });
    expect(prisma._store[0]?.content).not.toContain("category: null");
  });

  it("rejects blank patch content", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    expect(
      await skillManageFromTool(prisma as never, owner, [
        { action: "patch", name: "Invoices", content: "   " },
      ]),
    ).toMatchObject({ error: expect.stringContaining("blank") });
  });

  it("rejects write_file without file content", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    expect(
      await skillManageFromTool(prisma as never, owner, [
        { action: "write_file", name: "Invoices", file_path: "references/rates.md" },
      ]),
    ).toMatchObject({ error: expect.stringContaining("file_content") });
  });

  it("rejects a file path that is not text, which the approval card would not show", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    for (const op of [
      {
        action: "write_file",
        name: "Invoices",
        file_path: ["references/rates.md"],
        file_content: "x",
      },
      { action: "remove_file", name: "Invoices", file_path: ["references/rates.md"] },
    ])
      expect(await skillManageFromTool(prisma as never, owner, [op])).toMatchObject({
        error: expect.stringContaining("needs file_path"),
      });
  });

  it("rejects a long category from SKILL.md frontmatter", async () => {
    const category = "c".repeat(81);
    expect(
      await skillManageFromTool(prisma as never, owner, [
        {
          action: "create",
          name: "Invoices",
          content: `---\nname: Invoices\ndescription: d\ncategory: ${category}\n---\n\nbody`,
        },
      ]),
    ).toMatchObject({ error: expect.stringContaining("Category") });
  });

  it("patches the body of a skill with an unchanged legacy category", async () => {
    await skillCreateFromTool(prisma as never, owner, {
      name: "Invoices",
      description: "Track invoices",
      body: "Collect receipts.",
    });
    const row = prisma._store[0]!;
    row.content = String(row.content).replace(
      "description: Track invoices",
      "description: Track invoices\ncategory: [finance]",
    );
    const result = await skillManageFromTool(prisma as never, owner, [
      {
        action: "patch",
        name: "Invoices",
        old_string: "Collect receipts.",
        new_string: "File receipts.",
      },
    ]);

    expect(result).toMatchObject({ ok: true });
    expect(parseSkillMd(String(prisma._store[0]?.content))).toMatchObject({
      body: "File receipts.",
      frontmatter: { category: ["finance"] },
    });
  });

  it("rejects a new file outside the skill's supporting folders", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: Handle invoices\n---\n\n1. Collect.",
      },
    ]);
    expect(
      await skillManageFromTool(prisma as never, owner, [
        {
          action: "write_file",
          name: "Invoices",
          file_path: "docs/rates.md",
          file_content: "rate",
        },
      ]),
    ).toMatchObject({ error: expect.stringContaining("references/") });
  });

  it("rolls back a batch when a later operation fails", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: Handle invoices\n---\n\n1. Collect.",
      },
    ]);

    const failed = await skillManageFromTool(prisma as never, owner, [
      { action: "patch", name: "Invoices", old_string: "1. Collect.", new_string: "2. Collect." },
      { action: "patch", name: "Missing", old_string: "x", new_string: "y" },
    ]);

    expect(failed).toMatchObject({ error: expect.stringContaining("Operation 2") });
    const read = await skillReadFromTool(prisma as never, owner, { name: "Invoices" });
    expect(String(read.content)).toContain("1. Collect.");
  });

  it("lists a skill's reference files and reads one by exact path only", async () => {
    const prisma = makePrisma([
      {
        id: "plugin-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name: "billing",
        description: "Billing guidance",
        content: buildSkillMd({
          name: "billing",
          description: "Billing guidance",
          body: "See references/rates.md.",
        }),
        source: "plugin",
        files: { "references/rates.md": "Rates table", "notes.txt": "Notes" },
      },
    ]);
    expect(await skillReadFromTool(prisma as never, owner, { name: "billing" })).toMatchObject({
      name: "billing",
      files: ["notes.txt", "references/rates.md"],
    });
    expect(prisma.agentSkill.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: { id: true, name: true } }),
    );
    expect(prisma.agentSkill.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.agentSkill.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "plugin-1",
          name: "billing",
          OR: [
            expect.objectContaining({ userId: owner.userId }),
            expect.objectContaining({ organization: expect.any(Object) }),
          ],
        },
      }),
    );
    expect(
      await skillReadFromTool(prisma as never, owner, {
        name: "billing",
        file: "./references/rates.md",
      }),
    ).toEqual({
      name: "billing",
      source: "plugin",
      file: "references/rates.md",
      content: "Rates table",
    });
    expect(
      await skillReadFromTool(prisma as never, owner, { name: "billing", file: "../secrets.md" }),
    ).toMatchObject({ error: expect.stringContaining("No file") });

    // Visibility can change between matching a name and fetching the document.
    prisma.agentSkill.findFirst.mockResolvedValueOnce(null);
    expect(await skillReadFromTool(prisma as never, owner, { name: "billing" })).toEqual({
      error: "Skill not found.",
    });
  });

  it("treats inherited properties as missing skill reference files", async () => {
    const prisma = makePrisma([
      {
        id: "skill-proto",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name: "billing",
        description: "Invoice checklist",
        content: "# Billing",
        source: "user",
        files: { "references/rates.md": "Rates table" },
      },
    ]);
    const file = "toString";
    expect(await skillReadFromTool(prisma as never, owner, { name: "billing", file })).toEqual({
      error: `No file "${file}" in this skill.`,
      files: ["references/rates.md"],
    });
  });

  it("preserves extra frontmatter keys on update", async () => {
    const content = buildSkillMd({
      name: "Review PR",
      description: "Review a pull request",
      body: "1. Read the diff.",
      frontmatter: { compatibility: "cursor", "allowed-tools": ["shell"] },
    });
    await skillCreateFromTool(prisma as never, owner, { content });
    await skillUpdateFromTool(prisma as never, owner, {
      name: "Review PR",
      body: "1. Read the diff.\n2. Leave comments.",
    });
    const read = await skillReadFromTool(prisma as never, owner, { name: "Review PR" });
    expect(String(read.content)).toContain("compatibility: cursor");
    expect(String(read.content)).toContain("Leave comments");
  });

  it("renames only via newName, not the name lookup key", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Original",
      description: "Keep name unless newName",
      body: "body",
    });
    const skillId = String(created.id);
    const mistyped = await skillUpdateFromTool(prisma as never, owner, {
      skillId,
      name: "Should not apply",
      description: "still original name",
    });
    expect(mistyped).toMatchObject({ ok: true, name: "Original" });

    const renamed = await skillUpdateFromTool(prisma as never, owner, {
      skillId,
      newName: "Renamed",
    });
    expect(renamed).toMatchObject({ ok: true, name: "Renamed" });
  });

  it("points routines that mention a renamed skill at its new name", async () => {
    const routine = (id: string, userId: string, spaceId: string, prompt: string) => ({
      id,
      userId,
      spaceId,
      prompt,
    });
    prisma = makePrisma(
      [],
      [
        routine("r1", "user-1", "ws-1", "Run @Original, then @Original tools."),
        routine("r2", "user-1", "ws-2", "Run @Original here."),
        routine("r3", "user-2", "ws-1", "Run @Original here."),
      ],
    );
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Original",
      description: "d",
      body: "body",
    });
    await skillCreateFromTool(prisma as never, owner, {
      name: "Original tools",
      description: "d",
      body: "body",
    });
    const publishSpaceChange = vi.fn(async () => undefined);
    await skillUpdateFromTool(
      prisma as never,
      owner,
      { skillId: String(created.id), newName: "Renamed" },
      { publishSpaceChange },
    );
    expect(publishSpaceChange.mock.calls).toEqual([["ws-1", "routines"]]);
    expect(prisma._routines.map((row) => row.prompt)).toEqual([
      "Run @Renamed, then @Original tools.",
      "Run @Original here.",
      "Run @Original here.",
    ]);
  });

  it("edits and deletes the owner's skills that other spaces also use", async () => {
    prisma = makePrisma(
      [
        {
          id: "shared",
          spaceId: "ws-2",
          userId: "user-1",
          allSpaces: true,
          name: "Shared",
          description: "d",
          content: buildSkillMd({ name: "Shared", description: "d", body: "old" }),
          source: "user",
        },
      ],
      [
        { id: "r1", userId: "user-1", spaceId: "ws-1", prompt: "Run @Shared." },
        { id: "r2", userId: "user-1", spaceId: "ws-3", prompt: "Run @Shared." },
      ],
    );
    const publishSpaceChange = vi.fn(async () => undefined);
    const updated = await skillUpdateFromTool(
      prisma as never,
      owner,
      { name: "Shared", newName: "Better", body: "new" },
      { publishSpaceChange },
    );
    expect(updated).toMatchObject({ ok: true, name: "Better" });
    expect(prisma._store[0]?.content).toContain("new");
    expect(prisma._routines.map((row) => row.prompt)).toEqual(["Run @Better.", "Run @Better."]);
    expect(publishSpaceChange.mock.calls).toEqual([
      ["ws-1", "routines"],
      ["ws-3", "routines"],
    ]);

    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Better" })).toMatchObject({
      ok: true,
    });
    expect(prisma._store).toHaveLength(0);
  });

  it("refuses a rename that would clash with a skill in another space it reaches", async () => {
    const skill = (id: string, spaceId: string, name: string, allSpaces: boolean) => ({
      id,
      spaceId,
      userId: "user-1",
      allSpaces,
      name,
      description: "d",
      content: buildSkillMd({ name, description: "d", body: "b" }),
      source: "user",
    });
    prisma = makePrisma([
      skill("shared", "ws-1", "Shared", true),
      skill("local", "ws-2", "Taken", false),
    ]);
    const result = await skillUpdateFromTool(prisma as never, owner, {
      name: "Shared",
      newName: "Taken",
    });
    expect(result).toEqual({
      error: "A skill with that name already exists in one of these spaces.",
    });
    expect(prisma._store[0]?.name).toBe("Shared");
  });

  it("keeps a routine prompt edited during the skill rename", async () => {
    const routine = { id: "r1", userId: "user-1", spaceId: "ws-1", prompt: "@Old" };
    prisma = makePrisma([], [routine]);
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Old",
      description: "d",
      body: "body",
    });
    const update = prisma.routine.updateMany.getMockImplementation()!;
    prisma.routine.updateMany.mockImplementationOnce((args) => {
      routine.prompt = "Use the instructions in the attachment.";
      return update(args);
    });
    const publishSpaceChange = vi.fn();
    expect(
      await skillUpdateFromTool(
        prisma as never,
        owner,
        { skillId: String(created.id), newName: "New" },
        { publishSpaceChange },
      ),
    ).toMatchObject({ ok: true });
    expect(routine.prompt).toBe("Use the instructions in the attachment.");
    expect(publishSpaceChange).not.toHaveBeenCalled();
  });

  it("leaves routines alone when another rename got there first", async () => {
    prisma = makePrisma([], [{ id: "r1", userId: "user-1", spaceId: "ws-1", prompt: "@Old" }]);
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Old",
      description: "d",
      body: "body",
    });
    const publishSpaceChange = vi.fn(async () => undefined);
    // The skill was renamed between this tool's read and its write.
    const [stored] = (await prisma.agentSkill.findMany()) as Array<{ id: string }>;
    await prisma.agentSkill.update({ where: { id: String(stored?.id) }, data: { name: "Other" } });
    prisma.agentSkill.findFirst.mockResolvedValueOnce({ ...stored, name: "Old" } as never);
    const result = await skillUpdateFromTool(
      prisma as never,
      owner,
      { skillId: String(created.id), newName: "New" },
      { publishSpaceChange },
    );
    expect(result).toHaveProperty("error");
    expect(prisma._routines[0]?.prompt).toBe("@Old");
    expect(publishSpaceChange).not.toHaveBeenCalled();
  });

  it("leaves routines alone when the skill keeps its name", async () => {
    prisma = makePrisma([], [{ id: "r1", userId: "user-1", spaceId: "ws-1", prompt: "@Keep" }]);
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Keep",
      description: "d",
      body: "body",
    });
    await skillUpdateFromTool(prisma as never, owner, {
      skillId: String(created.id),
      description: "new",
    });
    expect(prisma.routine.updateMany).not.toHaveBeenCalled();
  });

  it("scopes list to the owner workspace and injects catalog lines", async () => {
    prisma = makePrisma([
      {
        id: "other-1",
        spaceId: "ws-2",
        userId: "user-2",
        name: "Other workspace skill",
        description: "not visible",
        content: buildSkillMd({
          name: "Other workspace skill",
          description: "not visible",
          body: "x",
        }),
        source: "user",
      },
    ]);
    await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "steps",
    });
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.map((row) => row.name)).toContain("Daily standup");
    expect(records.map((row) => row.name)).not.toContain("Other workspace skill");
    const catalog = formatSkillsCatalogInstruction(records);
    expect(catalog).toContain("- Daily standup: Prepare standup notes");
    expect(catalog).toContain("skill_read");
  });

  it("bounds a long skill list and says how to narrow it", async () => {
    prisma = makePrisma(
      Array.from({ length: 51 }, (_, index) => {
        const name = `Skill ${String(index + 1).padStart(2, "0")}`;
        return {
          id: `listed-${index + 1}`,
          spaceId: owner.spaceId,
          userId: owner.userId,
          name,
          description: "listed",
          content: buildSkillMd({
            name,
            description: "listed",
            body: "x",
            frontmatter: { category: "Ops" },
          }),
          source: "user",
        };
      }),
    );

    const listed = await skillsListFromTool(prisma as never, owner);
    expect(listed.skills).toHaveLength(50);
    expect(listed.hint).toContain("offset 50");
    expect(listed.hint).not.toContain("category");
    expect((await skillsListFromTool(prisma as never, owner, " Ops ")).hint).toContain(
      'offset 50 and category "Ops"',
    );

    const rest = await skillsListFromTool(prisma as never, owner, undefined, 50);
    expect(rest.skills.length).toBeGreaterThan(0);
    expect(rest.skills.map(({ name }) => name)).toContain("Skill 51");
    expect(rest.hint).toBeUndefined();
  });

  it("refuses a draft over the size limit even if its rebuild would fit", async () => {
    const padding = `# ${"x".repeat(100_000)}\n`;
    const result = await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Padded",
        content: `---\n${padding}name: Padded\ndescription: d\n---\n\nbody`,
      },
    ]);
    expect(result).toMatchObject({ error: expect.stringContaining("at most") });
  });

  it("refuses a skill name that would read as another line", async () => {
    const created = await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Bad\nName",
        content: "---\nname: |-\n  Bad\n  Name\ndescription: d\n---\n\nbody",
      },
    ]);
    expect(created).toMatchObject({ error: expect.stringContaining("one line") });
    const separated = await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Bad\u2028Name",
        content: '---\nname: "Bad\\u2028Name"\ndescription: d\n---\n\nbody',
      },
    ]);
    expect(separated).toMatchObject({ error: expect.stringContaining("one line") });
  });

  it("refuses a category on an operation that cannot apply it", async () => {
    await skillManageFromTool(prisma as never, owner, [
      {
        action: "create",
        name: "Invoices",
        content: "---\nname: Invoices\ndescription: d\n---\n\nbody",
      },
    ]);
    expect(
      await skillManageFromTool(prisma as never, owner, [
        {
          action: "patch",
          name: "Invoices",
          category: "Finance",
          old_string: "body",
          new_string: "new body",
        },
      ]),
    ).toMatchObject({ error: expect.stringContaining("category applies to create") });
  });

  it("advertises the personal recipe when a shared name overlaps", async () => {
    prisma = makePrisma([
      { ...owner, id: "personal", name: "Daily review", source: "user" },
      { organizationId: "org-1", id: "shared", name: "daily review", source: "user" },
    ]);

    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.filter(({ name }) => name.toLowerCase() === "daily review")).toEqual([
      expect.objectContaining({ id: "personal" }),
    ]);
    expect(await skillReadFromTool(prisma as never, owner, { name: "daily review" })).toMatchObject(
      {
        name: "Daily review",
      },
    );
    expect(await skillReadFromTool(prisma as never, owner, { skillId: "shared" })).toMatchObject({
      name: "daily review",
      readOnly: true,
    });
  });

  it("rejects update/delete for plugin and builtin skills", async () => {
    prisma = makePrisma([
      {
        id: "plugin-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name: "Plugin recipe",
        description: "From a plugin",
        content: buildSkillMd({
          name: "Plugin recipe",
          description: "From a plugin",
          body: "do not edit",
        }),
        source: "plugin",
      },
    ]);
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Plugin recipe",
        description: "hijack",
      }),
    ).toEqual({ error: "Builtin and plugin skills are read-only." });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Plugin recipe" })).toEqual({
      error: "Builtin and plugin skills are read-only.",
    });
  });

  it("ships builtin skills as valid, readable, read-only SKILL.md records", async () => {
    expect(BUILTIN_AGENT_SKILLS.map((skill) => skill.name)).toContain("Grill Me");
    for (const skill of BUILTIN_AGENT_SKILLS) {
      const parsed = parseSkillMd(skill.content);
      expect(parsed).toMatchObject({ name: skill.name, description: skill.description });
      // / picker truncates at 72; keep descriptions short so they stay readable.
      expect(skill.description.length).toBeLessThanOrEqual(72);
    }

    const records = await listAgentSkillRecords(prisma as never, owner);
    const grillMe = records.find((row) => row.name === "Grill Me");
    expect(grillMe).toMatchObject({
      id: "builtin:Grill Me",
      source: "builtin",
      readOnly: true,
    });
    expect(formatSkillsCatalogInstruction(records)).toContain("- Grill Me:");
    expect(formatSkillsCatalogInstruction(records)).toContain("Interview me relentlessly");

    const read = await skillReadFromTool(prisma as never, owner, { name: "grill me" });
    expect(read).toMatchObject({ name: "Grill Me", source: "builtin", readOnly: true });
    expect(String(read.content)).toContain("Ask one question at a time");

    expect(
      await skillCreateFromTool(prisma as never, owner, {
        name: "grill me",
        description: "shadow the builtin",
        body: "steps",
      }),
    ).toEqual({ error: 'A skill named "Grill Me" already exists.' });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Grill Me",
        description: "hijack",
      }),
    ).toEqual({ error: "Builtin and plugin skills are read-only." });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Grill Me" })).toEqual({
      error: "Builtin and plugin skills are read-only.",
    });
  });

  it.each(["grill me", " Grill Me "])("preserves a saved skill named %j", async (name) => {
    prisma = makePrisma([
      {
        id: "legacy-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name,
        description: "my interview recipe",
        content: buildSkillMd({
          name,
          description: "my interview recipe",
          body: "my steps",
        }),
        source: "user",
      },
    ]);

    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.filter((skill) => skill.name.trim().toLowerCase() === "grill me")).toEqual([
      expect.objectContaining({ id: "legacy-1", source: "user", readOnly: false }),
    ]);
    expect(await skillReadFromTool(prisma as never, owner, { name: "Grill Me" })).toMatchObject({
      name,
      source: "user",
      readOnly: false,
    });
    expect(await skillReadFromTool(prisma as never, owner, { skillId: "legacy-1" })).toMatchObject({
      name,
      source: "user",
    });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Grill Me",
        description: "still mine",
      }),
    ).toMatchObject({ ok: true });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Grill Me" })).toEqual({
      ok: true,
      name: name.trim(),
    });
  });

  it("rejects oversized skill content", async () => {
    const body = "x".repeat(100_001);
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Huge",
      description: "too big",
      body,
    });
    expect(created).toMatchObject({ error: expect.stringContaining("at most") });
  });

  it("rejects overlong skill names on structured create and rename", async () => {
    const longName = "N".repeat(81);
    expect(
      await skillCreateFromTool(prisma as never, owner, {
        name: longName,
        description: "ok description",
        body: "steps",
      }),
    ).toEqual({ error: "Skill name must be at most 80 characters." });

    await skillCreateFromTool(prisma as never, owner, {
      name: "Short",
      description: "ok description",
      body: "steps",
    });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Short",
        newName: longName,
      }),
    ).toEqual({ error: "Skill name must be at most 80 characters." });
  });
});

describe("skillFilesForWrite", () => {
  it("refuses stored files with an own __proto__ key instead of dropping it", () => {
    const files = JSON.parse('{"__proto__":"kept","references/a.md":"a"}');
    expect(skillFilesForWrite(files, "skill-1")).toMatchObject({ error: expect.any(String) });
  });
});

describe("skillFiles", () => {
  it("still shows the text files beside one malformed entry", () => {
    expect(skillFiles({ "references/a.md": "a", "references/b.md": 3 }, "skill-1")).toEqual({
      "references/a.md": "a",
    });
  });
});

describe("findOwnedSkillRow", () => {
  it("does not take a name with a wildcard for the skill it names", async () => {
    const right = {
      id: "right",
      name: "100%",
      description: "",
      content: "---\nname: 100%\n---\nBody",
      files: {},
      source: "user",
      organizationId: null,
    };
    const wrong = { ...right, id: "wrong", name: "100% archived" };
    const prisma = {
      space: { findFirst: async () => null },
      agentSkill: {
        findFirst: async ({ where }: { where: { id?: string } }) =>
          where.id === right.id ? right : wrong,
        findMany: async () => [
          { id: right.id, name: right.name },
          { id: wrong.id, name: wrong.name },
        ],
      },
    } as never;

    await expect(
      findOwnedSkillRow(prisma, { spaceId: "space-1", userId: "user-1" }, { name: "100%" }),
    ).resolves.toMatchObject({ id: "right", name: "100%" });
  });

  it("finds nothing when the skill is renamed between its two reads", async () => {
    const renamed = {
      id: "skill-1",
      name: "Billing",
      description: "",
      content: "---\nname: Billing\n---\nBody",
      files: {},
      source: "user",
      organizationId: null,
    };
    const prisma = {
      space: { findFirst: async () => null },
      agentSkill: {
        findFirst: async () => renamed,
        findMany: async () => [{ id: "skill-1", name: "Invoices" }],
      },
    } as never;

    await expect(
      findOwnedSkillRow(prisma, { spaceId: "space-1", userId: "user-1" }, { name: "Invoices" }),
    ).resolves.toBeUndefined();
  });

  it("picks the skill a read of that name returns", async () => {
    const row = (id: string, name: string, organizationId: string | null) => ({
      id,
      name,
      description: "",
      content: `---\nname: ${name.trim()}\n---\nBody`,
      files: {},
      source: "user",
      organizationId,
    });
    // In visible order: the personal legacy row with stray spaces before the organization's.
    const legacy = row("legacy", " Notes ", null);
    const shared = row("shared", "Notes", "org-1");
    const prisma = {
      space: { findFirst: async () => null },
      agentSkill: {
        findFirst: async ({ where }: { where: { id?: string } }) =>
          where.id === legacy.id ? legacy : shared,
        findMany: async () => [legacy, shared].map(({ id, name }) => ({ id, name })),
      },
    } as never;

    await expect(
      findOwnedSkillRow(prisma, { spaceId: "space-1", userId: "user-1" }, { name: "Notes" }),
    ).resolves.toMatchObject({ id: "legacy" });
  });
});
