import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSkillMd } from "@rakazo/core";
import { expect, it } from "vitest";
import { readLocalPlugin } from "./local-plugin.js";
import { previewPluginInstall } from "./plugin-connectors.js";

it("loads a single skill from a private checkout without importing hidden files or allowing URL access", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "single-skill-"));
  try {
    await writeFile(
      path.join(dir, "SKILL.md"),
      buildSkillMd({ name: "local-recipe", description: "Local", body: "Read guide.md." }),
    );
    await writeFile(path.join(dir, "guide.md"), "Notes");
    await mkdir(path.join(dir, ".git"));
    await writeFile(path.join(dir, ".git", "config"), "unrelated");
    await writeFile(path.join(dir, ".env"), "unrelated");
    const plugin = await readLocalPlugin(dir);
    expect(plugin.skills.map((s) => s.files)).toEqual([{ "guide.md": "Notes" }]);
    await expect(previewPluginInstall({ source: `file://${dir}` })).rejects.toThrow(/HTTPS/);
    await expect(previewPluginInstall({ source: "rakazo://local/local-recipe" })).rejects.toThrow(
      /HTTPS/,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it.each(["file", "directory", "hardlink"])(
  "refuses a %s link outside a selected plugin",
  async (kind) => {
    const root = await mkdtemp(path.join(tmpdir(), "plugin-link-"));
    try {
      const dir = path.join(root, "selected");
      const outside = path.join(root, "outside");
      await mkdir(dir);
      await mkdir(outside);
      const file = path.join(outside, "SKILL.md");
      await writeFile(
        file,
        buildSkillMd({ name: "outside", description: "Outside", body: "Never import this." }),
      );
      if (kind === "directory") await symlink(outside, path.join(dir, "other"), "dir");
      else if (kind === "hardlink") await link(file, path.join(dir, "SKILL.md"));
      else await symlink(file, path.join(dir, "SKILL.md"));
      await expect(readLocalPlugin(dir)).rejects.toThrow(/link/i);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
);
