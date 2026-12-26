import { describe, expect, it, vi } from "vitest";
import { FakeSandboxProvider } from "../../providers/computer/fake/fake-sandbox.js";
import { FakeWuyingDesktop } from "../../providers/computer/wuying/wuying-sandbox.test-support.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { installSkillOnComputer, refreshRunSkillCopies, skillFolder } from "./skill-install.js";

const context = {
  operationId: "skill-install",
  traceId: "skill-install",
  spaceId: "s",
  userId: "u",
  signal: new AbortController().signal,
};
const skill = {
  id: "skill1",
  name: "Market Pulse",
  content: "---\nname: Market Pulse\ndescription: d\n---\nRun scripts/pulse.py.",
  files: { "scripts/pulse.py": "#!/usr/bin/env python3\nprint('ok')\n", "references/a.md": "A" },
};

async function setup(mode: "team" | "private") {
  const sandbox = new FakeSandboxProvider();
  const computer = await sandbox.provision({ botId: "bot1", homePath: "/ignored" }, context);
  const writeFile = vi.spyOn(sandbox, "writeFile");
  const ctx = {
    deps: { sandbox },
    bot: { id: "bot1" },
    context,
    computer: { mode, get: async () => computer, checkpoint: { markDirty: () => {} } },
  } as unknown as RunContext;
  const read = (file: string) =>
    sandbox.readFile(computer, file, context).then((bytes) => new TextDecoder().decode(bytes));
  return { ctx, sandbox, computer, writeFile, read };
}

const call = { name: "skill_read" } as ToolCall;

describe("installSkillOnComputer", () => {
  it("copies the skill into the bot's own folder once, and again when it changes or goes", async () => {
    const { ctx, writeFile, read } = await setup("team");
    const { folder } = await installSkillOnComputer(ctx, call, skill);
    expect(folder).toBe("./.skills/market-pulse-706ec946");
    expect(await read("bots/bot1/.skills/market-pulse-706ec946/SKILL.md")).toBe(skill.content);
    expect(await read("bots/bot1/.skills/market-pulse-706ec946/scripts/pulse.py")).toContain(
      "print",
    );
    const written = writeFile.mock.calls.length;

    await installSkillOnComputer(ctx, call, skill);
    expect(writeFile.mock.calls.length).toBe(written);

    const updated = { ...skill, files: { ...skill.files, "scripts/pulse.py": "print(2)" } };
    await installSkillOnComputer(ctx, call, updated);
    expect(await read("bots/bot1/.skills/market-pulse-706ec946/scripts/pulse.py")).toBe("print(2)");

    // A new or replaced computer, here a Private one, gets its own copy.
    const fresh = await setup("private");
    await installSkillOnComputer(fresh.ctx, call, skill);
    expect(await fresh.read(".skills/market-pulse-706ec946/scripts/pulse.py")).toContain("print");
  });

  it.each(["private", "team"] as const)(
    "copies and refreshes a skill on a %s Windows computer, however full its home",
    async (mode) => {
      const desktop = new FakeWuyingDesktop();
      const sandbox = desktop.provider();
      const computer = await sandbox.provision({ botId: "bot1", homePath: "/ignored" }, context);
      const bot = mode === "team" ? "bots/bot1/" : "";
      const content = new TextEncoder().encode("x");
      for (let file = 0; file <= 1_000; file++)
        await sandbox.writeFile(computer, { path: `${bot}${file}.txt`, content }, context);
      let stored = skill;
      const prisma = {
        agentSkill: {
          findMany: async () => [{ ...stored, updatedAt: new Date(stored.content.length) }],
          findFirst: async () => ({ ...stored, install: null }),
        },
      };
      const ctx = {
        deps: { sandbox, prisma },
        bot: { id: "bot1" },
        run: { spaceId: "s", userId: "u" },
        context,
        computer: { mode, get: async () => computer, checkpoint: { markDirty: () => {} } },
      } as unknown as RunContext;
      const read = async () =>
        new TextDecoder().decode(
          await sandbox.readFile(computer, `${bot}${skillFolder(skill)}/SKILL.md`, context),
        );
      expect(await refreshRunSkillCopies(ctx, computer)).toBeUndefined();
      await installSkillOnComputer(ctx, call, skill);
      expect(await read()).toBe(skill.content);
      stored = { ...skill, content: `${skill.content} Then stop.` };
      expect(await refreshRunSkillCopies(ctx, computer)).toBeUndefined();
      expect(await read()).toBe(stored.content);
    },
  );

  it("restores the previous version after an interrupted update", async () => {
    const { ctx, writeFile, read, sandbox } = await setup("private");
    const folder = skillFolder(skill);
    await installSkillOnComputer(ctx, call, skill);
    writeFile.mockRestore();
    const write = sandbox.writeFile.bind(sandbox);
    const fail = vi.spyOn(sandbox, "writeFile").mockImplementation(async (...args) => {
      await write(...args);
      if (args[1].path.endsWith("/SKILL.md")) throw new Error("interrupted");
    });
    await expect(
      installSkillOnComputer(ctx, call, { ...skill, content: "updated" }),
    ).rejects.toThrow("interrupted");
    fail.mockRestore();
    await installSkillOnComputer(ctx, call, skill);
    expect(await read(folder + "/SKILL.md")).toBe(skill.content);
  });

  it("names the folder safely and keeps skills with alike names apart", () => {
    expect(skillFolder({ id: "a", name: "../Evil Skill!" })).toMatch(
      /^\.skills\/evil-skill-[0-9a-f]{8}$/,
    );
    expect(skillFolder({ id: "a", name: "..." })).toMatch(/^\.skills\/skill-[0-9a-f]{8}$/);
    expect(skillFolder({ id: "a", name: "Market Pulse" })).not.toBe(
      skillFolder({ id: "b", name: "Market-Pulse" }),
    );
  });
});
