import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import type { WorkspaceExportLimits } from "@rakazo/adapter-kit";
import { SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkpointComputerWorkspace,
  RestoreFiles,
} from "../../../computers/computer-workspace.js";
import { ExportCacheMiss, WorkspaceExport } from "../../../computers/workspace-export.js";
import { LocalAgentHomeStore } from "../../../storage/home.js";
import {
  DEFAULT_HOME_ARCHIVE_LIMITS,
  packHome,
  packWorkspace,
  StoredPart,
  unpackHome,
} from "../../../storage/home-archive.js";
import type { PackedFiles } from "../../../storage/packed-files.js";
import { readWorkspaceArchive } from "../../../storage/workspace-archive.js";
import { directFileCommand, directMetadata, verifiedFile } from "./boat-direct-export.js";
import { filterExport } from "./boat-export.js";
import {
  archivePartCommand,
  archiveSpace,
  memoryArchive,
  PACKED,
  PARTS_READY,
  parseParts,
  parseSelection,
  planArchiveParts,
  prepareParts,
  reportLimit,
  USE_MEMORY,
} from "./boat-export-parts.js";

import {
  bundleCommand,
  knownPartsPath,
  largeListPath,
  parseLargeList,
  readLargeFiles,
  separateLargeFiles,
} from "./boat-large-files.js";
import { removeLeftoversCommand } from "./boat-leftovers.js";
import { inventoryCommand, restoreCommand, uploadRestore } from "./boat-restore.js";
import { archiveBoatWorkspaceCommand } from "./boat-sandbox.js";
import { FakeBoatApi, fakeBoatProvider } from "./boat-sandbox.test-support.js";
import { packCommand, readSmallFiles } from "./boat-small-files.js";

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

it("rejects a truncated second transfer even after the first one succeeded", async () => {
  let first = true;
  const run = async () => {
    const chunk = first ? Buffer.alloc(640 * 1024) : Buffer.alloc(0);
    first = false;
    return {
      exitCode: 0,
      stdout: `${640 * 1024 + 1}\n${chunk.toString("base64")}`,
      stderr: "",
      timedOut: false,
    };
  };
  const response = await memoryArchive("/dev/shm/test", run);
  await expect(response.arrayBuffer()).rejects.toThrow("Could not transfer");
});

it("stays on disk while a batch fits, and uses memory only when disk is nearly full", async () => {
  const { archive } = await workspace();
  const probe = (tmpFree: number, shmFree: number) =>
    spawnSync("bash", [
      "-c",
      [
        `df() { if [ "$3" = /tmp ]; then echo ${tmpFree}; else echo ${shmFree}; fi; }`,
        ...archiveSpace(false).map((line) => line.replace("[ -w /dev/shm ]", "[ -w /tmp ]")),
        "exit 1",
      ].join("\n"),
    ]);
  expect(probe(600_000_000, 536_870_912).status).toBe(1);
  expect(probe(16 * 1024 ** 2, 536_870_912).status).toBe(1);
  expect(probe(10 * 1024 ** 2, 536_870_912).status).toBe(USE_MEMORY);
  expect(probe(10 * 1024 ** 2, 4 * 1024 ** 2).status).toBe(1);
  const df = 'df() { if [ "$3" = /tmp ]; then echo 10485760; else echo 536870912; fi; }';
  const size = 1024 ** 2;
  const entries = Array.from({ length: 5000 }, (_, index) => `./file-${index}\0`);
  await writeFile(archive + ".list", entries.join(""));
  await writeFile(archive + ".sizes", `${size}\n`.repeat(entries.length));
  const split = spawnSync("bash", ["-c", [df, ...archiveSpace(true), prepareParts].join("\n")], {
    env: { ...process.env, archive },
    encoding: "utf8",
  });
  expect(split.status).toBe(PARTS_READY);
  const result = parseParts(split.stdout, {
    maxFiles: entries.length,
    maxBytes: size * entries.length,
  });
  expect(result.bytes).toBe(size * entries.length);
  expect(result.parts.length).toBeLessThan(entries.length);
});

it("reserves space for the inventory and rejects part lists that crowd out the archive", async () => {
  const { archive } = await workspace();
  await writeFile(`${archive}.list`, "./large\0./empty\0");
  await writeFile(`${archive}.sizes`, "24117248\n0\n");
  const run = (remaining: number) => {
    const df = `df() { if [ -f "$archive.part.0" ]; then echo ${remaining}; else echo 20971520; fi; }`;
    return spawnSync("bash", ["-c", [df, ...planArchiveParts(true, ":")].join("\n")], {
      env: { ...process.env, archive, files: "2", bytes: "24117248" },
      encoding: "utf8",
    });
  };
  const result = run(20971520);
  expect(result.status).toBe(PARTS_READY);
  expect(result.stdout).toContain("RKZPARTS 20971520 ");
  await rm(`${archive}.part.0`);
  await rm(`${archive}.part.1`);
  expect(run(10485760).status).toBe(1);
});

it("refuses disk fallback when the inventory needs more than 4096 parts", async () => {
  const { archive } = await workspace();
  const entries = Array.from({ length: 4097 }, (_, index) => `./file-${index}\0`);
  await writeFile(archive + ".list", entries.join(""));
  await writeFile(archive + ".sizes", "1048576\n".repeat(entries.length));
  const split = spawnSync("bash", ["-c", prepareParts], {
    env: { ...process.env, available: "1048576", archive },
    encoding: "utf8",
  });
  expect(split.status).toBe(1);
  expect(split.stderr).toBe("");
});

it("streams a single file larger than available space and rejects changed bytes or links", async () => {
  const { home, archive, put } = await workspace();
  const name = "nested/file\\with spaces";
  await put(name, "payload", 0o755);
  await writeFile(archive + ".list", "./" + name + "\0");
  await writeFile(archive + ".sizes", "7\n");
  const split = spawnSync("bash", ["-c", prepareParts], {
    env: { ...process.env, available: "5", archive },
    encoding: "utf8",
  });
  expect(split.status).toBe(PARTS_READY);
  const [part] = parseParts(split.stdout, { maxFiles: 1, maxBytes: 7 }).parts;
  const command = directFileCommand(archive, 0, home, 7);
  const output = execFileSync("bash", ["-c", command], { encoding: "utf8" });
  const meta = directMetadata(output, part!.digest);
  expect(meta).toMatchObject({
    guestPath: name,
    path: "nested/file/with spaces",
    executable: true,
  });
  expect(() => directMetadata(output, "0".repeat(64))).toThrow();
  const file = path.join(home, meta.guestPath);
  const read = async () => {
    const chunks = [];
    for await (const chunk of verifiedFile(createReadStream(file), 7, meta.digest))
      chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  };
  expect(await read()).toBe("payload");
  await put(name, "changed");
  await expect(read()).rejects.toThrow();
  await rm(file);
  await symlink(archive + ".list", file);
  expect(spawnSync("bash", ["-c", command]).status).not.toBe(0);
});

it("rejects truncated or over-budget multi-part inventories before downloading", () => {
  const part = `1:3:${"a".repeat(64)}`;
  const limits = { maxFiles: 2, maxBytes: 6 };
  for (const report of [
    `${part} ${part} END`,
    `RKZPARTS 5 ${part} ${part}`,
    `RKZPARTS 5 ${part} ${part} ${part} END`,
  ])
    expect(() => parseParts(report, limits)).toThrow();
});

it("groups oversized exports without returning filenames or trusting mismatched totals", async () => {
  const { archive } = await workspace();
  await writeFile(
    archive + ".list",
    "./private\nname.tar\0./src/.git/pack.zip\0./.browser-profiles/a/x\0./readme\0",
  );
  await writeFile(archive + ".sizes", "10\n20\n5\n1\n");
  const result = spawnSync("bash", ["-c", reportLimit], {
    encoding: "utf8",
    env: { ...process.env, archive, counts: "4 36" },
  });
  expect(result.status).toBe(0);
  expect(result.stdout).not.toContain("private");
  expect(parseSelection(result.stdout)).toEqual({
    files: 4,
    bytes: 36,
    groups: [
      { kind: "archives", files: 1, bytes: 10 },
      { kind: "git", files: 1, bytes: 20 },
      { kind: "browser", files: 1, bytes: 5 },
      { kind: "other", files: 1, bytes: 1 },
    ],
  });
  expect(parseSelection(result.stdout.replace("4 36", "4 37"))).toEqual({ files: 4, bytes: 37 });
});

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

  it("keeps long paths without paying an extra timestamp header for every small file", async () => {
    const { home, put, archive } = await workspace();
    const long = "x".repeat(150);
    await put(long, "long");
    for (let i = 0; i < 32; i++) await put(String(i), "x");
    expect(archiveScript(home, archive).status).toBe(0);
    const files = await read(archive);
    expect(files).toHaveLength(33);
    expect(files).toContainEqual([long, "long", false]);
    // One 512-byte header and one payload block each, one extended path,
    // two end blocks and at most one tar record of padding.
    expect(gunzipSync(await readFile(archive)).length).toBeLessThanOrEqual(
      33 * 1024 + 2048 + 10240,
    );
  });

  it.each([5, 7])("splits 6 bytes with %i free and rejects a changed list", async (free) => {
    const { dir, put, home, archive } = await workspace();
    await writeFile(path.join(dir, "df"), `#!/bin/sh\necho ${free}\n`, { mode: 0o755 });
    await put("a\nfile", "one");
    await put("b", "two");
    const limits = { maxFiles: 2, maxBytes: 6 };
    const result = archiveScript(home, archive, { limits, tarWrapper: dir });
    expect(result.status).toBe(PARTS_READY);
    const { parts } = parseParts(result.stdout, limits);
    expect(parts).toHaveLength(2);
    const run = (i: number) =>
      spawnSync("bash", ["-c", archivePartCommand(archive, i, parts[i]!.digest, home)]);
    expect(run(0).status).toBe(0);
    const first = await read(archive);
    expect(first).toHaveLength(1);
    await writeFile(`${archive}.part.1`, "./replacement\0");
    expect(run(1).status).not.toBe(0);
  });

  it("archives an empty workspace", async () => {
    const { home, archive } = await workspace();
    expect(archiveScript(home, archive).status).toBe(0);
    expect(await read(archive)).toEqual([]);
  });

  it("rejects a fatal tar exit when the disk could not record diagnostics", async () => {
    const { dir, home, put, archive } = await workspace();
    await put("notes", "abc");
    await writeFile(path.join(dir, "tar"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    const result = archiveScript(home, archive, {
      tarWrapper: dir,
      limits: { maxFiles: 1, maxBytes: 3 },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/^RKZSPACE \d+ 3$/m);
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

  it("uploads restore parts concurrently within the limit and aborts siblings on failure", async () => {
    const input = randomBytes(4096);
    const received = new Map<number, Buffer>();
    let active = 0;
    let peak = 0;
    const { count, uploadedBytes } = await uploadRestore(
      (async function* () {
        yield input;
      })(),
      async (index, bytes) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        received.set(index, Buffer.from(bytes));
        active--;
      },
      new AbortController().signal,
      256,
      3,
    );
    expect(count).toBeGreaterThan(4);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    const ordered = Array.from({ length: count }, (_, index) => received.get(index)!);
    expect(uploadedBytes).toBe(ordered.reduce((sum, part) => sum + part.length, 0));
    expect(Buffer.concat(ordered.map((part) => gunzipSync(part)))).toEqual(input);

    const siblingSignals: AbortSignal[] = [];
    let archiveSignal: AbortSignal | undefined;
    const failure = new Error("put failed");
    await expect(
      uploadRestore(
        (signal) =>
          (async function* () {
            archiveSignal = signal;
            yield input.subarray(0, 1024);
            await new Promise<void>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          })(),
        async (index, _bytes, signal) => {
          siblingSignals.push(signal);
          if (index === 1) throw failure;
          await new Promise<void>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
        new AbortController().signal,
        256,
        3,
      ),
    ).rejects.toBe(failure);
    expect(siblingSignals.length).toBeGreaterThan(1);
    expect(siblingSignals.every((signal) => signal.aborted)).toBe(true);
    expect(archiveSignal?.aborted).toBe(true);
  });

  it("restores without exchange support and rolls back a failed install", async () => {
    const { dir, home, put } = await workspace();
    await put("saved", "restored");
    const target = path.join(dir, "target");
    await mkdir(target);
    const api = new FakeBoatApi();
    const provider = fakeBoatProvider(api);
    const context = {
      operationId: "test",
      traceId: "trace",
      spaceId: "space",
      userId: "user",
      botId: "bot",
      signal: new AbortController().signal,
    };
    const computer = await provider.provision({ botId: "bot", homePath: "/unused" }, context);
    const upload = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      api.completeUpload(String(url), new Uint8Array(init?.body as Buffer));
      return new Response(null, { status: 204 });
    });
    let failInstall = false;
    api.installRestore = async (parts, digest) => {
      for (const [index, part] of parts.entries())
        await writeFile(path.join(dir, String(index)), part);
      // An unsupported exchange flag returns EINVAL on both guest platforms.
      let command = restoreCommand(target, dir, parts.length, digest).replaceAll(
        "bytes(home),2)",
        "bytes(home),1073741824)",
      );
      if (failInstall)
        command = command.replace(
          "home.replace(old)",
          'home.replace(old); stage.rename(stage.parent / "missing")',
        );
      const result = spawnSync("bash", ["-c", command], { encoding: "utf8" });
      return { exitCode: result.status ?? 1, stderr: result.stderr };
    };
    async function* roots() {
      yield home;
    }
    async function* files() {}
    const apply = () =>
      provider.importWorkspace(
        computer,
        new RestoreFiles(files(), roots(), context.signal),
        context,
      );
    try {
      await apply();
      const saved = path.join(target, "saved");
      expect(await readFile(saved, "utf8")).toBe("restored");
      await writeFile(saved, "unsaved");
      failInstall = true;
      await expect(apply()).rejects.toThrow("Boat restore failed during exchange");
      expect(await readFile(saved, "utf8")).toBe("unsaved");
      failInstall = false;
      await apply();
      expect(await readFile(saved, "utf8")).toBe("restored");
      expect((await readdir(dir)).filter((name) => name.startsWith(".rakazo-"))).toEqual([]);
    } finally {
      upload.mockRestore();
    }
  });

  it("skips guest inventory on stored-archive restores and runs long restore commands detached", async () => {
    const { home, put } = await workspace();
    await put("saved", "restored");
    const api = new FakeBoatApi();
    const command = vi.spyOn(api, "command");
    const provider = fakeBoatProvider(api);
    const context = {
      operationId: "test",
      traceId: "trace",
      spaceId: "space",
      userId: "user",
      botId: "bot",
      signal: new AbortController().signal,
    };
    const computer = {
      ...(await provider.provision({ botId: "bot", homePath: "/unused" }, context)),
      fresh: false,
    };
    const upload = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      api.completeUpload(String(url), new Uint8Array(init?.body as Buffer));
      return new Response(null, { status: 204 });
    });
    api.installRestore = async () => ({ exitCode: 0, stderr: "" });
    async function* roots() {
      yield home;
    }
    async function* files() {}
    try {
      await provider.importWorkspace(
        computer,
        new RestoreFiles(files(), roots(), context.signal, async () => packHome(home)),
        context,
      );
      const requests = command.mock.calls.map(([request]) => request.commandRequest);
      expect(requests.some((request) => request.command.includes("os.fwalk(home)"))).toBe(false);
      const apply = requests.find((request) => request.command.includes("RKZH"));
      expect(apply).toMatchObject({ detached: true });
      expect(apply).not.toHaveProperty("timeoutSeconds");
      expect(apply?.command).toContain("'1500s'");
    } finally {
      upload.mockRestore();
    }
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
    let failedOnce = false;
    const { digest, count } = await uploadRestore(
      packHome(home, undefined, undefined, undefined, hashes),
      async (index, bytes) => {
        sent.push(index);
        if (index === 1 && !failedOnce) {
          failedOnce = true;
          throw new SandboxUnresponsiveError("upload interrupted");
        }
        await writeFile(path.join(parts, String(index)), bytes);
      },
      new AbortController().signal,
      32,
    );
    expect(sent.filter((index) => index === 1)).toHaveLength(2);
    expect(sent).toHaveLength(count + 1);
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

it("resumes large file reuse after a deleted bot's files are gone", async () => {
  const { dir } = await workspace();
  const store = new LocalAgentHomeStore(dir);
  const provider = fakeBoatProvider(new FakeBoatApi());
  const context = {
    operationId: "test",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    signal: new AbortController().signal,
  };
  const computer = { id: "team", botId: "team", kind: "boat", providerRef: "guest" } as const;
  const candidates: number[] = [];
  const bytes = Buffer.alloc(16 * 1024 ** 2);
  provider.exportWorkspace = async function* (_, ctx, limits) {
    const plan = WorkspaceExport.plans.get(limits!)!;
    await plan.prepare(ctx.signal);
    candidates.push(plan.candidates.size);
    if (candidates.length === 1) yield { path: "bots/gone/private", content: Buffer.from("old") };
    const file = {
      path: "shared/large",
      body: (async function* () {
        yield bytes;
      })(),
    };
    yield { path: file.path, body: plan.track(file) };
  };
  for (let i = 0; i < 3; i++) {
    await checkpointComputerWorkspace(store, provider, "team", computer, context, {
      prisma: {
        botDeletion: { findMany: async () => [{ id: "gone" }] },
        computer: { findFirst: async () => ({ state: "running", screenGeneration: 1 }) },
      } as never,
      computer: { id: "team", spaceId: "space", scope: "team" },
    });
  }
  expect(candidates).toEqual([0, 0, 1]);
});

it.skipIf(process.platform === "win32")(
  "only reuses unchanged regular files from the current inventory",
  async () => {
    const { dir, home, archive } = await workspace();
    const store = new LocalAgentHomeStore(dir);
    const name = "payload 'with\nnewline";
    const bytes = Buffer.alloc(16 * 1024 ** 2, 42);
    const file = path.join(home, name);
    const cached = path.join(store.pathFor("backup"), name);
    await mkdir(path.dirname(cached), { recursive: true });
    await writeFile(cached, bytes);
    await writeFile(file, bytes, { mode: 0o600 });
    const plan = () =>
      new WorkspaceExport({ maxBytes: bytes.length, maxFiles: 1 }, store, "backup", "guest");
    const signal = new AbortController().signal;
    const first = plan();
    await first.prepare(signal);
    const drain = async (body: AsyncIterable<Uint8Array>) => {
      for await (const _chunk of body) {
        /* consume streamed file */
      }
    };
    await drain(first.track({ path: name, body: createReadStream(file) }));
    first.remember();
    const second = plan();
    await second.prepare(signal);
    const filter = async (entry: string, sizes = entry ? bytes.length + "\n" : "") => {
      await writeFile(archive + ".sizes", sizes);
      await writeFile(`${archive}.list`, entry);
      const report = execFileSync(
        "bash",
        ["-c", `archive="$1"; ${filterExport(second)}`, "bash", archive],
        { cwd: home, encoding: "utf8" },
      );
      return { report, list: await readFile(`${archive}.list`, "utf8") };
    };
    const entry = `./${name}\0`;
    const hit = await filter(entry);
    expect(hit.list).toBe("");
    expect((await filter("")).report.trim()).toBe("RKZ2 END");
    const mixed = await filter(`./one\0${entry}./two\0`, `3\n${bytes.length}\n5\n`);
    expect(mixed.report).toBe(hit.report);
    const split = spawnSync("bash", ["-c", prepareParts], {
      env: { ...process.env, available: "6", archive },
      encoding: "utf8",
    });
    expect(split.status).toBe(PARTS_READY);
    const { parts } = parseParts(split.stdout, { maxFiles: 2, maxBytes: 8 });
    expect(parts.map((part) => part.maxBytes)).toEqual([3, 5]);
    await chmod(file, 0o700);
    const changed = await filter(entry);
    expect(changed.list).toBe("");
    const modePlan = plan();
    await modePlan.prepare(signal);
    for await (const f of modePlan.recover(changed.report, signal)) {
      expect(f.executable).toBe(true);
      await drain(f.body);
    }
    expect(modePlan.reusedBytes).toBe(bytes.length);
    const counts = { bytes: bytes.length, files: 1 };
    expect(modePlan.summary(counts)).not.toEqual(first.summary(counts));
    await chmod(file, 0o600);
    bytes[0] = 43;
    await writeFile(file, bytes);
    expect((await filter(entry)).list).toBe(entry);
    await writeFile(cached, bytes);
    const recover = async (report: string) => {
      for await (const f of second.recover(report, signal)) await drain(f.body);
    };
    await expect(recover("RKZ1")).rejects.toThrow(ExportCacheMiss);
    await expect(recover(hit.report)).rejects.toThrow(ExportCacheMiss);
  },
);

describe.skipIf(process.platform === "win32")("large files sent part by part", () => {
  const mib = 1024 ** 2;
  const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes);

  async function guest(files: Record<string, Buffer>) {
    const { home, archive } = await workspace();
    for (const [name, content] of Object.entries(files))
      await writeFile(path.join(home, name), content, { mode: name === "film" ? 0o700 : 0o600 });
    const names = Object.keys(files);
    await writeFile(`${archive}.list`, names.map((name) => `./${name}\0`).join(""));
    await writeFile(`${archive}.sizes`, names.map((name) => `${files[name]!.length}\n`).join(""));
    const script = ['archive="$1"; bytes=7', ...separateLargeFiles(archive, "exit 9")].join("\n");
    const separate = () =>
      spawnSync("bash", ["-c", script, "-", archive], { cwd: home, encoding: "utf8" });
    const known = new Map<string, Buffer>();
    const sent: number[] = [];
    /** Reads the listed files the way an export does, with small bundles. */
    const read = async (between?: () => Promise<void>) => {
      const maxBytes = 9 * mib;
      const paths = parseLargeList(await readFile(largeListPath(archive)));
      const proofs = [...known.keys()].map((hash) => sha(hash).digest());
      await writeFile(knownPartsPath(archive), Buffer.concat(proofs));
      const stored = {
        part: (hash: string, length: number) => {
          expect(known.get(hash)?.length).toBe(length);
          return new StoredPart(hash, length);
        },
        read: async (part: StoredPart) => [known.get(part.hash)!],
      };
      const open = async (position: Parameters<typeof bundleCommand>[2]) => {
        if (position.part) await between?.();
        const command = bundleCommand(archive, home, position, {
          memory: false,
          sentParts: true,
          maxBytes,
        });
        execFileSync("bash", ["-c", command]);
        sent.push((await stat(`${archive}.bundle`)).size);
        return createReadStream(`${archive}.bundle`);
      };
      const found = new Map<string, { content: Buffer; executable?: boolean }>();
      for await (const file of readLargeFiles(paths, stored, open)) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of file.body) chunks.push(chunk);
        const content = Buffer.concat(chunks);
        expect(content.length).toBe(file.size);
        found.set(file.path, { content, executable: file.executable });
      }
      return found;
    };
    const learn = (content: Buffer) => {
      for (let i = 0; i < content.length; i += 8 * mib) {
        const part = content.subarray(i, i + 8 * mib);
        known.set(sha(part).digest("hex"), part);
      }
    };
    return { home, archive, separate, read, learn, sent };
  }

  it("sends each part once and then only the ones that changed", async () => {
    const film = randomBytes(19 * mib);
    const odd = "b 'odd\nname";
    const computer = await guest({ z: Buffer.from("z"), [odd]: randomBytes(2 * mib), film });
    expect(computer.separate()).toMatchObject({ status: PACKED, stdout: "RKZPACKED 7 END\n" });
    expect(await readFile(`${computer.archive}.list`, "utf8")).toBe("./z\0");
    const first = await computer.read();
    expect([...first.keys()]).toEqual([odd, "film"]);
    expect(first.get("film")!.content.equals(film)).toBe(true);
    expect([first.get("film")!.executable, first.get(odd)!.executable]).toEqual([true, false]);
    // No bundle holds two full parts, so the film continues across three.
    expect(computer.sent).toHaveLength(4);

    computer.learn(film);
    computer.learn(first.get(odd)!.content);
    film[9 * mib] = film[9 * mib]! ^ 1;
    await writeFile(path.join(computer.home, "film"), film);
    computer.sent.length = 0;
    expect((await computer.read()).get("film")!.content.equals(film)).toBe(true);
    expect(computer.sent).toHaveLength(1);
    expect(computer.sent[0]).toBeGreaterThan(8 * mib);
    expect(computer.sent[0]).toBeLessThan(8 * mib + 4096);
  });

  it("follows a file that vanished, became a link, grew or shrank after it was listed", async () => {
    const files = { gone: randomBytes(3 * mib), grown: randomBytes(3 * mib) };
    const computer = await guest({ ...files, link: randomBytes(3 * mib) });
    computer.separate();
    await rm(path.join(computer.home, "gone"));
    await rm(path.join(computer.home, "link"));
    await symlink("grown", path.join(computer.home, "link"));
    const grown = Buffer.concat([files.grown, Buffer.from("more")]);
    await writeFile(path.join(computer.home, "grown"), grown);
    const found = await computer.read();
    expect([...found.keys()]).toEqual(["grown"]);
    expect(found.get("grown")!.content.equals(grown)).toBe(true);
  });

  it("keeps to one version of a file that is replaced while it is copied", async () => {
    const film = randomBytes(19 * mib);
    const computer = await guest({ film });
    computer.separate();
    const target = path.join(computer.home, "film");
    const replace = async () => {
      await writeFile(`${target}.new`, randomBytes(19 * mib));
      await rename(`${target}.new`, target);
    };
    expect((await computer.read(replace)).get("film")!.content.equals(film)).toBe(true);
    // Without the link, the replacement is noticed instead of mixed in.
    await expect(
      computer.read(async () => {
        await rm(`${computer.archive}.pin`, { force: true });
        await replace();
      }),
    ).rejects.toThrow(/replaced while it was copied/);
  });

  it("copies everything when the computer cannot separate large files", async () => {
    const computer = await guest({ film: randomBytes(2 * mib) });
    await writeFile(`${computer.archive}.list`, "./cut short");
    expect(computer.separate().status).toBe(0);
    expect(await readFile(`${computer.archive}.list`, "utf8")).toBe("./cut short");
    expect(() => parseLargeList(Buffer.from('["YQ==",1]\n'))).toThrow(/Incomplete/);
  });

  it("rejects a bundle that is cut short or out of step", async () => {
    const computer = await guest({ film: randomBytes(2 * mib) });
    computer.separate();
    await computer.read();
    const bundle = await readFile(`${computer.archive}.bundle`);
    const read = async (bytes: Buffer) => {
      const stored = { part: () => new StoredPart("", 0), read: async () => [] };
      for await (const file of readLargeFiles(["film"], stored, async () => Readable.from([bytes])))
        for await (const _ of file.body);
    };
    await read(Buffer.from(bundle));
    await expect(read(bundle.subarray(0, -40))).rejects.toThrow();
    await expect(read(Buffer.concat([bundle, Buffer.from("x")]))).rejects.toThrow(/Invalid/);
    const other = Buffer.from(bundle);
    other.writeUInt32BE(1, 1);
    await expect(read(other)).rejects.toThrow(/Invalid/);
  });
});

describe.skipIf(process.platform === "win32")("small files sent in packs", () => {
  const mib = 1024 ** 2;
  const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes);

  async function guest(files: Record<string, Buffer>) {
    const { home, archive } = await workspace();
    const write = async (name: string, content: Buffer) => {
      await mkdir(path.dirname(path.join(home, name)), { recursive: true });
      await writeFile(path.join(home, name), content, {
        mode: name.endsWith(".sh") ? 0o700 : 0o600,
      });
    };
    for (const [name, content] of Object.entries(files)) await write(name, content);
    const list = async (names: string[]) => {
      const sorted = names.map((name) => Buffer.from(`./${name}\0`)).sort(Buffer.compare);
      await writeFile(`${archive}.list`, Buffer.concat(sorted));
      await writeFile(largeListPath(archive), "END\n");
    };
    await list(Object.keys(files));
    const known = new Map<string, Buffer>();
    let sent: Buffer[] = [];
    /** Exports as a save does, and keeps what it sent for the next one. */
    const read = async (options: { maxBytes?: number; excluded?: string } = {}) => {
      const { maxBytes = 9 * mib, excluded } = options;
      await writeFile(
        knownPartsPath(archive),
        Buffer.concat([...known.keys()].map((hash) => sha(hash).digest())),
      );
      const stored = {
        part: (hash: string, length: number) => {
          expect(known.get(hash)?.length).toBe(length);
          return new StoredPart(hash, length);
        },
      };
      let bundles = 0;
      const open = async (index: number) => {
        bundles++;
        const command = packCommand(archive, archive, home, index, {
          memory: false,
          sentParts: true,
          maxBytes,
        });
        execFileSync("bash", ["-c", command]);
        return createReadStream(`${archive}.bundle`);
      };
      sent = [];
      async function* kept() {
        for await (const group of readSmallFiles(stored, open)) {
          if (Buffer.isBuffer(group.chunk)) sent.push(group.chunk);
          const file: PackedFiles | undefined = group.without(new Set(excluded ? [excluded] : []));
          if (file) yield file;
        }
      }
      const limits = { maxBytes: 100 * mib, maxFiles: 10_000 };
      const chunks: Buffer[] = [];
      const entries: string[] = [];
      const bounds = DEFAULT_HOME_ARCHIVE_LIMITS;
      for await (const chunk of packWorkspace(kept(), bounds, limits, (name) => entries.push(name)))
        chunks.push(chunk instanceof StoredPart ? known.get(chunk.hash)! : chunk);
      for (const pack of sent) known.set(sha(pack).digest("hex"), pack);
      return { archive: Buffer.concat(chunks), entries, bundles };
    };
    const restored = async (saved: Buffer) => {
      const dest = await mkdtemp(path.join(tmpdir(), "rakazo-packed-"));
      temporary.push(dest);
      await unpackHome(Readable.from([saved]), dest);
      const found: Record<string, Buffer> = {};
      for (const entry of await readdir(dest, { recursive: true, withFileTypes: true })) {
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isFile()) found[path.relative(dest, file)] = await readFile(file);
      }
      return { dest, found };
    };
    const sentBytes = () => sent.reduce((total, pack) => total + pack.length, 0);
    return { home, archive, write, list, read, restored, sentBytes };
  }

  const project = () =>
    Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`src/${i % 7}/file ${i}`, randomBytes(100_000)]),
    );

  it("sends packs once, then only the ones around a change", async () => {
    const files: Record<string, Buffer> = {
      ...project(),
      "run.sh": Buffer.from("#!/bin/sh"),
      "b 'odd\nnamé": Buffer.alloc(0),
    };
    const computer = await guest(files);
    const first = await computer.read();
    expect(first.bundles).toBeGreaterThan(2);
    const { dest, found } = await computer.restored(first.archive);
    expect(found).toEqual(files);
    expect((await stat(path.join(dest, "run.sh"))).mode & 0o777).toBe(0o700);

    const again = await computer.read();
    expect(computer.sentBytes()).toBe(0);
    expect(again.bundles).toBe(1);
    expect(again.archive.equals(first.archive)).toBe(true);
    // The names of packs left out take up room too.
    const tight = await computer.read({ maxBytes: 4096 });
    expect(tight.bundles).toBeGreaterThan(1);
    expect(tight.archive.equals(first.archive)).toBe(true);

    files["src/3/new"] = randomBytes(1000);
    files["src/5/file 5"] = randomBytes(100_000);
    for (const name of ["src/3/new", "src/5/file 5"]) await computer.write(name, files[name]!);
    delete files["src/0/file 0"];
    await rm(path.join(computer.home, "src/0/file 0"));
    await computer.list(Object.keys(files));
    const edited = await computer.read();
    expect(computer.sentBytes()).toBeGreaterThan(0);
    // Only the packs the three changes are in, out of 30 MB.
    expect(computer.sentBytes()).toBeLessThan(16 * mib);
    expect((await computer.restored(edited.archive)).found).toEqual(files);
  });

  it("gives a small file the same path as a large one", async () => {
    const computer = await guest({ "dir\\name": Buffer.from("1") });
    expect((await computer.read()).entries).toEqual(["dir", "dir/name"]);
    const listed = `["${Buffer.from("dir\\name").toString("base64")}",1]\nEND\n`;
    expect(parseLargeList(Buffer.from(listed))).toEqual(["dir/name"]);
  });

  it("restores on a computer that creates each folder once", async () => {
    const files = { "a/b/c": Buffer.from("1"), "a/d": Buffer.from("2"), e: Buffer.from("3") };
    const computer = await guest(files);
    const { archive } = await computer.read();
    const target = path.join(path.dirname(computer.home), "restored");
    const parts = `${target}-parts`;
    await mkdir(parts);
    const { count, digest } = await uploadRestore(
      Readable.from([archive]),
      (index, bytes) => writeFile(path.join(parts, String(index)), bytes),
      new AbortController().signal,
    );
    execFileSync("bash", ["-c", restoreCommand(target, parts, count, digest)]);
    for (const [name, content] of Object.entries(files))
      expect((await readFile(path.join(target, name))).equals(content)).toBe(true);
  });

  it("leaves out a deleted bot without touching its neighbours", async () => {
    const files = Object.fromEntries(
      ["bots/a/x", "bots/a/y/z", "bots/b/x", "notes"].map((name) => [name, Buffer.from(name)]),
    );
    const computer = await guest(files);
    await computer.read();
    const saved = await computer.read({ excluded: "bots/a" });
    expect(saved.entries).toEqual(["bots", "bots/b", "bots/b/x", "notes"]);
    expect(Object.keys((await computer.restored(saved.archive)).found).sort()).toEqual([
      "bots/b/x",
      "notes",
    ]);
  });

  it("follows files that vanished, became a link or grew large after they were listed", async () => {
    const names = ["dir/gone", "dir/grown", "dir/kept", "dir/link"];
    const computer = await guest(Object.fromEntries(names.map((name) => [name, Buffer.from("1")])));
    await rm(path.join(computer.home, "dir/gone"));
    await rm(path.join(computer.home, "dir/link"));
    await symlink("kept", path.join(computer.home, "dir/link"));
    await computer.write("dir/grown", randomBytes(2 * mib));
    expect((await computer.read()).entries).toEqual(["dir", "dir/kept"]);
    expect(parseLargeList(await readFile(largeListPath(computer.archive)))).toEqual(["dir/grown"]);
  });

  it("rejects a bundle that is cut short, out of step or misdescribes its files", async () => {
    const computer = await guest({ a: Buffer.from("1"), "b/c": Buffer.from("2") });
    await computer.read();
    const bundle = await readFile(`${computer.archive}.bundle`);
    const read = async (bytes: Buffer) => {
      const stored = { part: (hash: string, length: number) => new StoredPart(hash, length) };
      for await (const _ of readSmallFiles(stored, async () => Readable.from([bytes])));
    };
    await read(Buffer.from(bundle));
    await expect(read(bundle.subarray(0, -20))).rejects.toThrow();
    await expect(read(Buffer.concat([bundle, Buffer.from("x")]))).rejects.toThrow(/Invalid/);
    // The folder list is one frame and "b\0"; the pack's own frame starts after it.
    const pack = 17 + 2;
    const other = Buffer.from(bundle);
    other.writeUInt32BE(1, pack + 1);
    await expect(read(other)).rejects.toThrow(/Invalid/);
    const resized = Buffer.from(bundle);
    resized.writeUInt16BE(9, pack + 17 + 1);
    await expect(read(resized)).rejects.toThrow();
  });
});

it.skipIf(process.platform !== "linux")(
  "stops and removes what an interrupted export left, but nothing of the current one",
  async () => {
    const { dir } = await workspace();
    const name = (id: string) => path.join(dir, `rakazo-workspace-archive-${id}.tar.gz`);
    const old = name("00000000-0000-4000-8000-000000000001");
    const own = name("00000000-0000-4000-8000-000000000002");
    const kept = [own, `${own}.known`, path.join(dir, "notes.txt")];
    for (const file of [old, `${old}.sizes.delta`, ...kept]) await writeFile(file, "bytes");
    const wait = "read -r line";
    const abandoned = spawn("bash", ["-c", wait, old], { stdio: ["pipe", "ignore", "ignore"] });
    const current = spawn("bash", ["-c", wait, own], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      await Promise.all([once(abandoned, "spawn"), once(current, "spawn")]);
      const stopped = once(abandoned, "exit");
      spawnSync("bash", ["-c", removeLeftoversCommand(own, [dir])]);
      expect((await stopped)[1]).toBe("SIGKILL");
      expect(current.exitCode ?? current.signalCode).toBeNull();
      expect((await readdir(dir)).map((file) => path.join(dir, file)).sort()).toEqual(
        [...kept, path.join(dir, "rakazo-home")].sort(),
      );
    } finally {
      abandoned.kill("SIGKILL");
      current.kill("SIGKILL");
    }
  },
);

it("clears leftovers before the first command that needs disk space", async () => {
  const api = new FakeBoatApi();
  const command = vi.spyOn(api, "command");
  const provider = fakeBoatProvider(api);
  const context = {
    operationId: "test",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    botId: "bot",
    signal: new AbortController().signal,
  };
  const computer = await provider.provision({ botId: "bot", homePath: "/unused" }, context);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => api.serveDownload(String(url)));
  command.mockClear();
  for await (const _ of provider.exportWorkspace(computer, context)) {
    // Only the calls matter.
  }
  const requests = command.mock.calls.map(([call]) => call.commandRequest);
  const cleanup = requests.findIndex((request) => request.command.startsWith("own="));
  expect(cleanup).toBeGreaterThanOrEqual(0);
  expect(cleanup).toBeLessThan(requests.findIndex((request) => request.detached));
  expect(requests[cleanup]?.detached).toBeUndefined();
});

it("runs the whole shared-memory backup without detached commands when disk is full up front", async () => {
  const api = new FakeBoatApi();
  const baseCommand = FakeBoatApi.prototype.command;
  const detachedCalls: string[] = [];
  vi.spyOn(api, "command").mockImplementation(async function (this: FakeBoatApi, request) {
    const cmd = request.commandRequest.command;
    if (request.commandRequest.detached) detachedCalls.push(cmd);
    if (cmd.startsWith("own=")) {
      return {
        ok: true,
        type: "command.finished",
        success: false,
        exitCode: USE_MEMORY,
        stdout: "",
        stderr: "",
        timedOut: false,
      };
    }
    if (cmd.includes("dd if=") && cmd.includes("/dev/shm/")) {
      const data =
        [...this.files(request.sandboxId).entries()].find(([filePath]) =>
          filePath.startsWith("/dev/shm/"),
        )?.[1].content ?? Buffer.alloc(0);
      return {
        ok: true,
        type: "command.finished",
        success: true,
        exitCode: 0,
        stdout: `${data.byteLength}\n${data.toString("base64")}`,
        stderr: "",
        timedOut: false,
      };
    }
    return baseCommand.call(this, request);
  });
  const provider = fakeBoatProvider(api);
  const context = {
    operationId: "test",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    botId: "bot",
    signal: new AbortController().signal,
  };
  const computer = await provider.provision({ botId: "bot", homePath: "/unused" }, context);
  api
    .files(computer.id)
    .set("/home/user/rakazo-home/note.txt", { content: Buffer.from("kept"), executable: false });
  const exported: string[] = [];
  for await (const file of provider.exportWorkspace(computer, context, {
    maxFiles: 10,
    maxBytes: 1024,
  })) {
    exported.push(file.path);
  }
  expect(exported).toEqual(["note.txt"]);
  expect(detachedCalls).toEqual([]);
});

it("falls back to shared memory when writing the inventory fills /tmp", async () => {
  const api = new FakeBoatApi();
  const baseCommand = FakeBoatApi.prototype.command;
  const archiveAttempts: string[] = [];
  vi.spyOn(api, "command").mockImplementation(async function (this: FakeBoatApi, request) {
    const cmd = request.commandRequest.command;
    if (cmd.includes("archive=") && cmd.includes("exit 88") && !cmd.includes("/dev/shm/")) {
      archiveAttempts.push("disk");
      return {
        ok: true,
        type: "command.finished",
        success: false,
        exitCode: 1,
        stdout: "",
        stderr: "OSError: [Errno 28] No space left on device",
        timedOut: false,
      };
    }
    if (cmd.includes("archive=") && cmd.includes("/dev/shm/")) {
      archiveAttempts.push("memory");
    }
    if (cmd.includes("dd if=") && cmd.includes("/dev/shm/")) {
      const data =
        [...this.files(request.sandboxId).entries()].find(([filePath]) =>
          filePath.startsWith("/dev/shm/"),
        )?.[1].content ?? Buffer.alloc(0);
      return {
        ok: true,
        type: "command.finished",
        success: true,
        exitCode: 0,
        stdout: `${data.byteLength}\n${data.toString("base64")}`,
        stderr: "",
        timedOut: false,
      };
    }
    return baseCommand.call(this, request);
  });
  const provider = fakeBoatProvider(api);
  const context = {
    operationId: "test",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    botId: "bot",
    signal: new AbortController().signal,
  };
  const computer = await provider.provision({ botId: "bot", homePath: "/unused" }, context);
  api
    .files(computer.id)
    .set("/home/user/rakazo-home/note.txt", { content: Buffer.from("kept"), executable: false });
  const exported: string[] = [];
  for await (const file of provider.exportWorkspace(computer, context, {
    maxFiles: 10,
    maxBytes: 1024,
  })) {
    exported.push(file.path);
  }
  expect(exported).toEqual(["note.txt"]);
  expect(archiveAttempts).toEqual(["disk", "memory"]);
});
