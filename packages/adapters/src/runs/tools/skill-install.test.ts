import { describe, expect, it, vi } from "vitest";
import { FakeSandboxProvider } from "../../providers/computer/fake/fake-sandbox.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { installSkillOnComputer, refreshSkillCopies, skillFolder } from "./skill-install.js";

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
    const folder = await installSkillOnComputer(ctx, call, skill);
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

  it("takes a withdrawn file off the computer before the next command, and leaves the bot's own", async () => {
    const { ctx, sandbox, computer, read } = await setup("team");
    let stored = { ...skill, files: skill.files as Record<string, string>, updatedAt: new Date(1) };
    Object.assign(ctx, { run: { spaceId: "s", userId: "u" } });
    Object.assign(ctx.deps, {
      prisma: {
        agentSkill: {
          findMany: async () => [{ id: stored.id, updatedAt: stored.updatedAt }],
          findFirst: async () => ({ ...stored, install: null }),
        },
      },
    });
    const execute = vi.spyOn(sandbox, "execute");
    const folder = `bots/bot1/${skillFolder(skill)}`;
    await installSkillOnComputer(ctx, call, skill);
    const own = { path: `${folder}/scripts/own.txt`, content: new TextEncoder().encode("own") };
    await sandbox.writeFile(computer, own, context);
    await refreshSkillCopies(ctx, computer);
    expect(execute).not.toHaveBeenCalled();

    stored = { ...stored, files: { "references/a.md": "A" }, updatedAt: new Date(2) };
    await refreshSkillCopies(ctx, computer);
    expect(execute.mock.calls.map(([, request]) => request)).toEqual([
      { argv: ["rm", "-f", "--", `${folder}/scripts/pulse.py`], cwd: "." },
    ]);
    expect(await read(own.path)).toBe("own");
    expect(JSON.parse(await read(`${folder}/.rakazo-skill`)).files).toEqual([
      "references/a.md",
      "SKILL.md",
    ]);

    // A person's own Windows computer has no rm.
    execute.mockClear();
    Object.assign(sandbox, { environment: async () => ({ platform: "win32", shell: "pwsh" }) });
    stored = { ...stored, files: {}, updatedAt: new Date(3) };
    await refreshSkillCopies(ctx, { ...computer, kind: "desktop" });
    expect(execute.mock.calls[0]?.[1].argv.at(-1)).toContain("Remove-Item -Force -LiteralPath $f");
  });
});
