import { execFileSync, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import type { WorkspaceExportLimits } from "@rakazo/adapter-kit";
import { SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it } from "vitest";
import { packHome } from "../../../storage/home-archive.js";
import { readWorkspaceArchive } from "../../../storage/workspace-archive.js";
import { inventoryCommand, restoreCommand, uploadRestore } from "./boat-restore.js";
import { archiveBoatWorkspaceCommand } from "./boat-sandbox.js";

/** The export script needs GNU find and tar, as the Boat image has; macOS ships BSD ones. */
function gnu(tool: string): boolean {
  const result = spawnSync(tool, ["--version"], { encoding: "utf8" });
  return result.status === 0 && result.stdout.includes("GNU");
}
const gnuTools = gnu("find") && gnu("tar");
const root = process.getuid?.() === 0;

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function workspace() {
  const dir = await mkdtemp(path.join(tmpdir(), "rakazo-boat-archive-"));
  temporary.push(dir);
  const home = path.join(dir, "rakazo-home");
  await mkdir(home);
  const put = async (name: string, content: string, mode = 0o644) => {
    const target = path.join(home, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    await chmod(target, mode);
  };
  return { dir, home, put, archive: path.join(dir, "workspace.tar.gz") };
}

/** Runs the export's archive script against `home`, with `tar` optionally wrapped. */
function archiveScript(
  home: string,
  archive: string,
  options: { tarWrapper?: string; limits?: WorkspaceExportLimits } = {},
) {
  const env = { ...process.env };
  if (options.tarWrapper) env.PATH = `${options.tarWrapper}:${env.PATH}`;
  const script = archiveBoatWorkspaceCommand(archive, { workspace: home, limits: options.limits });
  return spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env,
  });
}

async function read(archive: string): Promise<[string, string, boolean][]> {
  const files: [string, string, boolean][] = [];
  for await (const file of readWorkspaceArchive(createReadStream(archive))) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of "body" in file ? file.body : [file.content]) chunks.push(chunk);
    files.push([file.path, Buffer.concat(chunks).toString(), file.executable ?? false]);
  }
  return files.sort(([a], [b]) => a.localeCompare(b));
}

describe.skipIf(!gnuTools)("Boat workspace archive script", () => {
  it("archives regular files, hard links as copies, and no caches or links", async () => {
    const { dir, home, put, archive } = await workspace();
    await put("notes.txt", "notes");
    await put("bin/tool", "#!/bin/sh\n", 0o755);
    await put("with space/new\nline.md", "odd");
    await put("unicode/café 🙂.txt", "unicode");
    await put("-rf", "dash");
    await put("--checkpoint-action=exec=touch PWNED", "option");
    await put(".browser-profiles/chrome/Default/Cache/data_0", "cache");
    await put(".browser-profiles/chrome/Default/Code Cache/js", "cache");
    await put(".browser-profiles/chrome/Default/Cookies", "cookies");
    // Transient browser files are skipped before tar, even ones it could not read.
    await put(".browser-profiles/chrome/DevToolsActivePort", "port", 0o000);
    await put(".browser-profiles/chrome/BrowserMetrics-spare.pma", "metrics");
    await mkdir(path.join(home, "empty-dir"));
    await link(path.join(home, "notes.txt"), path.join(home, "hard-link.txt"));
    await symlink("/etc/passwd", path.join(home, "escape"));

    const result = archiveScript(home, archive);

    expect(result.status).toBe(0);
    expect(await read(archive)).toEqual([
      ["--checkpoint-action=exec=touch PWNED", "option", false],
      ["-rf", "dash", false],
      [".browser-profiles/chrome/Default/Cookies", "cookies", false],
      ["bin/tool", "#!/bin/sh\n", true],
      ["hard-link.txt", "notes", false],
      ["notes.txt", "notes", false],
      ["unicode/café 🙂.txt", "unicode", false],
      ["with space/new\nline.md", "odd", false],
    ]);
    // The script leaves only the archive, which the adapter removes after downloading it.
    expect(execFileSync("ls", ["-A", dir], { encoding: "utf8" }).split("\n").sort()).toEqual(
      ["", "rakazo-home", "workspace.tar.gz"].sort(),
    );
  });

  it("archives an empty workspace", async () => {
    const { home, archive } = await workspace();
    expect(archiveScript(home, archive).status).toBe(0);
    expect(await read(archive)).toEqual([]);
  });

  it("keeps the rest of the workspace when a file vanishes before tar reads it", async () => {
    const { dir, home, put, archive } = await workspace();
    await put("kept.txt", "kept");
    await put("vanishing.txt", "gone");
    const wrapper = path.join(dir, "bin");
    await mkdir(wrapper);
    const realTar = execFileSync("bash", ["-c", "command -v tar"], { encoding: "utf8" }).trim();
    await writeFile(
      path.join(wrapper, "tar"),
      `#!/bin/sh\nrm -f -- ${JSON.stringify(path.join(home, "vanishing.txt"))}\nexec ${JSON.stringify(realTar)} "$@"\n`,
      { mode: 0o755 },
    );

    const result = archiveScript(home, archive, { tarWrapper: wrapper });

    expect(result.status).toBe(0);
    expect(await read(archive)).toEqual([["kept.txt", "kept", false]]);
  });

  it("refuses a workspace over the export limits before archiving it", async () => {
    const { dir, put, home, archive } = await workspace();
    await put("a.txt", "0123456789");
    await put("b.txt", "0123456789");
    await put(".browser-profiles/chrome/Default/Cache/data_0", "not counted");
    await put(".browser-profiles/chrome/SingletonLock", "not counted either");

    const within = { maxFiles: 2, maxBytes: 20 };
    expect(archiveScript(home, archive, { limits: within }).status).toBe(0);
    await rm(archive);
    expect(archiveScript(home, archive, { limits: { ...within, maxFiles: 1 } }).status).toBe(4);
    expect(archiveScript(home, archive, { limits: { ...within, maxBytes: 19 } }).status).toBe(5);
    expect(execFileSync("ls", ["-A", dir], { encoding: "utf8" }).trim()).toBe("rakazo-home");
  });

  it.skipIf(root)("fails on a file it cannot read instead of leaving it out", async () => {
    const { home, put, archive } = await workspace();
    await put("kept.txt", "kept");
    await put("secret.txt", "secret", 0o000);

    expect(archiveScript(home, archive).status).toBe(3);
  });
});

describe.skipIf(process.platform === "win32")("Boat restore", () => {
  it("sends compressible frames together within the upload budget", async () => {
    const input = Buffer.alloc(4096, 1);
    const parts: Buffer[] = [];
    async function* archive() {
      yield input;
    }
    const result = await uploadRestore(
      archive(),
      async (_, bytes) => {
        parts.push(Buffer.from(bytes));
      },
      new AbortController().signal,
      256,
    );
    expect(result.count).toBeLessThan(5);
    expect(parts.every((part) => part.length <= 256)).toBe(true);
    expect(Buffer.concat(parts.map((part) => gunzipSync(part)))).toEqual(input);
  });

  it("restores an empty home without exchange support and preserves a populated one", async () => {
    const { dir, home, put } = await workspace();
    await put("saved", "restored");
    const target = path.join(dir, "target");
    await mkdir(target);
    const { count, digest } = await uploadRestore(
      packHome(home),
      (index, bytes) => writeFile(path.join(dir, String(index)), bytes),
      new AbortController().signal,
    );
    // An unsupported exchange flag returns EINVAL on both guest platforms.
    const command = restoreCommand(target, dir, count, digest).replaceAll(
      "bytes(home),2)",
      "bytes(home),1073741824)",
    );
    const apply = () => spawnSync("bash", ["-c", command], { encoding: "utf8" });
    expect(apply().status).toBe(0);
    expect(await readFile(path.join(target, "saved"), "utf8")).toBe("restored");
    await writeFile(path.join(target, "saved"), "unsaved");
    expect(apply().stderr.trim()).toBe("RKZH exchange 22 0");
    expect(await readFile(path.join(target, "saved"), "utf8")).toBe("unsaved");
  });

  it("retries only an interrupted chunk and verifies the staged home before replacing the disk", async () => {
    const { dir, home, put } = await workspace();
    await put("bin/run me", "hello", 0o700);
    await put("empty", "");
    await put("unchanged", "cached");
    await put("changed", "latest");
    const target = path.join(dir, "target");
    await mkdir(target);
    await writeFile(path.join(target, "stale"), "old");
    const parts = path.join(dir, "parts");
    await mkdir(parts);
    await writeFile(path.join(target, "unchanged"), "cached");
    await writeFile(path.join(target, "changed"), "older");
    const index = path.join(dir, "index");
    execFileSync("bash", ["-c", inventoryCommand(target, index)]);
    const hashes = new Set((await readFile(index, "utf8")).trim().split("\n"));
    const sent: number[] = [];
    const { digest, count } = await uploadRestore(
      packHome(home, undefined, undefined, undefined, hashes),
      async (index, bytes) => {
        sent.push(index);
        if (sent.length === 2) throw new SandboxUnresponsiveError("upload interrupted");
        await writeFile(path.join(parts, String(index)), bytes);
      },
      new AbortController().signal,
      32,
    );
    expect(sent.slice(0, 3)).toEqual([0, 1, 1]);
    const apply = (sha: string) =>
      execFileSync("bash", ["-c", restoreCommand(target, parts, count, sha)], { stdio: "pipe" });
    const failure = (sha: string) => {
      const result = spawnSync("bash", ["-c", restoreCommand(target, parts, count, sha)], {
        encoding: "utf8",
      });
      expect(result.status).toBe(1);
      return result.stderr.trim();
    };
    const first = path.join(parts, "0");
    const saved = await readFile(first);
    await rm(first);
    expect(failure(digest)).toBe("RKZH transfer 2 0");
    await writeFile(first, "broken");
    expect(failure(digest)).toBe("RKZH transfer 0 0");
    await writeFile(first, saved);
    await writeFile(path.join(target, "unchanged"), "broken");
    expect(failure(digest)).toMatch(/^RKZH reuse 0 \d+$/);
    await writeFile(path.join(target, "unchanged"), "cached");
    expect(failure("0".repeat(64))).toMatch(/^RKZH verify 0 \d+$/);
    expect(await readFile(path.join(target, "stale"), "utf8")).toBe("old");
    apply(digest);
    expect((await readdir(target)).sort()).toEqual(["bin", "changed", "empty", "unchanged"]);
    expect(await readFile(path.join(target, "changed"), "utf8")).toBe("latest");
    expect(await readFile(path.join(target, "unchanged"), "utf8")).toBe("cached");
    expect(await readFile(path.join(target, "bin/run me"), "utf8")).toBe("hello");
    expect((await stat(path.join(target, "bin/run me"))).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(target, "empty"))).size).toBe(0);
  });
});
