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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkpointComputerWorkspace,
  RestoreFiles,
} from "../../../computers/computer-workspace.js";
import { StoredFileExport } from "../../../computers/stored-file-export.js";
import { ExportCacheMiss, WorkspaceExport } from "../../../computers/workspace-export.js";
import { LocalAgentHomeStore } from "../../../storage/home.js";
import { packHome } from "../../../storage/home-archive.js";
import type { StoredParts } from "../../../storage/home-incremental.js";
import { readWorkspaceArchive } from "../../../storage/workspace-archive.js";
import {
  decodeGuestPath,
  directFileCommand,
  directMetadata,
  verifiedFile,
} from "./boat-direct-export.js";
import { filterExport } from "./boat-export.js";
import {
  archivePartCommand,
  archiveSpace,
  memoryArchive,
  PARTS_READY,
  parseParts,
  parseSelection,
  planArchiveParts,
  prepareParts,
  reportLimit,
  USE_MEMORY,
} from "./boat-export-parts.js";

import { removeLeftoversCommand } from "./boat-leftovers.js";
import { inventoryCommand, restoreCommand, uploadRestore } from "./boat-restore.js";
import { archiveBoatWorkspaceCommand } from "./boat-sandbox.js";
import { FakeBoatApi, fakeBoatProvider } from "./boat-sandbox.test-support.js";
import { leaveOutStoredFiles } from "./boat-stored-files.js";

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

it("uses memory with little disk space and groups more files than the part limit", async () => {
  const { archive } = await workspace();
  const df = 'df() { if [ "$3" = /tmp ]; then echo 600000000; else echo 536870912; fi; }';
  const probe = spawnSync("bash", [
    "-c",
    [
      df,
      ...archiveSpace(false).map((line) => line.replace("[ -w /dev/shm ]", "[ -w /tmp ]")),
      "exit 1",
    ].join("\n"),
  ]);
  expect(probe.status).toBe(USE_MEMORY);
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

it.skipIf(process.platform === "win32")(
  "leaves out only large files whose current bytes are all known",
  async () => {
    const { home, archive } = await workspace();
    const mib = 1024 ** 2;
    const video = randomBytes(9 * mib);
    const names = ["b 'odd\nname", "small", "new", "link"];
    await writeFile(path.join(home, names[0]!), video, { mode: 0o700 });
    await writeFile(path.join(home, "small"), "small");
    await writeFile(path.join(home, "new"), randomBytes(2 * mib));
    await symlink(names[0]!, path.join(home, "link"));
    const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes);
    const hashes = [video.subarray(0, 8 * mib), video.subarray(8 * mib)].map((bytes) =>
      sha(bytes).digest("hex"),
    );
    const proofs = Buffer.concat(hashes.map((hash) => sha(hash).digest()));
    const sizes = [9 * mib, 5, 2 * mib, 9 * mib];
    const list = (entries: string[]) => entries.map((name) => `./${name}\0`).join("");
    const run = async (
      known: Uint8Array | undefined,
      listed = list(names),
      sentParts = !!known,
    ) => {
      await writeFile(`${archive}.list`, listed);
      await writeFile(`${archive}.sizes`, sizes.map((size) => `${size}\n`).join(""));
      await rm(`${archive}.known`, { force: true });
      if (known) await writeFile(`${archive}.known`, known);
      const script = ['archive="$1"', ...leaveOutStoredFiles({ archive, sentParts }, ":")].join(
        "\n",
      );
      execFileSync("bash", ["-c", script, "bash", archive], { cwd: home });
      return {
        list: await readFile(`${archive}.list`, "utf8"),
        sizes: (await readFile(`${archive}.sizes`, "utf8")).trim().split("\n").map(Number),
        report: await readFile(`${archive}.stored`, "utf8"),
      };
    };
    const kept = await run(proofs);
    expect(kept.list).toBe(list(["small", "link", "new"]));
    expect(kept.sizes).toEqual([5, 9 * mib, 2 * mib]);
    const [name, executable, size, found] = JSON.parse(kept.report.split("\n")[0]!);
    expect(decodeGuestPath(name).path).toBe(names[0]);
    expect([executable, size, found]).toEqual([1, 9 * mib, hashes]);

    const everything = list(["small", names[0]!, "link", "new"]);
    // One missing part, a changed byte, or no known parts copies the file.
    for (const known of [proofs.subarray(32), undefined]) {
      expect(await run(known)).toMatchObject({ list: everything, report: "END\n" });
    }
    // The parts arrived but the worker never heard, so it will not read the report.
    expect(await run(proofs, list(names), false)).toMatchObject({ list: everything });
    video[8 * mib] = video[8 * mib]! ^ 1;
    await writeFile(path.join(home, names[0]!), video);
    expect(await run(proofs)).toMatchObject({ list: everything, report: "END\n" });
    // Without room for the report, the computer still copies everything.
    await rm(`${archive}.stored`);
    await mkdir(`${archive}.stored`);
    await writeFile(`${archive}.list`, list(names));
    const full = [
      'archive="$1"',
      ...leaveOutStoredFiles({ archive, sentParts: true }, "exit 9"),
      "exit 0",
    ].join("\n");
    execFileSync("bash", ["-c", full, "bash", archive], { cwd: home });
    expect(await readFile(`${archive}.list`, "utf8")).toBe(list(names));
    await rm(`${archive}.stored`, { recursive: true });
    // A list it cannot follow is left exactly as it was.
    expect(await run(proofs, "./cut short")).toMatchObject({ list: "./cut short", report: "" });
  },
);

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

it("clears leftovers and offers the known parts again when a full disk refuses them", async () => {
  const api = new FakeBoatApi();
  const command = vi.spyOn(api, "command");
  const mint = vi.spyOn(api, "createUploadUrl");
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
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (init?.method !== "PUT") return api.serveDownload(String(url));
    const cleared = command.mock.calls.some(([call]) =>
      call.commandRequest.command.startsWith("own="),
    );
    if (!cleared) return new Response(null, { status: 413 });
    api.completeUpload(String(url), new Uint8Array(init.body as Buffer));
    const known = mint.mock.calls.at(-1)![0].fileUrlRequest.path;
    api.files(computer.id).set(known.replace(/known$/, "stored"), {
      content: Buffer.from("END\n"),
      executable: false,
    });
    return new Response(null, { status: 204 });
  });
  const limits = { maxBytes: 1024 ** 2, maxFiles: 10 };
  const stock = { hashes: () => ["a".repeat(64)], file: () => undefined };
  const report = vi.spyOn(new StoredFileExport(limits, stock as unknown as StoredParts), "files");
  for await (const _ of provider.exportWorkspace(computer, context, limits)) {
    // Only the calls matter.
  }
  expect(mint).toHaveBeenCalledTimes(2);
  // The report is read only once the computer surely has the parts.
  expect(report).toHaveBeenCalledOnce();
});
