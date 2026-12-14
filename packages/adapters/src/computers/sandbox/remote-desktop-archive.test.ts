import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readWorkspaceArchive } from "../../storage/workspace-archive.js";
import { archiveRemoteWorkspaceCommand } from "./remote-desktop-sandbox.js";

/** The export script needs GNU find and tar, as the desktop images have; macOS ships BSD ones. */
function gnu(tool: string): boolean {
  const result = spawnSync(tool, ["--version"], { encoding: "utf8" });
  return result.status === 0 && result.stdout.includes("GNU");
}

// The script cleans up stale archives by its fixed /tmp prefix, so the test archive lives there.
const archive = `/tmp/autobots-workspace-export-${randomUUID()}`;
const home = path.join(tmpdir(), `autobots-remote-archive-${randomUUID()}`);

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  spawnSync("bash", ["-c", `rm -f -- ${archive}.*`]);
});

describe.skipIf(!(gnu("find") && gnu("tar")))("remote desktop workspace archive script", () => {
  it("archives the saved files into parts the reader joins, without caches or links", async () => {
    const put = async (name: string, content: string, mode = 0o644) => {
      const target = path.join(home, name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
      await chmod(target, mode);
    };
    await put("notes.txt", "notes");
    await put("bin/tool", "#!/bin/sh\n", 0o755);
    await put("--checkpoint-action=exec=touch PWNED", "option");
    await put(".browser-profiles/chrome/Default/Cookies", "cookies");
    await put(".browser-profiles/chrome/Default/Cache/data_0", "cache");
    await symlink("/etc/passwd", path.join(home, "escape"));

    const result = spawnSync("bash", ["-c", archiveRemoteWorkspaceCommand(archive, home)], {
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    const parts = Number(result.stdout.trim());
    expect(parts).toBe(1);
    const files: [string, string, boolean][] = [];
    const chunks = async function* () {
      yield await readFile(`${archive}.part.0000`);
    };
    for await (const file of readWorkspaceArchive(chunks())) {
      if ("body" in file) throw new Error("unexpected streamed file");
      files.push([file.path, Buffer.from(file.content).toString(), file.executable ?? false]);
    }
    expect(files.sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ["--checkpoint-action=exec=touch PWNED", "option", false],
      [".browser-profiles/chrome/Default/Cookies", "cookies", false],
      ["bin/tool", "#!/bin/sh\n", true],
      ["notes.txt", "notes", false],
    ]);
  });
});
