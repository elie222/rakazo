import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PortableFile, SandboxProvider, StreamedPortableFile } from "@rakazo/adapter-kit";
import { WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient, SpaceKeyRecord, SpaceKeyStore } from "@rakazo/db";
import {
  ContentDecryptionError,
  ContentKeyRing,
  LeaseLostError,
  LocalKeyProvider,
} from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkpointAndStopComputer,
  checkpointComputerWorkspace,
  checkpointRunComputerWorkspace,
  RestoreFiles,
  restoreComputerWorkspace,
} from "../computers/computer-workspace.js";
import { StoredFileExport } from "../computers/stored-file-export.js";
import { backupKeys } from "./backup-objects.js";
import { createAgentHomeStore } from "./create-home-store.js";
import { LocalAgentHomeStore } from "./home.js";
import { PartedBody, unpackHome } from "./home-archive.js";
import { StoredParts } from "./home-incremental.js";
import {
  HomeSaveConflictError,
  ObjectAgentHomeStore,
  PrismaAgentHomeRecords,
} from "./home-object-store.js";
import { SaveProgress } from "./home-save-progress.js";
import { homeCacheSweeper, homeStorageSweeper, sweepHomeCache } from "./home-sweep.js";
import { HomeRestoreRunningError, HomeVersionNotFoundError } from "./home-versions.js";
import { MemoryObjectStorage } from "./object-storage.test-support.js";

const context = {
  operationId: "test",
  traceId: "test",
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
};
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface ComputerRow {
  id: string;
  spaceId: string;
  homeKey: string;
  homeStorageId: string | null;
  homeStorageKey: string | null;
  homeStorageRevision: string | null;
  homeRestoreId: string | null;
  kind: string;
  updatedAt: Date;
  state?: string;
  maintenanceId?: string | null;
  providerRef?: string | null;
  restorePending?: boolean;
  homeRevision?: string;
  homeRevisionAt?: Date | null;
  screenGeneration?: number;
}

interface VersionRow {
  id: string;
  computerId: string;
  storageId: string;
  revision: string;
  savedAt: Date;
}

/** The slice of `prisma.computer` and its kept versions the records use, over arrays of rows. */
function fakeComputers(
  rows: ComputerRow[],
  versions: VersionRow[] = [],
  readLease?: (fence: number) => boolean,
) {
  const matches = <Row extends object>(row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([field, value]) => {
      const actual = row[field as keyof Row];
      if (value instanceof Date)
        return actual instanceof Date && actual.getTime() === value.getTime();
      if (value && typeof value === "object" && "not" in value) return actual !== value.not;
      if (value && typeof value === "object" && "in" in value)
        return (value.in as unknown[]).includes(actual);
      return actual === value;
    });
  const pick = <Row extends object>(
    row: Row,
    select: Record<string, unknown>,
  ): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(select).map(([field, nested]) =>
        field === "homeVersions" && typeof nested === "object"
          ? [
              field,
              versions
                .filter(
                  (version) =>
                    version.computerId === (row as unknown as ComputerRow).id &&
                    matches(version, (nested as { where: Record<string, unknown> }).where),
                )
                .map((version) =>
                  pick(version, (nested as { select: Record<string, unknown> }).select),
                ),
            ]
          : [field, row[field as keyof Row]],
      ),
    );
  let nextVersion = 0;
  const findComputer = async ({
    where,
    select,
  }: {
    where: Record<string, unknown>;
    select: Record<string, unknown>;
  }) => {
    const row = rows.find((candidate) => matches(candidate, where));
    return row ? pick(row, select) : null;
  };
  const client = {
    computer: {
      findUnique: findComputer,
      findFirst: findComputer,
      findMany: async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select: Record<string, unknown>;
      }) => rows.filter((row) => matches(row, where)).map((row) => pick(row, select)),
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Partial<ComputerRow>;
      }) => {
        const updated = rows.filter((row) => matches(row, where));
        // Like Prisma's @updatedAt: bumped on every write that doesn't set it.
        for (const row of updated) Object.assign(row, { updatedAt: new Date() }, data);
        return { count: updated.length };
      },
    },
    computerHomeVersion: {
      findMany: async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select: Record<string, unknown>;
      }) =>
        versions
          .filter((version) => matches(version, where))
          .sort((a, b) => b.savedAt.getTime() - a.savedAt.getTime())
          .map((version) => pick(version, select)),
      createMany: async ({ data }: { data: Omit<VersionRow, "id"> | Omit<VersionRow, "id">[] }) => {
        let count = 0;
        for (const version of Array.isArray(data) ? data : [data]) {
          if (
            versions.some(
              (row) => row.storageId === version.storageId && row.revision === version.revision,
            )
          )
            continue;
          versions.push({ id: `version-${++nextVersion}`, ...version });
          count += 1;
        }
        return { count };
      },
      updateMany: async ({ where }: { where: Record<string, unknown> }) => ({
        count: versions.filter((version) => matches(version, where)).length,
      }),
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const doomed = versions.filter((version) => matches(version, where));
        for (const version of doomed) versions.splice(versions.indexOf(version), 1);
        return { count: doomed.length };
      },
    },
    $executeRaw: async () => 1,
    $queryRaw: async (_query: TemplateStringsArray, _key: string, fence: number) =>
      fence === undefined ? [{ acquired: true }] : readLease?.(fence) ? [1] : [],
    $transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(client),
  };
  return client as unknown as Pick<
    PrismaClient,
    "computer" | "computerHomeVersion" | "$transaction"
  >;
}

function memoryRing() {
  const keys: SpaceKeyRecord[] = [];
  const store: SpaceKeyStore = {
    forSpace: async (spaceId) => keys.filter((row) => row.spaceId === spaceId),
    byId: async (id) => keys.find((row) => row.id === id),
    insert: async (record) => {
      keys.push(record);
      return record;
    },
    rowContext: async () => undefined,
    sampleByMasterKey: async () => [],
  };
  return new ContentKeyRing(new LocalKeyProvider([{ id: "k1", key: randomBytes(32) }]), store);
}

async function setup(homeKeys = ["bot-1"], readLease?: (fence: number) => boolean) {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-object-homes-"));
  dirs.push(root);
  const rows: ComputerRow[] = homeKeys.map((homeKey, index) => ({
    id: `computer-${index + 1}`,
    spaceId: "space-1",
    homeKey,
    homeStorageId: null,
    homeStorageKey: null,
    homeStorageRevision: null,
    homeRestoreId: null,
    kind: "boat",
    updatedAt: new Date(0),
    state: "stopped",
    maintenanceId: null,
    providerRef: null,
    restorePending: false,
    homeRevision: "empty",
    homeRevisionAt: null,
  }));
  const storage = new MemoryObjectStorage();
  const versions: VersionRow[] = [];
  const prisma = fakeComputers(rows, versions, readLease);
  const ring = memoryRing();
  const records = new PrismaAgentHomeRecords(prisma, ring);
  const store = new ObjectAgentHomeStore(root, storage, records);
  /** Another API or worker host: same bucket and database, its own empty cache. */
  const otherHost = async () => {
    const otherRoot = await mkdtemp(path.join(tmpdir(), "rakazo-object-homes-"));
    dirs.push(otherRoot);
    return new ObjectAgentHomeStore(otherRoot, storage, records);
  };
  return { root, rows, versions, storage, prisma, ring, records, store, otherHost };
}

/** The object keys of the home's kept versions, the only objects a save may leave behind. */
function keptObjects(versions: readonly VersionRow[]) {
  return versions.map((version) => `homes/${version.storageId}/${version.revision}`).sort();
}

/** A sandbox export staged for `commit`. */
async function staged(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), "rakazo-object-staging-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

async function exported(store: LocalAgentHomeStore, homeKey: string) {
  const files: Record<string, string> = {};
  for await (const file of store.exportHome(homeKey, context))
    files[file.path] = Buffer.from(file.content).toString("utf8");
  return files;
}

describe("ObjectAgentHomeStore", () => {
  it("backs up retained indexes and their blocks without copying unrelated objects", async () => {
    const { root, storage, prisma, ring, records, store } = await setup();
    const incremental = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      "true",
    );
    const dir = await staged({ marker: "saved" });
    await incremental.commit("bot-1", dir, context);
    await writeFile(path.join(dir, "marker"), "current");
    await store.commit("bot-1", dir, context);
    const expected = new Set(storage.objects.keys());
    expect([...expected].some((key) => key.includes("/blocks/"))).toBe(true);
    storage.objects.set("homes/unrelated/archive", {
      bytes: Buffer.alloc(0),
      lastModified: new Date(),
    });
    const id = "00000000-0000-4000-8000-000000000001";
    const db = {
      ...prisma,
      artifact: { findMany: async () => [] },
      pageImage: { findMany: async () => [{ spaceId: "space", storageKey: `object:${id}` }] },
    } as unknown as PrismaClient;
    expected.add(`artifacts/space/${id}`);
    expect(await backupKeys(db, ring, storage)).toEqual(expected);
  });

  it("limits incremental saves to enrolled homes and keeps the pilot readable after rollback", async () => {
    const { root, storage, records, otherHost, store } = await setup(["bot-1", "bot-2"]);
    const digest = createHash("sha256").update("bot-1").digest("hex");
    const pilot = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      `sha256:${digest}`,
    );
    const dir = await staged({ marker: "pilot" });
    expect(await pilot.commit("bot-2", dir, context)).not.toContain("-b1-");
    const saved = await pilot.commit("bot-1", dir, context);
    expect(saved).toContain("-b1-");
    expect((await exported(await otherHost(), "bot-1")).marker).toBe("pilot");
    await writeFile(path.join(dir, "marker"), "rollback");
    expect(await store.commit("bot-1", dir, context)).not.toContain("-b1-");
    expect((await exported(await otherHost(), "bot-1")).marker).toBe("rollback");
    // Count keys returned by storage, including any unrelated payload blocks.
    const keys: string[] = [];
    const list = storage.list.bind(storage);
    vi.spyOn(storage, "list").mockImplementation(async function* (prefix) {
      for await (const object of list(prefix)) {
        keys.push(object.key);
        yield object;
      }
    });
    expect(await store.earlierVersions("bot-1")).toMatchObject([{ revision: saved }]);
    expect(keys).toHaveLength(1);
    await store.restoreVersion("bot-1", saved);
    // Restoring checks the index and its referenced block, without scanning other homes.
    expect(keys).toHaveLength(3);
    expect(keys[2]).toContain("/blocks/");
    expect((await exported(await otherHost(), "bot-1")).marker).toBe("pilot");
  });
  it("reuses encrypted payloads across remote saves and restores after pruning and sweep", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-10T12:00:00Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { root, storage, records, otherHost, store } = await setup();
    const writer = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      "true",
    );
    const dir = await staged({ marker: "a" });
    await store.commit("bot-1", dir, context);
    // The day's first incremental save predates the large file.
    await writeFile(path.join(dir, "marker"), "initial");
    await writer.commit("bot-1", dir, context);
    const payload = randomBytes(2 * 1024 ** 2);
    await writeFile(path.join(dir, "payload"), payload);
    await writer.commit("bot-1", dir, context);
    const first = new Set(storage.objects.keys());
    for (const marker of ["b", "c", "d"]) {
      await writeFile(path.join(dir, "marker"), marker);
      await writer.commit("bot-1", dir, context);
    }
    const written = [...storage.objects]
      .filter(([key]) => !first.has(key))
      .reduce((n, [, v]) => n + v.bytes.length, 0);
    expect(written).toBeLessThan(32768);
    await writer.sweep(Date.now() + 48 * 3600000);
    const reader = await otherHost();
    await reader.hydrate("bot-1");
    expect((await readFile(path.join(reader.pathFor("bot-1"), "payload"))).equals(payload)).toBe(
      true,
    );
    expect(await readFile(path.join(reader.pathFor("bot-1"), "marker"), "utf8")).toBe("d");

    // A new UTC day must not depend on the previous baseline, even with identical bytes.
    vi.setSystemTime(new Date("2026-05-11T12:00:00Z"));
    await writer.commit("bot-1", dir, context);
    await storage.delete([...first].filter((key) => key.includes("/blocks/")));
    const fresh = await otherHost();
    await fresh.hydrate("bot-1");
    expect((await readFile(path.join(fresh.pathFor("bot-1"), "payload"))).equals(payload)).toBe(
      true,
    );
  });

  it("stops re-uploading stable payloads added in separate saves", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-10T12:00:00Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { root, storage, records, otherHost } = await setup();
    const writer = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      "true",
    );
    const dir = await staged({ marker: "initial" });
    const a = randomBytes(2 * 1024 ** 2);
    const b = randomBytes(a.length);
    await writeFile(path.join(dir, "a"), a);
    await writer.commit("bot-1", dir, context);
    await writeFile(path.join(dir, "b"), b);
    await writer.commit("bot-1", dir, context);
    const edit = async (marker: string) => {
      await writeFile(path.join(dir, "marker"), marker);
      await writer.commit("bot-1", dir, context);
    };
    await edit("one");
    await edit("two");
    const keys = new Set(storage.objects.keys());
    await edit("three");
    const written = [...storage.objects]
      .filter(([key]) => !keys.has(key))
      .reduce((n, [, v]) => n + v.bytes.length, 0);
    expect(written).toBeLessThan(32768);
    await writer.sweep(Date.now() + 48 * 3600000);
    const reader = await otherHost();
    await reader.hydrate("bot-1");
    for (const [name, expected] of [
      ["a", a],
      ["b", b],
      ["marker", Buffer.from("three")],
    ] as const) {
      expect((await readFile(path.join(reader.pathFor("bot-1"), name))).equals(expected)).toBe(
        true,
      );
    }
  });

  it("reuses a block still in flight and publishes only after it finishes", async () => {
    const { root, storage, records, otherHost } = await setup();
    const writer = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      "true",
    );
    const payload = "p".repeat(2 * 1024 ** 2);
    const dir = await staged({ a: payload, b: payload, c: "tail" });
    const release = deferred();
    const put = storage.put.bind(storage);
    const writes = vi
      .spyOn(storage, "put")
      .mockImplementationOnce(put)
      .mockImplementationOnce(async (...args) => {
        await release.promise;
        await put(...args);
      });
    const commit = writer.commit("bot-1", dir, context);
    try {
      // Headers for a, b and the tail plus one shared payload.
      await vi.waitFor(() => expect(storage.objects.size).toBe(3));
      expect(writes).toHaveBeenCalledTimes(4);
      expect((await records.load("bot-1"))?.revision).toBeFalsy();
    } finally {
      release.resolve();
      await commit;
    }
    const reader = await otherHost();
    // Complete later parts first. The reader must leave the next batch alone
    // until it can deliver this one in order.
    const first = deferred();
    const get = storage.get.bind(storage);
    let started = 0;
    let finished = 0;
    vi.spyOn(storage, "get").mockImplementation(async function* (key) {
      if (!key.includes("/blocks/")) return yield* get(key);
      if (++started === 1) await first.promise;
      yield* get(key);
      finished++;
    });
    const reading = reader.hydrate("bot-1");
    try {
      await vi.waitFor(() => expect(finished).toBe(2));
      expect(started).toBe(3);
    } finally {
      first.resolve();
      await reading;
    }
    expect(started).toBe(4);
    for (const name of ["a", "b"])
      expect(await readFile(path.join(reader.pathFor("bot-1"), name), "utf8")).toBe(payload);
  });

  it("keeps the published backup on interruption and uploads a lost or truncated shared block again", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-10T12:00:00Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { root, storage, records, otherHost } = await setup();
    const writer = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      "true",
    );
    const dir = await staged({ marker: "a", payload: "p".repeat(2 * 1024 ** 2) });
    const previous = await writer.commit("bot-1", dir, context);
    await writeFile(path.join(dir, "marker"), "b");
    const put = storage.put.bind(storage);
    const stop = new AbortController();
    vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      await put(...args);
      stop.abort();
    });
    await expect(
      writer.commit("bot-1", dir, { ...context, signal: stop.signal }),
    ).rejects.toThrow();
    expect((await records.load("bot-1"))?.revision).toBe(previous);
    expect((await exported(await otherHost(), "bot-1")).marker).toBe("a");
    const damage = [
      () => {
        for (const key of [...storage.objects.keys()])
          if (key.includes("/blocks/")) storage.objects.delete(key);
      },
      () => {
        for (const [key, part] of storage.objects)
          if (key.includes("/blocks/")) part.bytes = part.bytes.subarray(1);
      },
    ];
    for (const [round, lose] of damage.entries()) {
      lose();
      await expect((await otherHost()).hydrate("bot-1")).rejects.toThrow();
      await writeFile(path.join(dir, "marker"), `repaired ${round}`);
      await writer.commit("bot-1", dir, context);
      expect((await exported(await otherHost(), "bot-1")).marker).toBe(`repaired ${round}`);
      // The unchanged save checks for lost parts too.
      lose();
      await writer.commit("bot-1", dir, context);
      expect((await exported(await otherHost(), "bot-1")).marker).toBe(`repaired ${round}`);
    }
  });

  it("reads back only what a later save wrote, and everything on the day's first save", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-10T12:00:00Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { root, storage, records, otherHost } = await setup();
    const writer = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      "true",
    );
    const dir = await staged({ marker: "a" });
    const payload = randomBytes(3 * 1024 ** 2);
    await writeFile(path.join(dir, "payload"), payload);
    const get = storage.get.bind(storage);
    let read = 0;
    vi.spyOn(storage, "get").mockImplementation(async function* (key) {
      for await (const chunk of get(key)) {
        read += chunk.length;
        yield chunk;
      }
    });
    const save = async () => {
      read = 0;
      const revision = await writer.commit("bot-1", dir, context);
      return { revision, read };
    };
    expect((await save()).read).toBeGreaterThan(payload.length);
    await writeFile(path.join(dir, "marker"), "b");
    const edited = await save();
    expect(edited.read).toBeLessThan(65536);
    const unchanged = await save();
    expect(unchanged.revision).toBe(edited.revision);
    expect(unchanged.read).toBeLessThan(65536);
    const reader = await otherHost();
    await reader.hydrate("bot-1");
    expect((await readFile(path.join(reader.pathFor("bot-1"), "payload"))).equals(payload)).toBe(
      true,
    );
    // A part this save wrote must still survive being read back.
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      await put(...args);
      storage.objects.get(args[0])!.bytes.fill(0);
    });
    await writeFile(path.join(dir, "marker"), "c");
    const repaired = await writer.commit("bot-1", dir, context);
    expect(repaired).not.toContain("-b1-");
    expect((await exported(await otherHost(), "bot-1")).marker).toBe("c");
    vi.setSystemTime(new Date("2026-05-11T12:00:00Z"));
    expect((await save()).read).toBeGreaterThan(payload.length);
  });

  it("closes a cancelled export download and preserves the prior cache", async () => {
    const { store, storage, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "notes.txt": "previous" }), context);
    const reader = await otherHost();
    await reader.hydrate("bot-1");
    await store.commit("bot-1", await staged({ "notes.txt": "x".repeat(300000) }), context);
    const controller = new AbortController();
    let closed = false;
    let consumed = 0;
    const get = storage.get.bind(storage);
    storage.get = async function* (key, signal?: AbortSignal) {
      expect(signal).toBe(controller.signal);
      try {
        for await (const chunk of get(key)) {
          consumed += chunk.length;
          if (consumed >= 80000) controller.abort();
          yield chunk;
        }
      } finally {
        closed = true;
      }
    };
    const files = reader.exportHome("bot-1", { ...context, signal: controller.signal });
    await expect(files.next()).rejects.toMatchObject({ name: "AbortError" });
    expect(closed).toBe(true);
    expect(consumed).toBeLessThan(300000);
    const home = reader.pathFor("bot-1");
    expect(await readFile(path.join(home, "notes.txt"), "utf8")).toBe("previous");
    expect(
      (await readdir(path.dirname(home))).filter((name) => name.includes(".staging-")),
    ).toEqual([]);
  });

  it("stores each revision as one encrypted object under an opaque key", async () => {
    const { store, storage, rows } = await setup(["bot-named-ada"]);
    const revision = await store.commit(
      "bot-named-ada",
      await staged({
        ".browser-profiles/default/Cookies": "session=very-secret-cookie",
        "notes/todo.txt": "write the report",
      }),
      context,
    );

    expect(storage.objects.size).toBe(1);
    const [key, object] = [...storage.objects][0]!;
    expect(key).toBe(`homes/${rows[0]!.homeStorageId}/${revision}`);
    expect(key).not.toContain("bot-named-ada");
    expect(key).not.toContain("space-1");
    expect(object!.bytes.includes(Buffer.from("very-secret-cookie"))).toBe(false);
    expect(object!.bytes.includes(Buffer.from("todo.txt"))).toBe(false);
    expect(rows[0]!.homeStorageRevision).toBe(revision);
    expect(rows[0]!.homeStorageKey).toMatch(/^rkz1:/);
  });

  it("excludes rebuildable content from a mounted Docker home without deleting it", async () => {
    const { store, otherHost } = await setup();
    const durable = {
      "packages/core/notes.txt": "keep",
      ".browser-profiles/chromium/Default/Cookies": "session",
    };
    const excluded = {
      "project/node_modules/pkg/index.js": "dependency",
      ".cache/uv/data": "cache",
      ".yarn/cache/pkg": "cache",
      "run.log": "log",
      "core.123": "dump",
    };
    for (const [filePath, content] of Object.entries({ ...durable, ...excluded })) {
      await store.writeFile("bot-1", filePath, content, context);
    }
    await store.revise("bot-1");
    for (const [filePath, content] of Object.entries(excluded)) {
      expect(await store.readFile("bot-1", filePath, context)).toBe(content);
    }
    const restored = await otherHost();
    await restored.hydrate("bot-1");
    expect(await exported(restored, "bot-1")).toEqual(durable);
    for (const filePath of Object.keys(excluded)) {
      await expect(readFile(path.join(restored.pathFor("bot-1"), filePath))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  });

  it("saves without moving the computer's updatedAt, which lifecycle claims fence on", async () => {
    const { store, rows } = await setup();
    const claimedAt = new Date("2026-01-01T00:00:00Z");
    rows[0]!.updatedAt = claimedAt;

    await store.commit("bot-1", await staged({ "a.txt": "one" }), context);
    await store.commit("bot-1", await staged({ "a.txt": "two" }), context);

    expect(rows[0]!.homeStorageRevision).not.toBeNull();
    expect(rows[0]!.updatedAt.getTime()).toBe(claimedAt.getTime());
  });

  it("retries a save when a lifecycle claim lands between its read and write", async () => {
    const { rows } = await setup();
    const claimedAt = new Date("2026-01-01T00:00:00Z");
    const computers = fakeComputers(rows);
    const updateMany = computers.computer.updateMany;
    let claims = 0;
    computers.computer.updateMany = ((args: { where: { updatedAt?: Date } }) => {
      if (args.where.updatedAt && claims < 2) {
        claims += 1;
        rows[0]!.updatedAt = new Date(claimedAt.getTime() + claims);
      }
      return updateMany(args as Parameters<typeof updateMany>[0]);
    }) as unknown as typeof updateMany;
    const records = new PrismaAgentHomeRecords(computers, memoryRing());

    const stored = await records.create("bot-1");
    expect(await records.advance("bot-1", stored!.storageId, null, "rev-1")).toBe(true);

    expect(claims).toBe(2);
    expect(rows[0]!.homeStorageRevision).toBe("rev-1");
    expect(rows[0]!.updatedAt.getTime()).toBe(claimedAt.getTime() + 2);
    expect(await records.advance("bot-1", stored!.storageId, null, "rev-2")).toBe(false);
  });

  it("restores compressed saves with writing disabled and can return to legacy writes", async () => {
    const { root, storage, records, otherHost } = await setup();
    const writer = new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true);
    const text = "compressible".repeat(200_000);
    await writer.commit("bot-1", await staged({ "a.txt": text }), context);
    expect([...storage.objects.values()][0]!.bytes.length).toBeLessThan(10_000);
    const reader = await otherHost();
    expect(await reader.readFile("bot-1", "a.txt", context)).toBe(text);
    await reader.commit("bot-1", await staged({ "a.txt": "legacy" }), context);
    expect(await writer.readFile("bot-1", "a.txt", context)).toBe("legacy");
  });

  it("reuses only a readable, byte-identical remote checkpoint", async () => {
    const { root, storage, records, otherHost } = await setup();
    const writer = new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true);
    const save = async (value: string) =>
      writer.commit("bot-1", await staged({ file: value }), context);
    const first = await save("same");
    const put = vi.spyOn(storage, "put");
    expect(await save("same")).toBe(first);
    expect(put).not.toHaveBeenCalled();
    const bytes = [...storage.objects.values()][0]!.bytes;
    bytes[bytes.length - 1]! ^= 1;
    const repaired = await save("same");
    expect(repaired).not.toBe(first);
    expect(await exported(await otherHost(), "bot-1")).toEqual({ file: "same" });
    storage.objects.clear();
    expect(await save("same")).not.toBe(repaired);
    expect(await exported(await otherHost(), "bot-1")).toEqual({ file: "same" });
    await save("edit");
    expect(await exported(await otherHost(), "bot-1")).toEqual({ file: "edit" });
  });

  it("keeps the first save of a new UTC day even when its contents match an older revision", async () => {
    const { root, storage, records, versions } = await setup();
    const writer = new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true);
    const save = async (value: string) =>
      writer.commit("bot-1", await staged({ file: value }), context);
    const old = await save("same");
    versions[0]!.savedAt = new Date(Date.now() - 8 * 86400000);
    const today = await save("same");
    expect(today).not.toBe(old);
    expect(await save("same")).toBe(today);
    await save("edit");
    await save("another");
    expect(versions.some((v) => v.revision === today)).toBe(true);
  });

  it("rejects an unchanged checkpoint when another writer advances during verification", async () => {
    const { root, storage, records, otherHost } = await setup();
    const writer = new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true);
    await writer.commit("bot-1", await staged({ file: "old" }), context);
    const winner = await otherHost();
    const get = storage.get.bind(storage);
    let advanced = false;
    storage.get = async function* (key) {
      yield* get(key);
      if (!advanced) {
        advanced = true;
        await winner.commit("bot-1", await staged({ file: "new" }), context);
      }
    };
    await expect(writer.commit("bot-1", await staged({ file: "old" }), context)).rejects.toThrow(
      HomeSaveConflictError,
    );
    expect(await exported(await otherHost(), "bot-1")).toEqual({ file: "new" });
  });

  it("keeps the last good backup when a compressed upload cannot be verified", async () => {
    const { root, storage, records, store, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "safe" }), context);
    const put = storage.put.bind(storage);
    storage.put = async (...args) => {
      await put(...args);
      const { bytes } = storage.objects.get(args[0])!;
      bytes[bytes.length - 1]! ^= 1;
    };
    const writer = new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true);
    await expect(writer.commit("bot-1", await staged({ "a.txt": "new" }), context)).rejects.toThrow(
      ContentDecryptionError,
    );
    expect(storage.objects.size).toBe(1);
    expect(await exported(await otherHost(), "bot-1")).toEqual({ "a.txt": "safe" });
  });

  it("restores a home on a host whose cache is empty", async () => {
    const { store, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "one", "dir/b.txt": "two" }), context);

    const other = await otherHost();
    expect(await exported(other, "bot-1")).toEqual({ "a.txt": "one", "dir/b.txt": "two" });
    expect(await other.readFile("bot-1", "dir/b.txt", context)).toBe("two");
  });

  it("downloads again after the cache is evicted, and replaces a stale cache", async () => {
    const { root, store, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "first" }), context);
    await rm(path.join(root, "homes"), { recursive: true, force: true });
    await rm(path.join(root, "home-revisions"), { recursive: true, force: true });
    expect(await store.readFile("bot-1", "a.txt", context)).toBe("first");

    const other = await otherHost();
    await other.commit("bot-1", await staged({ "a.txt": "second" }), context);
    expect(await store.readFile("bot-1", "a.txt", context)).toBe("second");
  });

  it("downloads again when the cache directory is gone but its marker remains", async () => {
    const { root, store, storage, versions } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "stored" }), context);
    await store.hydrate("bot-1");
    await store.revise("bot-1");
    await rm(path.join(root, "homes"), { recursive: true });
    expect(await store.readFile("bot-1", "a.txt", context)).toBe("stored");

    // A save of a missing cache must not replace the stored home with an empty one.
    await rm(path.join(root, "homes"), { recursive: true });
    await expect(store.revise("bot-1")).rejects.toThrow(/older than its stored revision/);
    expect([...storage.objects.keys()].sort()).toEqual(keptObjects(versions));

    // A reconnecting computer's live cache is kept only while it is there.
    await store.hydrate("bot-1", { mount: "reconnect" });
    expect(await readFile(path.join(store.pathFor("bot-1"), "a.txt"), "utf8")).toBe("stored");
  });

  it("forgets a missing cache without deleting what a concurrent read restores", async () => {
    const { root, storage, records, store } = await setup();
    await store.commit("bot-1", await staged({ "saved.txt": "saved" }), context);
    await store.hydrate("bot-1");
    await rm(store.pathFor("bot-1"), { recursive: true });
    // The API and the worker share the data directory: a files read in one restores the folder
    // while the starting computer, in the other, is between seeing it missing and forgetting it.
    const api = new ObjectAgentHomeStore(root, storage, records);
    class Worker extends ObjectAgentHomeStore {
      protected override async localRevision(botId: string) {
        await api.readFile(botId, "saved.txt", context);
        return super.localRevision(botId);
      }
    }

    await new Worker(root, storage, records).forgetMissingCache("bot-1");

    expect(await readdir(store.pathFor("bot-1"))).toEqual(["saved.txt"]);
    // Only the revision is forgotten, so the computer's start downloads again before it boots.
    expect(await readFile(path.join(root, "home-revisions", "bot-1.txt"), "utf8")).toBe("");
  });

  it("does not let a save that started before a newer one replace it", async () => {
    const { root, storage, records, versions, otherHost } = await setup();
    let interleave: (() => Promise<unknown>) | undefined;
    const racing = new ObjectAgentHomeStore(root, storage, {
      ...records,
      load: (homeKey) => records.load(homeKey),
      advance: (...args) => records.advance(...args),
      prune: (...args) => records.prune(...args),
      versions: (homeKey) => records.versions(homeKey),
      restore: (...args) => records.restore(...args),
      revisions: (ids) => records.revisions(ids),
      cacheState: (key) => records.cacheState(key),
      withCacheLock: (key, work) => records.withCacheLock(key, work),
      create: async (homeKey) => {
        await interleave?.();
        return records.create(homeKey);
      },
    });
    await racing.commit("bot-1", await staged({ "a.txt": "first" }), context);
    await racing.hydrate("bot-1");
    const other = await otherHost();
    interleave = async () => {
      interleave = undefined;
      await other.commit("bot-1", await staged({ "a.txt": "newer" }), context);
    };

    await expect(racing.revise("bot-1")).rejects.toThrow(HomeSaveConflictError);
    expect(await (await otherHost()).readFile("bot-1", "a.txt", context)).toBe("newer");
    expect([...storage.objects.keys()].sort()).toEqual(keptObjects(versions));
  });

  it("refuses to publish a detached cache even if another process recreates its directory", async () => {
    const { root, store, storage, records, otherHost } = await setup();
    await store.commit("bot-1", await staged({ file: "saved" }), context);
    await store.hydrate("bot-1");
    const other = new ObjectAgentHomeStore(root, storage, records);
    const create = records.create.bind(records);
    vi.spyOn(records, "create").mockImplementationOnce(async (key) => {
      expect(await other.evictCache(key)).toBe(true);
      await mkdir(other.pathFor(key));
      return create(key);
    });
    await expect(store.revise("bot-1")).rejects.toThrow(HomeSaveConflictError);
    expect(await (await otherHost()).readFile("bot-1", "file", context)).toBe("saved");
  });

  it("does not retry a rejected checkpoint from a read without its claim", async () => {
    const { rows, store, otherHost } = await setup(["bot-1"], () => true);
    Object.assign(rows[0]!, { kind: "docker", state: "running", screenGeneration: 2 });
    const base = await store.commit("bot-1", await staged({ file: "saved" }), context);
    await store.hydrate("bot-1");
    await writeFile(path.join(store.pathFor("bot-1"), "file"), "local");
    await expect(
      store.revise("bot-1", {
        lease: { key: "checkpoint", fence: 1, signal: context.signal },
        screenGeneration: 1,
        at: new Date(),
      }),
    ).rejects.toThrow(HomeSaveConflictError);
    expect(await store.readFile("bot-1", "file", context)).toBe("local");
    expect(rows[0]!.homeStorageRevision).toBe(base);
    expect(await (await otherHost()).readFile("bot-1", "file", context)).toBe("saved");
    const file = path.join(store.pathFor("bot-1"), "file");
    await store.hydrate("bot-1", { mount: "reconnect" });
    expect(await readFile(file, "utf8")).toBe("local");
    await store.hydrate("bot-1", { mount: "fresh" });
    expect(await readFile(file, "utf8")).toBe("saved");
    expect(rows[0]!.homeStorageRevision).toBe(base);
  });

  it("rejects an expired checkpoint before it can publish its uploaded revision or cache marker", async () => {
    let fence = 1;
    const { root, store, storage, records, rows, versions } = await setup(
      ["bot-1"],
      (value) => value === fence,
    );
    rows[0]!.kind = "docker";
    rows[0]!.state = "running";
    rows[0]!.screenGeneration = 1;
    await mkdir(store.pathFor("bot-1"), { recursive: true });
    const file = path.join(store.pathFor("bot-1"), "a.txt");
    await writeFile(file, "old");
    const uploaded = deferred();
    const resume = deferred();
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      await put(...args);
      uploaded.resolve();
      await resume.promise;
    });
    const checkpoint = (value: number) => ({
      lease: { key: "test-checkpoint", fence: value, signal: context.signal },
      at: new Date(value),
      screenGeneration: 1,
    });
    const stale = store.revise("bot-1", checkpoint(1));
    try {
      await Promise.race([uploaded.promise, stale]);
      fence = 2;
      await writeFile(file, "new");
      const writer = new ObjectAgentHomeStore(root, storage, records);
      const revision = await writer.revise("bot-1", checkpoint(2));
      const markerFile = path.join(root, "home-revisions", "bot-1.txt");
      const marker = await readFile(markerFile, "utf8");
      resume.resolve();
      await expect(stale).rejects.toThrow(LeaseLostError);
      expect(rows[0]).toMatchObject({
        homeStorageRevision: revision,
        homeRevision: revision,
        homeRevisionAt: new Date(2),
      });
      expect(await readFile(markerFile, "utf8")).toBe(marker);
      expect([...storage.objects.keys()]).toEqual(keptObjects(versions));
    } finally {
      resume.resolve();
      await Promise.allSettled([stale]);
    }
  });

  it("keeps the winning checkpoint's marker when an overlapping cached save is refused", async () => {
    const { root, store, storage, records, rows, versions } = await setup(["bot-1"], () => true);
    Object.assign(rows[0]!, { kind: "docker", state: "running", screenGeneration: 1 });
    await mkdir(store.pathFor("bot-1"), { recursive: true });
    await store.revise("bot-1");
    const markerFile = path.join(root, "home-revisions", "bot-1.txt");
    const previous = await readFile(markerFile, "utf8");
    const advance = records.advance.bind(records);
    let winner: string | undefined;
    records.advance = async (...args) => {
      records.advance = advance;
      expect(await readFile(markerFile, "utf8")).toBe(previous);
      winner = await new ObjectAgentHomeStore(root, storage, records).revise("bot-1", {
        lease: { key: "test-checkpoint", fence: 1, signal: context.signal },
        at: new Date(),
        screenGeneration: 1,
      });
      return advance(...args);
    };
    await expect(store.revise("bot-1")).rejects.toThrow(HomeSaveConflictError);
    expect(JSON.parse(await readFile(markerFile, "utf8"))).toMatchObject({ revision: winner });
    expect(rows[0]!.homeStorageRevision).toBe(winner);
    expect([...storage.objects.keys()].sort()).toEqual(keptObjects(versions));
    await expect(store.revise("bot-1")).resolves.toMatch(/^rev-/);
  });

  it("cancels a mounted object checkpoint during upload and still saves on stop", async () => {
    const { store, storage, prisma, rows, otherHost } = await setup(["bot-1"], () => true);
    const row = rows[0]!;
    Object.assign(row, { kind: "docker", state: "running", screenGeneration: 1 });
    await mkdir(store.pathFor("bot-1"), { recursive: true });
    await writeFile(path.join(store.pathFor("bot-1"), "a.txt"), "initial");
    const initial = await store.revise("bot-1");
    const uploading = deferred();
    const resume = deferred();
    const released = deferred();
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      uploading.resolve();
      await resume.promise;
      await put(...args);
    });
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ fence: 1n }])
      .mockImplementation(async () => {
        released.resolve();
        return [];
      });
    const stop = vi.fn();
    const deps = { home: store, sandbox: { stop }, prisma: { ...prisma, $queryRaw: queryRaw } };
    const record = { id: row.id, homeKey: row.homeKey, scope: "team", spaceId: row.spaceId };
    const ref = {
      id: "docker",
      providerRef: "docker",
      kind: "docker",
      botId: row.homeKey,
    } as const;
    const controller = new AbortController();
    const checkpoint = checkpointRunComputerWorkspace(deps as never, record, ref, {
      ...context,
      signal: controller.signal,
    });
    try {
      await Promise.race([uploading.promise, checkpoint]);
      controller.abort();
      resume.resolve();
      await expect(checkpoint).rejects.toBe(controller.signal.reason);
    } finally {
      resume.resolve();
      await released.promise;
    }
    expect(row.homeStorageRevision).toBe(initial);
    expect(storage.objects.size).toBe(1);

    row.homeRevisionAt = new Date();
    row.state = "suspending";
    await writeFile(path.join(store.pathFor("bot-1"), "a.txt"), "final");
    await checkpointAndStopComputer(deps as never, record, ref, context);
    expect(stop).toHaveBeenCalledOnce();
    expect(row.homeRevision).toBe(row.homeStorageRevision);
    expect(await (await otherHost()).readFile("bot-1", "a.txt", context)).toBe("final");
  });

  it.each([false, true])(
    "recovers after a confirmed refusal (previous proposal: %s)",
    async (previousProposal) => {
      const { root, store, storage, records, versions, otherHost } = await setup();
      await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
      await store.hydrate("bot-1");
      if (previousProposal) await store.revise("bot-1");
      const advance = records.advance.bind(records);
      records.advance = async (...args) => {
        records.advance = advance;
        await (await otherHost()).commit(
          "bot-1",
          await staged({ "a.txt": "winning writer" }),
          context,
        );
        return advance(...args);
      };
      await expect(store.revise("bot-1")).rejects.toThrow(HomeSaveConflictError);
      expect([...storage.objects.keys()].sort()).toEqual(keptObjects(versions));
      const restarted = new ObjectAgentHomeStore(root, storage, records);
      await expect(restarted.revise("bot-1")).rejects.toThrow(/older than its stored revision/);
      await restarted.hydrate("bot-1");
      expect(await readFile(path.join(store.pathFor("bot-1"), "a.txt"), "utf8")).toBe(
        "winning writer",
      );
      await writeFile(path.join(store.pathFor("bot-1"), "recent.txt"), "after recovery");
      await restarted.revise("bot-1");
      expect(await (await otherHost()).readFile("bot-1", "recent.txt", context)).toBe(
        "after recovery",
      );
    },
  );

  it("recognizes its own committed revision when the database reply is lost", async () => {
    const { root, storage, records, rows } = await setup();
    const store = new ObjectAgentHomeStore(root, storage, {
      load: (homeKey) => records.load(homeKey),
      create: (homeKey) => records.create(homeKey),
      revisions: (ids) => records.revisions(ids),
      cacheState: (key) => records.cacheState(key),
      withCacheLock: (key, work) => records.withCacheLock(key, work),
      prune: (...args) => records.prune(...args),
      versions: (homeKey) => records.versions(homeKey),
      restore: (...args) => records.restore(...args),
      // The update commits, then the connection drops before the reply.
      advance: async (...args) => {
        await records.advance(...args);
        throw new Error("connection terminated");
      },
    });
    const revision = await store.commit("bot-1", await staged({ "a.txt": "x" }), context);
    expect(revision).toBe(rows[0]!.homeStorageRevision);
    expect([...storage.objects.keys()]).toEqual([
      `homes/${rows[0]!.homeStorageId}/${rows[0]!.homeStorageRevision}`,
    ]);
  });

  it("recovers a committed cached save after its database reply is lost", async () => {
    const { root, store, storage, records, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
    await store.hydrate("bot-1");
    const advance = records.advance.bind(records);
    records.advance = async (...args) => {
      await advance(...args);
      throw new Error("connection terminated");
    };
    await writeFile(path.join(store.pathFor("bot-1"), "a.txt"), "checkpoint");
    await store.revise("bot-1").catch(() => undefined);
    records.advance = advance;
    await writeFile(path.join(store.pathFor("bot-1"), "recent.txt"), "after the lost reply");

    // A fresh instance represents the API or worker sharing the mounted cache.
    const restarted = new ObjectAgentHomeStore(root, storage, records);
    await restarted.hydrate("bot-1");
    expect(await readFile(path.join(store.pathFor("bot-1"), "recent.txt"), "utf8")).toBe(
      "after the lost reply",
    );
    await restarted.revise("bot-1");
    expect(await (await otherHost()).readFile("bot-1", "recent.txt", context)).toBe(
      "after the lost reply",
    );
  });

  it.each([
    { first: false, committed: true, recover: "hydrate" },
    { first: false, committed: true, recover: "revise" },
    { first: true, committed: true, recover: "hydrate" },
    { first: true, committed: true, recover: "revise" },
    { first: false, committed: false, recover: "hydrate" },
    { first: false, committed: false, recover: "revise" },
    { first: true, committed: false, recover: "hydrate" },
    { first: true, committed: false, recover: "revise" },
  ] as const)(
    "preserves an uncertain save across instances ($first, $committed, $recover)",
    async ({ first, committed, recover }) => {
      const { root, store, storage, records, otherHost } = await setup();
      if (!first) {
        await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
        await store.hydrate("bot-1");
      }
      await mkdir(store.pathFor("bot-1"), { recursive: true });
      await writeFile(path.join(store.pathFor("bot-1"), "a.txt"), "checkpoint");
      const load = records.load.bind(records);
      const advance = records.advance.bind(records);
      let unavailable = false;
      records.load = async (key) => {
        if (unavailable) throw new Error("database unavailable");
        return load(key);
      };
      records.advance = async (...args) => {
        if (committed) await advance(...args);
        else await args[4]?.writeProposal();
        unavailable = true;
        throw new Error("connection terminated");
      };
      await expect(store.revise("bot-1")).rejects.toThrow("connection terminated");
      const recent = path.join(store.pathFor("bot-1"), "recent.txt");
      await writeFile(recent, "after the lost reply");
      const restarted = new ObjectAgentHomeStore(root, storage, records);
      await expect(restarted.hydrate("bot-1")).rejects.toThrow("database unavailable");
      expect(await readFile(recent, "utf8")).toBe("after the lost reply");
      unavailable = false;
      records.advance = advance;
      if (!committed) expect(await restarted.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(0);
      // An uncommitted upload may already have been swept before recovery.
      await store.sweep(Date.now() + 2 * 24 * 60 * 60_000);

      await restarted[recover]("bot-1");
      expect(await readFile(recent, "utf8")).toBe("after the lost reply");
      await restarted.revise("bot-1");
      expect(await (await otherHost()).readFile("bot-1", "recent.txt", context)).toBe(
        "after the lost reply",
      );
    },
  );

  it.each([true, false])(
    "preserves the live cache when another writer wins after an uncertain save (committed: %s)",
    async (committed) => {
      const { root, rows, store, storage, records, otherHost } = await setup();
      rows[0]!.kind = "docker";
      await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
      await store.hydrate("bot-1");
      const advance = records.advance.bind(records);
      records.advance = async (...args) => {
        if (committed) await advance(...args);
        else await args[4]?.writeProposal();
        throw new Error("connection terminated");
      };
      await store.revise("bot-1").catch(() => undefined);
      records.advance = advance;
      const recent = path.join(store.pathFor("bot-1"), "recent.txt");
      await writeFile(recent, "local work");
      await (await otherHost()).commit("bot-1", await staged({ "a.txt": "other writer" }), context);

      const restarted = new ObjectAgentHomeStore(root, storage, records);
      await expect(restarted.revise("bot-1")).rejects.toThrow(HomeSaveConflictError);
      await expect(restarted.hydrate("bot-1")).rejects.toThrow(HomeSaveConflictError);
      expect(await readFile(recent, "utf8")).toBe("local work");
      expect(await (await otherHost()).readFile("bot-1", "a.txt", context)).toBe("other writer");
    },
  );

  it("keeps an uncertain proposal when its recovery save is refused", async () => {
    const { root, rows, store, storage, records, otherHost } = await setup();
    rows[0]!.kind = "docker";
    await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
    await store.hydrate("bot-1");
    const advance = records.advance.bind(records);
    records.advance = async (...args) => {
      await args[4]?.writeProposal();
      throw new Error("connection terminated");
    };
    await expect(store.revise("bot-1")).rejects.toThrow("connection terminated");
    const markerFile = path.join(root, "home-revisions/bot-1.txt");
    const pending = await readFile(markerFile, "utf8");
    const recent = path.join(store.pathFor("bot-1"), "recent.txt");
    await writeFile(recent, "after the lost reply");
    records.advance = async (...args) => {
      records.advance = advance;
      await (await otherHost()).commit(
        "bot-1",
        await staged({ "a.txt": "winning writer" }),
        context,
      );
      return advance(...args);
    };
    const restarted = new ObjectAgentHomeStore(root, storage, records);
    await expect(restarted.hydrate("bot-1")).rejects.toThrow(HomeSaveConflictError);
    expect(await readFile(markerFile, "utf8")).toBe(pending);
    await expect(restarted.hydrate("bot-1")).rejects.toThrow(HomeSaveConflictError);
    await expect(restarted.revise("bot-1")).rejects.toThrow(HomeSaveConflictError);
    expect(await readFile(recent, "utf8")).toBe("after the lost reply");
  });

  it.each([true, false])(
    "downloads a remote computer's newer save over a cached proposal (committed: %s)",
    async (committed) => {
      const { root, store, storage, records, otherHost } = await setup();
      await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
      await store.hydrate("bot-1");
      const advance = records.advance.bind(records);
      records.advance = async (...args) => {
        if (committed) return advance(...args);
        throw new Error("connection terminated");
      };
      await writeFile(path.join(store.pathFor("bot-1"), "a.txt"), "folder removed");
      await store.revise("bot-1").catch(() => undefined);
      records.advance = advance;
      await (await otherHost()).commit(
        "bot-1",
        await staged({ "a.txt": "saved by the computer" }),
        context,
      );

      const restarted = new ObjectAgentHomeStore(root, storage, records);
      expect(await restarted.readFile("bot-1", "a.txt", context)).toBe("saved by the computer");
      await restarted.writeFile("bot-1", "b.txt", "after the save", context);
      expect(await (await otherHost()).readFile("bot-1", "b.txt", context)).toBe("after the save");
    },
  );

  it("reads the marker after the database when another process saves during hydration", async () => {
    const { root, store, storage, records } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
    await store.hydrate("bot-1");
    const load = records.load.bind(records);
    const started = deferred();
    const delayed = deferred();
    let paused = false;
    records.load = async (key) => {
      if (!paused) {
        paused = true;
        started.resolve();
        await delayed.promise;
      }
      return load(key);
    };
    const markerFile = path.join(root, "home-revisions/bot-1.txt");
    let marker = await readFile(markerFile, "utf8");
    // Make the marker snapshot immediate, so a parallel read deterministically sees
    // the old marker while the database response is held back.
    class ReadingStore extends ObjectAgentHomeStore {
      protected override async localRevision() {
        return marker;
      }
    }
    const otherProcess = new ReadingStore(root, storage, records);
    const hydrating = otherProcess.hydrate("bot-1");
    await started.promise;
    await store.revise("bot-1");
    marker = await readFile(markerFile, "utf8");
    const recent = path.join(store.pathFor("bot-1"), "recent.txt");
    await writeFile(recent, "after the checkpoint");
    delayed.resolve();
    await hydrating;
    expect(await readFile(recent, "utf8")).toBe("after the checkpoint");
  });

  it.each([true, false])(
    "keeps a shared cache's newer marker after a delayed reply (advanced: %s)",
    async (advanced) => {
      const { root, store, storage, records, otherHost } = await setup();
      await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
      await store.hydrate("bot-1");
      const advance = records.advance.bind(records);
      const waiting = deferred();
      const delayed = deferred();
      records.advance = async (...args) => {
        const result = advanced ? await advance(...args) : undefined;
        waiting.resolve();
        await delayed.promise;
        return result ?? advance(...args);
      };
      const saving = store.revise("bot-1");
      await waiting.promise;
      records.advance = advance;
      const otherProcess = new ObjectAgentHomeStore(root, storage, records);
      await writeFile(path.join(store.pathFor("bot-1"), "a.txt"), "newer checkpoint");
      await otherProcess.revise("bot-1");
      delayed.resolve();
      if (advanced) await saving;
      else await expect(saving).rejects.toThrow(HomeSaveConflictError);
      const recent = path.join(store.pathFor("bot-1"), "recent.txt");
      await writeFile(recent, "after both saves");

      await new ObjectAgentHomeStore(root, storage, records).hydrate("bot-1");
      expect(await readFile(recent, "utf8")).toBe("after both saves");
      expect(await (await otherHost()).readFile("bot-1", "a.txt", context)).toBe(
        "newer checkpoint",
      );
    },
  );

  it("keeps the previous revision as a version once a newer one is saved", async () => {
    const { store, storage, rows, versions } = await setup();
    const first = await store.commit("bot-1", await staged({ "a.txt": "first" }), context);
    const second = await store.commit("bot-1", await staged({ "a.txt": "second" }), context);
    expect(rows[0]!.homeStorageRevision).toBe(second);
    expect([...storage.objects.keys()].sort()).toEqual(keptObjects(versions));
    expect(versions.map((version) => version.revision).sort()).toEqual([first, second].sort());
    expect((await store.earlierVersions("bot-1")).map((version) => version.revision)).toEqual([
      first,
    ]);
  });

  it("still saves when forgetting old versions fails", async () => {
    const { store, rows, records } = await setup();
    const prune = vi.spyOn(records, "prune").mockRejectedValue(new Error("database down"));
    const revision = await store.commit("bot-1", await staged({ "a.txt": "saved" }), context);
    expect(prune).toHaveBeenCalled();
    expect(rows[0]!.homeStorageRevision).toBe(revision);
  });

  it("deletes the objects of versions the policy stops keeping when it saves", async () => {
    const { store, storage, versions, rows } = await setup();
    const saved: string[] = [];
    // A minute apart, so no two saves share a time.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let save = 0; save < 6; save++) {
        vi.setSystemTime(new Date(Date.UTC(2026, 10, 19, 12, save)));
        saved.push(await store.commit("bot-1", await staged({ "a.txt": `${save}` }), context));
      }
    } finally {
      vi.useRealTimers();
    }
    // All saved the same day: the newest two and the day's first one stay.
    const kept = [saved[0]!, ...saved.slice(-2)];
    expect(versions.map((version) => version.revision).sort()).toEqual([...kept].sort());
    expect([...storage.objects.keys()].sort()).toEqual(
      kept.map((revision) => `homes/${rows[0]!.homeStorageId}/${revision}`).sort(),
    );
  });

  it("lets a first oversized edit be read and corrected without retrying it", async () => {
    const { root, storage, records, otherHost } = await setup();
    const store = new ObjectAgentHomeStore(root, storage, records, undefined, {
      maxBytes: 8,
      maxFiles: 10,
    });
    await expect(store.writeFile("bot-1", "file", "too large", context)).rejects.toEqual(
      new WorkspaceTooLargeError("bytes"),
    );
    const uploads = vi.spyOn(storage, "put");
    const later = Date.now() + 2 * 60 * 60_000;
    expect(await store.evictIdleCaches(later)).toBe(0);
    expect(await store.evictIdleCaches(later + 10 * 60_000)).toBe(0);
    expect(uploads).toHaveBeenCalledTimes(1);
    expect(await store.readFile("bot-1", "file", context)).toBe("too large");
    await store.writeFile("bot-1", "file", "fits", context);
    expect(await (await otherHost()).readFile("bot-1", "file", context)).toBe("fits");
  });

  it.each([true, false])(
    "accepts a competing save only for identical imported files (same: %s)",
    async (same) => {
      const { root, storage, records, store, otherHost } = await setup();
      const worker = new ObjectAgentHomeStore(root, storage, records);
      const put = storage.put.bind(storage);
      vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
        await put(...args);
        if (!same) await writeFile(path.join(store.pathFor("bot-1"), "file"), "different");
        await worker.revise("bot-1");
      });
      const edit = store.writeFile("bot-1", "file", "edited", context);
      if (same) await edit;
      else await expect(edit).rejects.toThrow(HomeSaveConflictError);
      expect(await (await otherHost()).readFile("bot-1", "file", context)).toBe(
        same ? "edited" : "different",
      );
    },
  );

  it("reads a shared edit during its upload without competing for publication", async () => {
    const { root, storage, records, store } = await setup();
    await store.commit("bot-1", await staged({ file: "original" }), context);
    const reader = new ObjectAgentHomeStore(root, storage, records);
    const put = storage.put.bind(storage);
    const uploads = vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      await put(...args);
      expect(await reader.readFile("bot-1", "file", context)).toBe("edited");
    });
    await store.writeFile("bot-1", "file", "edited", context);
    expect(uploads).toHaveBeenCalledTimes(1);
  });

  it("discards a late download when another process installs an unsaved edit", async () => {
    const { root, store, storage, records } = await setup();
    await store.commit("bot-1", await staged({ file: "original" }), context);
    const other = new ObjectAgentHomeStore(root, storage, records);
    const get = storage.get.bind(storage);
    storage.get = async function* (key) {
      storage.get = get;
      vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
      await expect(other.writeFile("bot-1", "file", "edited", context)).rejects.toThrow("offline");
      yield* get(key);
    };
    expect(await store.readFile("bot-1", "file", context)).toBe("edited");
    expect(await store.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(1);
  });

  it("does not publish a packed edit over a newer failed upload on the same volume", async () => {
    const { root, storage, records, store, otherHost } = await setup();
    await store.commit("bot-1", await staged({ file: "original" }), context);
    const other = new ObjectAgentHomeStore(root, storage, records);
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put")
      .mockImplementationOnce(async (...args) => {
        await put(...args);
        await expect(other.writeFile("bot-1", "file", "second", context)).rejects.toThrow(
          "offline",
        );
      })
      .mockRejectedValueOnce(new Error("offline"));
    await expect(store.writeFile("bot-1", "file", "first", context)).rejects.toThrow(
      HomeSaveConflictError,
    );
    expect(await store.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(1);
    expect(await (await otherHost()).readFile("bot-1", "file", context)).toBe("second");
  });

  it("keeps an unpublished edit when a separate host saves a different archive", async () => {
    const { store, storage, otherHost, root, records } = await setup();
    const worker = await otherHost();
    const base = await store.commit("bot-1", await staged({ file: "original" }), context);
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      await put(...args);
      await worker.commit("bot-1", await staged({ file: "checkpoint" }), context);
    });
    await expect(store.writeFile("bot-1", "file", "edited", context)).rejects.toThrow(
      HomeSaveConflictError,
    );
    const restarted = new ObjectAgentHomeStore(root, storage, records);
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
    expect(await restarted.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(0);
    expect(await readFile(path.join(store.pathFor("bot-1"), "file"), "utf8")).toBe("edited");
    expect(await restarted.readFile("bot-1", "file", context)).toBe("checkpoint");
    expect(await worker.readFile("bot-1", "file", context)).toBe("checkpoint");
    const recovered = (await worker.earlierVersions("bot-1")).find((v) => v.revision !== base);
    await worker.restoreVersion("bot-1", recovered!.revision);
    expect(await worker.readFile("bot-1", "file", context)).toBe("edited");
  });

  it("opens the checkpoint when the recovery commit reply is lost", async () => {
    const { store, records, storage, otherHost } = await setup();
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
    await expect(store.writeFile("bot-1", "file", "edit", context)).rejects.toThrow("offline");
    const worker = await otherHost();
    await worker.commit("bot-1", await staged({ file: "checkpoint" }), context);
    const advance = records.advance.bind(records);
    vi.spyOn(records, "advance").mockImplementationOnce(async (...args) => {
      await advance(...args);
      throw new Error("connection terminated");
    });
    expect(await store.readFile("bot-1", "file", context)).toBe("checkpoint");
    expect(await worker.earlierVersions("bot-1")).toHaveLength(1);
  });

  it("keeps only one recovery version when another reader opens the same edit before confirmation", async () => {
    const { root, storage, records, store, otherHost, versions } = await setup();
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
    await expect(store.writeFile("bot-1", "file", "edited", context)).rejects.toThrow("offline");
    const worker = await otherHost();
    const checkpoint = await worker.commit("bot-1", await staged({ file: "checkpoint" }), context);
    const reader = new ObjectAgentHomeStore(root, storage, records);
    const advance = records.advance.bind(records);
    vi.spyOn(records, "advance").mockImplementationOnce(async (...args) => {
      const result = await advance(...args);
      expect(await reader.readFile("bot-1", "file", context)).toBe("checkpoint");
      return result;
    });
    expect(await store.readFile("bot-1", "file", context)).toBe("checkpoint");
    expect(versions.filter((v) => v.revision !== checkpoint)).toHaveLength(1);
  });

  it("applies a non-base restore on fresh Docker boot after an import failed", async () => {
    const { rows, store, storage } = await setup();
    rows[0]!.kind = "docker";
    const first = await store.commit("bot-1", await staged({ file: "restored" }), context);
    await store.commit("bot-1", await staged({ file: "base" }), context);
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
    await expect(store.writeFile("bot-1", "file", "pending", context)).rejects.toThrow("offline");
    await store.restoreVersion("bot-1", first);
    await store.hydrate("bot-1", { mount: "reconnect" });
    expect(await readFile(path.join(store.pathFor("bot-1"), "file"), "utf8")).toBe("pending");
    await store.hydrate("bot-1");
    expect(await readFile(path.join(store.pathFor("bot-1"), "file"), "utf8")).toBe("restored");
  });

  it("recovers and evicts an idle edit in the same sweep after a failed retry", async () => {
    const { root, store, storage, records, otherHost } = await setup();
    const originalRevision = await store.commit(
      "bot-1",
      await staged({ file: "original" }),
      context,
    );
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
    await expect(store.writeFile("bot-1", "file", "edited", context)).rejects.toThrow("offline");
    vi.spyOn(records, "advance").mockImplementationOnce(async (...args) => {
      await args[4]?.writeProposal();
      throw new Error("rolled back");
    });
    await expect(store.revise("bot-1")).rejects.toThrow("rolled back");
    const worker = await otherHost();
    await worker.commit("bot-1", await staged({ file: "checkpoint" }), context);
    const old = new Date(0);
    await utimes(path.join(root, "home-revisions", "bot-1.txt"), old, old);
    expect(await store.evictIdleCaches()).toBe(1);
    await expect(stat(store.pathFor("bot-1"))).rejects.toMatchObject({ code: "ENOENT" });
    const recovered = (await worker.earlierVersions("bot-1")).find(
      (v) => v.revision !== originalRevision,
    );
    await worker.restoreVersion("bot-1", recovered!.revision);
    expect(await worker.readFile("bot-1", "file", context)).toBe("edited");
  });

  it("rehydrates before installing an import if another host detached its cache", async () => {
    const { store, storage, records, root, otherHost } = await setup();
    await store.commit("bot-1", await staged({ kept: "original" }), context);
    const other = new ObjectAgentHomeStore(root, storage, records);
    const stage = store.createStaging.bind(store);
    vi.spyOn(store, "createStaging").mockImplementationOnce(async (...args) => {
      const staged = await stage(...args);
      await other.remove("bot-1");
      return staged;
    });
    await store.writeFile("bot-1", "new", "imported", context);
    expect(await exported(await otherHost(), "bot-1")).toEqual({
      kept: "original",
      new: "imported",
    });
  });

  it("stages imports beside the home when the scratch path is unavailable and refuses directories", async () => {
    const { store, root, otherHost } = await setup();
    await writeFile(path.join(root, "staging"), "not a directory");
    await store.writeFile("bot-1", "dir/file", "original", context);
    await expect(store.writeFile("bot-1", "dir", "replacement", context)).rejects.toMatchObject({
      kind: "BAD_REQUEST",
    });
    expect(await exported(await otherHost(), "bot-1")).toEqual({ "dir/file": "original" });
  });

  it.each(["read", "sweep", "switch to local"])(
    "temporarily retains an oversized conflicting import on %s",
    async (action) => {
      const { root, storage, records, otherHost } = await setup();
      const store = new ObjectAgentHomeStore(root, storage, records, undefined, {
        maxBytes: 8,
        maxFiles: 10,
      });
      await expect(store.writeFile("bot-1", "file", "too large", context)).rejects.toThrow(
        WorkspaceTooLargeError,
      );
      const worker = await otherHost();
      await worker.commit("bot-1", await staged({ file: "new" }), context);
      if (action === "sweep") {
        expect(await store.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(1);
        await expect(stat(store.pathFor("bot-1"))).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(await exported(store, "bot-1")).toEqual({ file: "new" });
      const homes = path.join(root, "homes");
      const rejected = (await readdir(homes)).find((name) => name.startsWith(".recovery-"))!;
      expect(await readFile(path.join(homes, rejected, "bot-1/file"), "utf8")).toBe("too large");
      await store.writeFile("bot-1", "file", "fits", context);
      expect(await worker.readFile("bot-1", "file", context)).toBe("fits");
      const later = Date.now() + 20 * 60_000;
      await store.evictIdleCaches(later, { space: { blocks: 100, bavail: 50 } });
      expect(await readdir(homes)).toContain(rejected);
      if (action === "switch to local") {
        const local = new LocalAgentHomeStore(root);
        await sweepHomeCache(local, Date.now() + 2 * 60 * 60_000);
        expect(await local.readFile("bot-1", "file", context)).toBe("fits");
      } else {
        await store.evictIdleCaches(later, { space: { blocks: 100, bavail: 10 } });
      }
      expect(await readdir(homes)).not.toContain(rejected);
    },
  );

  it("never archives a downloaded checkpoint as a rejected edit after metadata failure", async () => {
    const { root, storage, records, otherHost } = await setup();
    const limits = { maxBytes: 8, maxFiles: 10 };
    class FailedDownload extends ObjectAgentHomeStore {
      protected override async markDownloaded() {
        throw new Error("metadata unavailable");
      }
    }
    const store = new FailedDownload(root, storage, records, undefined, limits);
    await expect(store.writeFile("bot-1", "file", "too large", context)).rejects.toThrow(
      WorkspaceTooLargeError,
    );
    const worker = await otherHost();
    await worker.commit("bot-1", await staged({ file: "new" }), context);
    await expect(store.hydrate("bot-1")).rejects.toThrow("metadata unavailable");
    const restarted = new ObjectAgentHomeStore(root, storage, records, undefined, limits);
    expect(await exported(restarted, "bot-1")).toEqual({ file: "new" });
    expect(await worker.earlierVersions("bot-1")).toEqual([]);
  });

  it("keeps the original file and revision when staging a replacement fails", async () => {
    const { root, store } = await setup();
    await store.commit("bot-1", await staged({ file: "original" }), context);
    await store.hydrate("bot-1");
    const marker = path.join(root, "home-revisions/bot-1.txt");
    const before = await readFile(marker, "utf8");
    const staging = await store.createStaging();
    await writeFile(path.join(staging.path, "edit"), "occupied");
    vi.spyOn(store, "createStaging").mockResolvedValueOnce(staging);
    await expect(store.writeFile("bot-1", "file", "replacement", context)).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(await readFile(marker, "utf8")).toBe(before);
    expect(await store.readFile("bot-1", "file", context)).toBe("original");
  });

  it("leaves existing bytes intact if the edit marker cannot be allocated", async () => {
    const { root, storage, records, store } = await setup();
    await store.commit("bot-1", await staged({ file: "original" }), context);
    await store.hydrate("bot-1");
    class FullDisk extends ObjectAgentHomeStore {
      protected override async writeRevision(): Promise<string> {
        throw Object.assign(new Error("full disk"), { code: "ENOSPC" });
      }
    }
    const full = new FullDisk(root, storage, records);
    await expect(full.writeFile("bot-1", "file", "edited", context)).rejects.toMatchObject({
      code: "ENOSPC",
    });
    await expect(full.writeFile("bot-1", "new", "edited", context)).rejects.toMatchObject({
      code: "ENOSPC",
    });
    expect(await readdir(store.pathFor("bot-1"))).toEqual(["file"]);
    expect(await readFile(path.join(store.pathFor("bot-1"), "file"), "utf8")).toBe("original");
  });

  it.each([false, true])(
    "retries an idle failed import before eviction (existing save %s)",
    async (existing) => {
      const { store, storage, root, records, otherHost } = await setup();
      if (existing) await store.commit("bot-1", await staged({ file: "original" }), context);
      vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
      await expect(store.writeFile("bot-1", "file", "edited", context)).rejects.toThrow("offline");
      const restarted = new ObjectAgentHomeStore(root, storage, records);
      const old = new Date(0);
      await utimes(path.join(root, "home-revisions", "bot-1.txt"), old, old);
      expect(await restarted.evictIdleCaches()).toBe(1);
      expect(await (await otherHost()).readFile("bot-1", "file", context)).toBe("edited");
    },
  );

  it("drops an obsolete pending import after retention and recreation on another host", async () => {
    const { store, rows, storage, otherHost } = await setup();
    await store.commit("bot-1", await staged({ file: "original" }), context);
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
    await expect(store.writeFile("bot-1", "file", "edit", context)).rejects.toThrow("offline");
    Object.assign(rows[0]!, {
      homeStorageId: null,
      homeStorageKey: null,
      homeStorageRevision: null,
    });
    const worker = await otherHost();
    await worker.commit("bot-1", await staged({ file: "fresh" }), context);
    expect(await store.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(1);
    expect(await store.readFile("bot-1", "file", context)).toBe("fresh");
    expect(await worker.earlierVersions("bot-1")).toHaveLength(0);
  });

  it("cancels export recovery before publishing history and preserves the pending import", async () => {
    const { store, storage, otherHost } = await setup();
    const put = storage.put.bind(storage);
    const uploads = vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("offline"));
    await expect(store.writeFile("bot-1", "file", "edit", context)).rejects.toThrow("offline");
    const worker = await otherHost();
    await worker.commit("bot-1", await staged({ file: "checkpoint" }), context);
    const controller = new AbortController();
    uploads.mockImplementationOnce(async (...args) => {
      await put(...args);
      controller.abort();
    });
    await expect(
      store.exportHome("bot-1", { ...context, signal: controller.signal }).next(),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(await worker.earlierVersions("bot-1")).toHaveLength(0);
    expect(await store.readFile("bot-1", "file", context)).toBe("checkpoint");
    expect(await worker.earlierVersions("bot-1")).toHaveLength(1);
  });

  it.each(["sweep", "read", "no restore"])(
    "accepts a newer save or restored base after pruning a confirmed edit (%s)",
    async (action) => {
      const { store, otherHost, rows, versions } = await setup();
      const base = await store.commit("bot-1", await staged({ file: "original" }), context);
      await store.writeFile("bot-1", "file", "changed", context);
      const other = await otherHost();
      const proposal = rows[0]!.homeStorageRevision;
      // Yesterday's first version stays restorable while the next save is pruned.
      const yesterday = new Date(Date.now() - 24 * 60 * 60_000);
      yesterday.setUTCHours(12, 0, 0, 0);
      versions[0]!.savedAt = yesterday;
      versions[1]!.savedAt = new Date(yesterday.getTime() + 1000);
      for (const content of ["second", "third"]) {
        await other.commit("bot-1", await staged({ file: content }), context);
      }
      expect(versions.some((v) => v.revision === proposal)).toBe(false);
      if (action === "no restore") {
        expect(await store.readFile("bot-1", "file", context)).toBe("third");
        return;
      }
      await other.restoreVersion("bot-1", base);
      if (action === "sweep")
        expect(await store.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(1);
      expect(await store.readFile("bot-1", "file", context)).toBe("original");
      expect(rows[0]!.homeStorageRevision).toBe(base);
    },
  );

  it.each(["archive", "block"])(
    "reads the new backup if the old %s is pruned during download",
    async (part) => {
      const { root, store, storage, records, versions, otherHost } = await setup();
      const writer =
        part === "block"
          ? new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true, "true")
          : store;
      await writer.commit("bot-1", await staged({ file: "baseline" }), context);
      await writer.commit("bot-1", await staged({ file: "old" }), context);
      versions[0]!.savedAt = new Date(Date.UTC(2020, 0, 1));
      versions[1]!.savedAt = new Date(Date.UTC(2020, 0, 1, 1));
      const get = storage.get.bind(storage);
      const download = vi.spyOn(storage, "get");
      if (part === "block") download.mockImplementationOnce(get); // read the manifest
      let removed: string | undefined;
      download.mockImplementationOnce(async function* (key) {
        for (const file of ["next", "current"])
          await writer.commit("bot-1", await staged({ file }), context);
        if (part === "block") await writer.sweep(Date.now() + 48 * 3600000);
        if (!storage.objects.has(key)) removed = key;
        yield* get(key);
      });
      const reader = await otherHost();
      expect(await reader.readFile("bot-1", "file", context)).toBe("current");
      expect(removed?.includes("/blocks/")).toBe(part === "block");
    },
  );

  it("leaves the current backup selected when an earlier index has a missing or truncated payload", async () => {
    const { root, store, storage, records, rows } = await setup();
    const writer = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      "true",
    );
    const earlier = await writer.commit("bot-1", await staged({ file: "old" }), context);
    const block = [...storage.objects.keys()].find((key) => key.includes("/blocks/"))!;
    const payload = storage.objects.get(block)!;
    const current = await store.commit("bot-1", await staged({ file: "new" }), context);
    storage.objects.delete(block);

    await expect(store.restoreVersion("bot-1", earlier)).rejects.toThrow(HomeVersionNotFoundError);
    expect(rows[0]!.homeStorageRevision).toBe(current);
    storage.objects.set(block, { ...payload, bytes: payload.bytes.subarray(0, -1) });
    await expect(store.restoreVersion("bot-1", earlier)).rejects.toThrow(HomeVersionNotFoundError);
    expect(rows[0]!.homeStorageRevision).toBe(current);
    storage.objects.set(block, payload);
    await store.restoreVersion("bot-1", earlier);
    expect(rows[0]!.homeStorageRevision).toBe(earlier);
  });

  it("restores an earlier version, keeping the one it replaces restorable", async () => {
    const { store, rows, otherHost } = await setup();
    const first = await store.commit("bot-1", await staged({ "a.txt": "good" }), context);
    const damaged = await store.commit("bot-1", await staged({ "b.txt": "empty" }), context);
    expect(await exported(store, "bot-1")).toEqual({ "b.txt": "empty" });
    rows[0]!.state = "suspended";
    rows[0]!.providerRef = "machine-1";

    await store.restoreVersion("bot-1", first);

    expect(rows[0]).toMatchObject({
      homeStorageRevision: first,
      homeRevision: first,
      restorePending: true,
    });
    expect(await exported(await otherHost(), "bot-1")).toEqual({ "a.txt": "good" });
    // The copy cached here held the damaged revision; it is downloaded again.
    expect(await exported(store, "bot-1")).toEqual({ "a.txt": "good" });
    expect((await store.earlierVersions("bot-1")).map((version) => version.revision)).toEqual([
      damaged,
    ]);

    await store.restoreVersion("bot-1", damaged);
    expect(rows[0]!.homeStorageRevision).toBe(damaged);
  });

  it("refuses to restore while the computer runs, or a version no longer kept", async () => {
    const { store, storage, rows } = await setup();
    const first = await store.commit("bot-1", await staged({ "a.txt": "good" }), context);
    const second = await store.commit("bot-1", await staged({ "a.txt": "newer" }), context);
    rows[0]!.state = "running";
    await expect(store.restoreVersion("bot-1", first)).rejects.toThrow(HomeRestoreRunningError);

    rows[0]!.state = "stopped";
    await expect(store.restoreVersion("bot-1", "rev-unknown")).rejects.toThrow(
      HomeVersionNotFoundError,
    );
    // A version whose object is gone is neither listed nor restored.
    storage.objects.delete(`homes/${rows[0]!.homeStorageId}/${first}`);
    expect(await store.earlierVersions("bot-1")).toEqual([]);
    await expect(store.restoreVersion("bot-1", first)).rejects.toThrow(HomeVersionNotFoundError);
    expect(rows[0]!.homeStorageRevision).toBe(second);
  });

  it("saves the cached copy a Docker computer changed in place", async () => {
    const { store, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "booted" }), context);
    await store.hydrate("bot-1");
    await writeFile(path.join(store.pathFor("bot-1"), "a.txt"), "edited by the computer");
    await store.revise("bot-1");
    expect(await (await otherHost()).readFile("bot-1", "a.txt", context)).toBe(
      "edited by the computer",
    );
  });

  it("refuses to save a stale cache over a newer stored revision", async () => {
    const { store, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "first" }), context);
    await (await otherHost()).commit("bot-1", await staged({ "a.txt": "newer" }), context);
    await expect(store.revise("bot-1")).rejects.toThrow(/older than its stored revision/);
  });

  it("fails closed when a stored object is modified", async () => {
    const { store, storage, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "original" }), context);
    const object = [...storage.objects.values()][0]!;
    object.bytes[object.bytes.length - 20]! ^= 1;

    const other = await otherHost();
    await expect(other.readFile("bot-1", "a.txt", context)).rejects.toThrow(ContentDecryptionError);
  });

  it("rejects another home's object, or an older revision, moved into place", async () => {
    const { store, storage, rows, otherHost } = await setup(["bot-1", "bot-2"]);
    await store.commit("bot-1", await staged({ "a.txt": "bot one" }), context);
    const older = [...storage.objects.values()][0]!.bytes;
    await store.commit("bot-1", await staged({ "a.txt": "bot one, later" }), context);
    await store.commit("bot-2", await staged({ "a.txt": "bot two" }), context);
    const keyOf = (index: number) =>
      `homes/${rows[index]!.homeStorageId}/${rows[index]!.homeStorageRevision}`;

    // Another home's object under this home's key: a different data key.
    storage.objects.set(keyOf(1), { ...storage.objects.get(keyOf(0))! });
    await expect((await otherHost()).readFile("bot-2", "a.txt", context)).rejects.toThrow(
      ContentDecryptionError,
    );
    // This home's older revision under its current key: bound to its own revision.
    storage.objects.set(keyOf(0), { bytes: older, lastModified: new Date() });
    await expect((await otherHost()).readFile("bot-1", "a.txt", context)).rejects.toThrow(
      ContentDecryptionError,
    );
  });

  it("cannot unwrap a home key copied to another computer", async () => {
    const { store, rows, records } = await setup(["bot-1", "bot-2"]);
    await store.commit("bot-1", await staged({ "a.txt": "x" }), context);
    Object.assign(rows[1]!, {
      homeStorageId: rows[0]!.homeStorageId,
      homeStorageKey: rows[0]!.homeStorageKey,
      homeStorageRevision: rows[0]!.homeStorageRevision,
    });
    rows[0]!.homeStorageId = "moved-away";
    await expect(records.load("bot-2")).rejects.toThrow(ContentDecryptionError);
  });

  it("deletes the objects of a deleted computer, and stale revisions, when sweeping", async () => {
    const { store, storage, rows, versions, records } = await setup(["bot-1", "bot-2"]);
    await store.commit("bot-1", await staged({ "a.txt": "keep" }), context);
    await store.commit("bot-2", await staged({ "a.txt": "delete" }), context);
    const kept = `homes/${rows[0]!.homeStorageId}/${rows[0]!.homeStorageRevision}`;
    // An earlier version, older than a crashed save's leftovers, is kept as long as its row is.
    const earlier = `homes/${rows[0]!.homeStorageId}/rev-earlier`;
    storage.objects.set(earlier, { bytes: Buffer.from("x"), lastModified: new Date(0) });
    versions.push({
      id: "version-earlier",
      computerId: rows[0]!.id,
      storageId: rows[0]!.homeStorageId!,
      revision: "rev-earlier",
      savedAt: new Date(0),
    });
    const crashed = `homes/${rows[0]!.homeStorageId}/rev-crashed`;
    storage.objects.set(crashed, { bytes: Buffer.from("x"), lastModified: new Date(0) });
    const inProgress = `homes/${rows[0]!.homeStorageId}/rev-in-progress`;
    storage.objects.set(inProgress, { bytes: Buffer.from("x"), lastModified: new Date() });
    // Deleting the bot deletes its computer row, and with it the wrapped data key.
    const deleted = `homes/${rows[1]!.homeStorageId}/${rows[1]!.homeStorageRevision}`;
    const deletedSize = storage.objects.get(deleted)!.bytes.length;
    rows.splice(1, 1);

    // A long-running save publishes its revision after the first reference scan.
    const published = `homes/${rows[0]!.homeStorageId}/rev-published`;
    storage.objects.set(published, { bytes: Buffer.from("saved"), lastModified: new Date(0) });
    const revisions = records.revisions.bind(records);
    vi.spyOn(records, "revisions").mockImplementationOnce(async (ids) => {
      const snapshot = await revisions(ids);
      rows[0]!.homeStorageRevision = "rev-published";
      return snapshot;
    });
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      expect(await store.sweep()).toBe(2);
      expect(sink.events.find((event) => event.message === "home.storage.inventory")).toMatchObject(
        {
          objects: 6,
          retainedBytes: storage.objects.get(kept)!.bytes.length + 1 + 5,
          pendingBytes: 1,
          removableBytes: deletedSize + 1,
          unknownSizes: 0,
          removableObjects: 2,
        },
      );
    } finally {
      installLogger(previous);
    }
    expect([...storage.objects.keys()].sort()).toEqual(
      [kept, earlier, inProgress, published].sort(),
    );
  });

  it("removes folders from the stored copy, so another host never gets them back", async () => {
    const { store, otherHost, storage } = await setup(["team-1"]);
    await store.commit(
      "team-1",
      await staged({
        "bots/gone/notes.txt": "deleted bot",
        "bots/kept/notes.txt": "other bot",
        ".browser-profiles/chromium-bot-gone/Cookies": "session",
        "shared/plan.txt": "shared",
      }),
      context,
    );

    await expect(store.removeFolders("team-1", "bots", ["gone", "missing"])).resolves.toBe(true);
    await store.removeFolders("team-1", ".browser-profiles", ["chromium-bot-gone"]);
    const downloads = vi.spyOn(storage, "get");
    await expect(store.removeFolders("team-1", "bots", ["gone"])).resolves.toBe(false);
    await expect(
      store.removeFolders("team-1", ".browser-profiles", ["chromium-bot-gone"]),
    ).resolves.toBe(false);
    expect(downloads).not.toHaveBeenCalled();

    expect(await exported(await otherHost(), "team-1")).toEqual({
      "bots/kept/notes.txt": "other bot",
      "shared/plan.txt": "shared",
    });
  });

  it("keeps a home in use until folder removal has been saved", async () => {
    const { store, otherHost } = await setup(["team"]);
    await store.commit("team", await staged({ "bots/gone/file": "old", kept: "yes" }), context);
    const hydrate = store.hydrate.bind(store);
    store.hydrate = async (...args) => {
      await hydrate(...args);
      expect(await store.evictCache("team")).toBe(false);
    };
    expect(await store.removeFolders("team", "bots", ["gone"])).toBe(true);
    expect(await exported(await otherHost(), "team")).toEqual({ kept: "yes" });
  });

  it("removes folders from a remote computer's copy saved elsewhere during removal", async () => {
    const { store, otherHost } = await setup(["team-1"]);
    await store.commit("team-1", await staged({ "bots/gone/notes.txt": "deleted bot" }), context);
    const worker = await otherHost();
    const hydrate = store.hydrate.bind(store);
    let saved = false;
    store.hydrate = async (...args) => {
      await hydrate(...args);
      if (saved) return;
      saved = true;
      await worker.commit(
        "team-1",
        await staged({ "bots/gone/notes.txt": "deleted bot", "shared/plan.txt": "new work" }),
        context,
      );
    };

    await expect(store.removeFolders("team-1", "bots", ["gone"])).resolves.toBe(true);

    expect(await exported(await otherHost(), "team-1")).toEqual({ "shared/plan.txt": "new work" });
  });

  it("never replaces a Docker computer's copy saved elsewhere during removal", async () => {
    const { store, rows, otherHost } = await setup(["team-1"]);
    rows[0]!.kind = "docker";
    await store.commit("team-1", await staged({ "bots/gone/notes.txt": "deleted bot" }), context);
    const worker = await otherHost();
    const hydrate = store.hydrate.bind(store);
    store.hydrate = async (...args) => {
      await hydrate(...args);
      await worker.commit("team-1", await staged({ "shared/plan.txt": "new work" }), context);
    };

    await expect(store.removeFolders("team-1", "bots", ["gone"])).rejects.toThrow(
      "The cached home is older than its stored revision",
    );
  });

  it("retries deletion when a concurrent save packed the folder before removal", async () => {
    const { root, store, storage, otherHost } = await setup(["team"]);
    await store.commit("team", await staged({ "bots/gone/file": "old" }), context);
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      await put(...args);
      await new LocalAgentHomeStore(root).removeFolders("team", "bots", ["gone"]);
    });
    await store.writeFile("team", "kept", "edited", context);
    await store.removeFolders("team", "bots", ["gone"]);
    expect(await exported(await otherHost(), "team")).toEqual({ kept: "edited" });
  });

  it("skips absent folders when an unrelated pending edit exceeds the save limit", async () => {
    const { root, storage, records, store } = await setup(["team"]);
    await store.commit("team", await staged({ "bots/kept/file": "old" }), context);
    const limited = new ObjectAgentHomeStore(root, storage, records, undefined, {
      maxBytes: 8,
      maxFiles: 10,
    });
    await expect(limited.writeFile("team", "notes", "too large", context)).rejects.toEqual(
      new WorkspaceTooLargeError("bytes"),
    );
    expect(await limited.removeFolders("team", "bots", ["gone"])).toBe(false);
    expect(await limited.readFile("team", "notes", context)).toBe("too large");
  });

  it.each(["bots/gone/file", "bots/gone"])(
    "publishes a retried removal of %s together with a pending edit",
    async (target) => {
      const { store, storage, otherHost } = await setup(["team"]);
      await store.commit("team", await staged({ [target]: "old", kept: "original" }), context);
      const offline = new Error("offline");
      vi.spyOn(storage, "put").mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
      await expect(store.writeFile("team", "kept", "edited", context)).rejects.toThrow("offline");
      await expect(store.removeFolders("team", "bots", ["gone"])).rejects.toThrow("offline");
      await store.removeFolders("team", "bots", ["gone"]);
      expect(await exported(await otherHost(), "team")).toEqual({ kept: "edited" });
    },
  );

  it("checks the marker under the shared lock before rolling back a folder deletion", async () => {
    const { store, storage, root, records } = await setup(["team"]);
    await store.commit("team", await staged({ "bots/gone/file": "old" }), context);
    const other = new ObjectAgentHomeStore(root, storage, records);
    const lock = records.withCacheLock.bind(records);
    vi.spyOn(storage, "put")
      .mockImplementationOnce(async () => {
        records.withCacheLock = async (key, work) => {
          records.withCacheLock = lock;
          await expect(other.writeFile("team", "notes", "edited", context)).rejects.toThrow(
            "offline",
          );
          return lock(key, work);
        };
        throw new Error("folder save failed");
      })
      .mockRejectedValueOnce(new Error("offline"));
    await expect(store.removeFolders("team", "bots", ["gone"])).rejects.toThrow(
      "folder save failed",
    );
    expect(await store.readFile("team", "notes", context)).toBe("edited");
  });

  it("leaves the folders to a retry when the stored copy cannot be saved", async () => {
    const { store, storage, otherHost } = await setup(["team-1"]);
    await store.commit("team-1", await staged({ "bots/gone/notes.txt": "deleted bot" }), context);
    const put = storage.put.bind(storage);
    storage.put = async () => {
      throw new Error("bucket unavailable");
    };

    await expect(store.removeFolders("team-1", "bots", ["gone"])).rejects.toThrow(
      "bucket unavailable",
    );
    storage.put = put;
    await expect(store.removeFolders("team-1", "bots", ["gone"])).resolves.toBe(true);

    expect(await exported(await otherHost(), "team-1")).toEqual({});
  });

  it.each([true, false])(
    "keeps folder removal's live cache after a lost reply (committed: %s)",
    async (committed) => {
      const { root, store, storage, records, otherHost } = await setup(["team-1"]);
      await store.commit("team-1", await staged({ "bots/gone/work.txt": "old" }), context);
      const advance = records.advance.bind(records);
      const load = records.load.bind(records);
      let unavailable = false;
      records.load = async (key) => {
        if (unavailable) throw new Error("database unavailable");
        return load(key);
      };
      records.advance = async (...args) => {
        if (committed) await advance(...args);
        else await args[4]?.writeProposal();
        unavailable = true;
        throw new Error("connection terminated");
      };
      await expect(store.removeFolders("team-1", "bots", ["gone"])).rejects.toThrow(
        "connection terminated",
      );
      await writeFile(path.join(store.pathFor("team-1"), "recent.txt"), "local work");
      unavailable = false;
      records.advance = advance;
      const restarted = new ObjectAgentHomeStore(root, storage, records);
      await restarted.removeFolders("team-1", "bots", ["gone"]);
      expect(await readFile(path.join(store.pathFor("team-1"), "recent.txt"), "utf8")).toBe(
        "local work",
      );
      await restarted.revise("team-1");
      expect(await exported(await otherHost(), "team-1")).toEqual({ "recent.txt": "local work" });
    },
  );

  it("finishes removing folders when the computer is deleted during the save", async () => {
    const { store, rows, records } = await setup(["team-1"]);
    await store.commit("team-1", await staged({ "bots/gone/notes.txt": "deleted bot" }), context);
    const create = records.create.bind(records);
    records.create = async (homeKey) => {
      rows.splice(0, 1);
      return create(homeKey);
    };

    await expect(store.removeFolders("team-1", "bots", ["gone"])).resolves.toBe(true);
  });

  it("keeps the rest of a home never stored when its first save fails", async () => {
    const { store, storage } = await setup(["team-1"]);
    await mkdir(path.join(store.pathFor("team-1"), "bots/gone"), { recursive: true });
    await mkdir(path.join(store.pathFor("team-1"), "bots/kept"), { recursive: true });
    await writeFile(path.join(store.pathFor("team-1"), "bots/kept/work.txt"), "other bot");
    storage.put = async () => {
      throw new Error("bucket unavailable");
    };

    await expect(store.removeFolders("team-1", "bots", ["gone"])).rejects.toThrow(
      "bucket unavailable",
    );

    await expect(readdir(path.join(store.pathFor("team-1"), "bots"))).resolves.toEqual(["kept"]);
  });

  it("removes a deleted home's cache, previous copy and revision marker", async () => {
    const { root, store } = await setup(["team-1", "team-2"]);
    await store.commit("team-1", await staged({ "a.txt": "gone" }), context);
    await store.commit("team-2", await staged({ "a.txt": "kept" }), context);
    await store.hydrate("team-1");
    await store.hydrate("team-2");
    await mkdir(`${store.pathFor("team-1")}.previous`, { recursive: true });
    await writeFile(path.join(`${store.pathFor("team-1")}.previous`, "a.txt"), "gone");

    await store.remove("team-1");
    await store.remove("team-1");

    await expect(readdir(path.join(root, "homes"))).resolves.toEqual(["team-2"]);
    await expect(readdir(path.join(root, "home-revisions"))).resolves.toEqual(["team-2.txt"]);
  });

  it("deletes nothing when the database knows none of the stored homes", async () => {
    const { store, storage, rows } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "keep" }), context);
    rows.splice(0);
    expect(await store.sweep()).toBe(0);
    expect(storage.objects.size).toBe(1);
  });

  it("migrates local homes once, verifies them and keeps the local copy", async () => {
    const { root, store, storage, otherHost } = await setup(["bot-1", "bot-2"]);
    const plain = new LocalAgentHomeStore(root);
    await plain.commit("bot-1", await staged({ "a.txt": "local one" }), context);
    await plain.commit("bot-2", await staged({ "b.txt": "local two" }), context);
    await plain.commit("orphan", await staged({ "c.txt": "no computer" }), context);
    expect(await store.localHomes()).toEqual(["bot-1", "bot-2", "orphan"]);

    expect(await store.migrateLocal("bot-1", { dryRun: true })).toBe("would-upload");
    expect(storage.objects.size).toBe(0);
    const first = await Promise.all(
      (await store.localHomes()).map((key) => store.migrateLocal(key)),
    );
    expect(first).toEqual(["uploaded", "uploaded", "no-computer"]);
    const second = await Promise.all(
      (await store.localHomes()).map((key) => store.migrateLocal(key)),
    );
    expect(second).toEqual(["stored", "stored", "no-computer"]);

    expect(storage.objects.size).toBe(2);
    expect(await readFile(path.join(root, "homes/bot-1/a.txt"), "utf8")).toBe("local one");
    expect(await exported(await otherHost(), "bot-2")).toEqual({ "b.txt": "local two" });
  });

  it("verifies and uploads local edits when returning to object mode", async () => {
    const { root, store, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "old" }), context);
    const local = new LocalAgentHomeStore(root);
    await local.writeFile("bot-1", "a.txt", "local edit", context);

    expect(await store.migrateLocal("bot-1", { replaceStored: true })).toBe("uploaded");
    expect(await exported(await otherHost(), "bot-1")).toEqual({ "a.txt": "local edit" });
  });

  it("records a migrated home only after its upload verifies", async () => {
    const { root, storage, records, rows } = await setup();
    await new LocalAgentHomeStore(root).commit("bot-1", await staged({ "a.txt": "x" }), context);
    const corrupting = Object.assign(Object.create(storage) as MemoryObjectStorage, {
      async *get(key: string) {
        const bytes = Buffer.from(storage.objects.get(key)!.bytes);
        bytes[bytes.length - 20]! ^= 1;
        yield bytes;
      },
    });

    await expect(
      new ObjectAgentHomeStore(root, corrupting, records).migrateLocal("bot-1"),
    ).rejects.toThrow(ContentDecryptionError);
    expect(rows[0]!.homeStorageRevision).toBeNull();
    expect(storage.objects.size).toBe(0);

    const store = new ObjectAgentHomeStore(root, storage, records);
    expect(await store.migrateLocal("bot-1")).toBe("uploaded");
    expect(await store.migrateLocal("bot-1")).toBe("stored");
  });

  it("keeps using a home's local copy until it is first saved", async () => {
    const { root, store, storage } = await setup();
    await new LocalAgentHomeStore(root).commit(
      "bot-1",
      await staged({ "a.txt": "local" }),
      context,
    );
    expect(await store.readFile("bot-1", "a.txt", context)).toBe("local");
    expect(storage.objects.size).toBe(0);
  });
});

describe("object-backed Kubernetes workspaces", () => {
  it("restores a replacement from object storage when its local cache was lost", async () => {
    const { store, otherHost } = await setup();
    await store.commit("bot-1", await staged({ "saved.txt": "stored bytes" }), context);
    const restored: PortableFile[] = [];
    const sandbox = {
      describe: () => ({ capabilities: { persistentHome: true } }),
      hasMountedHome: async () => true,
      importWorkspace: async (_computer: unknown, files: AsyncIterable<PortableFile>) => {
        for await (const file of files) restored.push(file);
      },
      exportWorkspace: async function* () {
        yield { path: "new.txt", content: Buffer.from("new bytes") };
      },
    } as unknown as SandboxProvider;
    const computer = {
      id: "replacement",
      botId: "bot-1",
      providerRef: "replacement",
      kind: "kubernetes" as const,
    };
    const freshCache = await otherHost();
    await restoreComputerWorkspace(freshCache, sandbox, "bot-1", computer, context);
    expect(restored.map((file) => [file.path, Buffer.from(file.content).toString()])).toEqual([
      ["saved.txt", "stored bytes"],
    ]);
    await checkpointComputerWorkspace(freshCache, sandbox, "bot-1", computer, context);
    expect(await (await otherHost()).readFile("bot-1", "new.txt", context)).toBe("new bytes");
  });
});

describe("createAgentHomeStore", () => {
  it("keeps homes on local disk when object storage is not configured", async () => {
    const store = createAgentHomeStore("/tmp/unused", {} as PrismaClient, {});
    expect(store).toBeInstanceOf(LocalAgentHomeStore);
    expect(store).not.toBeInstanceOf(ObjectAgentHomeStore);
  });

  it("hands the configured save limits to the home store", () => {
    expect(createAgentHomeStore("/tmp/unused", {} as PrismaClient, {}).saveLimits).toEqual({
      maxBytes: 5 * 1024 ** 3,
      maxFiles: 1_000_000,
    });
    const store = createAgentHomeStore("/tmp/unused", {} as PrismaClient, {
      WORKSPACE_SAVE_MAX_GB: "20",
    });
    expect(store.saveLimits?.maxBytes).toBe(20 * 1024 ** 3);
    expect(() =>
      createAgentHomeStore("/tmp/unused", {} as PrismaClient, { WORKSPACE_SAVE_MAX_GB: "0" }),
    ).toThrow("WORKSPACE_SAVE_MAX_GB");
  });

  it("keeps homes on local disk when HOME_STORAGE is local, even with object storage set", () => {
    const store = createAgentHomeStore("/tmp/unused", {} as PrismaClient, {
      HOME_STORAGE: "local",
      OBJECT_STORAGE_BUCKET: "b",
      OBJECT_STORAGE_ACCESS_KEY_ID: "id",
      OBJECT_STORAGE_SECRET_ACCESS_KEY: "secret",
    });
    expect(store).not.toBeInstanceOf(ObjectAgentHomeStore);
    expect(() =>
      createAgentHomeStore("/tmp/unused", {} as PrismaClient, { HOME_STORAGE: "bucket" }),
    ).toThrow("HOME_STORAGE");
  });

  it("refuses object storage without content keys", () => {
    expect(() =>
      createAgentHomeStore("/tmp/unused", {} as PrismaClient, {
        OBJECT_STORAGE_BUCKET: "b",
        OBJECT_STORAGE_ACCESS_KEY_ID: "id",
        OBJECT_STORAGE_SECRET_ACCESS_KEY: "secret",
      }),
    ).toThrow(/content encryption keys/);
  });
});

describe("the local cache of object-backed homes", () => {
  const boatComputer = {
    id: "computer-1",
    botId: "bot-1",
    providerRef: "sb-1",
    kind: "boat" as const,
  };

  /** A remote computer whose export yields `files`, read lazily. */
  function remoteSandbox(files: () => AsyncIterable<PortableFile | StreamedPortableFile>) {
    const restored: string[] = [];
    const sandbox = {
      describe: () => ({ capabilities: {} }),
      importWorkspace: async (_computer: unknown, imported: AsyncIterable<PortableFile>) => {
        for await (const file of imported) restored.push(file.path);
      },
      exportWorkspace: files,
    } as unknown as SandboxProvider;
    return { sandbox, restored };
  }

  it("streams a measured large export and preserves its revision on a short body or changed generation", async () => {
    const { root, storage, records, rows, otherHost, prisma } = await setup();
    const limits = { maxBytes: 100 * 1024 ** 3, maxFiles: 1000000 };
    const writer = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      limits,
      true,
      "true",
    );
    const payload = Buffer.alloc(1024 ** 2 + 7, 65);
    let size = payload.length;
    const { sandbox } = remoteSandbox(async function* () {
      yield {
        path: "dir/tool",
        size,
        executable: true,
        body: (async function* () {
          yield payload.subarray(0, 17);
          yield payload.subarray(17);
        })(),
      };
      yield { path: "dir/marker", content: Buffer.from("done") };
    });
    const full = sandbox.exportWorkspace;
    sandbox.exportWorkspace = async function* (ref, ctx, budget) {
      if (budget && budget.maxBytes < limits.maxBytes)
        throw new WorkspaceTooLargeError("bytes", { bytes: 13 * 1024 ** 3, files: 2 });
      yield* full(ref, ctx, budget);
    };
    const save = (onExported?: () => void) =>
      checkpointComputerWorkspace(writer, sandbox, "bot-1", boatComputer, context, {
        prisma: prisma as PrismaClient,
        computer: { ...boatComputer, scope: "bot", spaceId: "space-1" },
        onExported,
      });
    const revision = await save();
    expect(revision).toContain("-b1-");
    size++;
    await expect(save()).rejects.toThrow(/truncated/);
    size -= 2;
    await expect(save()).rejects.toThrow(/exceeds declared/);
    size++;
    payload.fill(66);
    expect(
      await save(() => {
        rows[0]!.screenGeneration = 42;
      }),
    ).toBeUndefined();
    payload.fill(65);
    expect(rows[0]!.homeStorageRevision).toBe(revision);
    const cold = await otherHost();
    const guest = await staged({});
    sandbox.importWorkspace = async (_ref, files) => {
      if (!(files instanceof RestoreFiles)) throw new Error("Missing packed restore");
      await unpackHome(files.archive(), guest);
    };
    await restoreComputerWorkspace(cold, sandbox, "bot-1", boatComputer, context);
    await expect(stat(cold.pathFor("bot-1"))).rejects.toMatchObject({ code: "ENOENT" });
    const dir = path.join(guest, "dir");
    expect((await readFile(path.join(dir, "tool"))).equals(payload)).toBe(true);
    expect((await stat(path.join(dir, "tool"))).mode & 0o100).toBeTruthy();
    expect(await readFile(path.join(dir, "marker"), "utf8")).toBe("done");
  });

  it("publishes verified logical file sizes without keeping paths or counting directories", async () => {
    const { root, storage, records, rows } = await setup();
    const store = new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true);
    const revision = await store.commit(
      "bot-1",
      await staged({ "folder/a": "abc", b: "é", empty: "" }),
      context,
    );
    expect(rows[0]).toMatchObject({
      homeStorageRevision: revision,
      homeInventory: {
        revision,
        files: 3,
        bytes: 5,
        largestFileBytes: 3,
        verifiedAt: expect.any(String),
      },
    });
  });

  /**
   * Stands in for a computer that names the parts of large files it sees proofs for, and sends the
   * rest. `copy` runs before each part, or small file, it does send.
   */
  function partialSandbox(files: Map<string, Buffer>, copy?: (name: string) => Promise<void>) {
    const { sandbox } = remoteSandbox(async function* () {});
    const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
    let copied: string[] = [];
    sandbox.exportWorkspace = async function* (_, _ctx, limits) {
      const plan = StoredFileExport.plans.get(limits!)!;
      const known = new Set<string>();
      for (let i = 0; i < plan.proofs.length; i += 32)
        known.add(plan.proofs.subarray(i, i + 32).toString("hex"));
      copied = [];
      const send = async (name: string) => {
        await copy?.(name);
        copied.push(name);
      };
      async function* parts(name: string, content: Buffer) {
        for (let i = 0; i < content.length; i += 8 * 1024 ** 2) {
          const part = content.subarray(i, i + 8 * 1024 ** 2);
          const hash = sha(part);
          if (known.has(sha(hash))) {
            yield plan.part(hash, part.length);
            continue;
          }
          await send(`${name}:${i / (8 * 1024 ** 2)}`);
          for (let at = 0; at < part.length; at += 1024 ** 2)
            yield part.subarray(at, at + 1024 ** 2);
        }
      }
      for (const [name, content] of files)
        if (content.length < 2 * 1024 ** 2) {
          await send(name);
          yield { path: name, content };
        }
      for (const [name, content] of files)
        if (content.length >= 2 * 1024 ** 2)
          yield {
            path: name,
            size: content.length,
            body: new PartedBody(parts(name, content), (part) => plan.read(part)),
          };
    };
    return { sandbox, copied: () => copied };
  }

  it("copies only the changed parts of large files and publishes nothing for an unchanged computer", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-10T12:00:00Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { root, storage, records, rows, otherHost, prisma } = await setup();
    const store = new ObjectAgentHomeStore(
      root,
      storage,
      records,
      undefined,
      undefined,
      true,
      "true",
    );
    const files = new Map([
      ["small", Buffer.from("a")],
      ["video", randomBytes(9 * 1024 ** 2)],
      ["dir/clip", randomBytes(2 * 1024 ** 2)],
    ]);
    const { sandbox, copied } = partialSandbox(files);
    const keep = new Set<string>();
    const save = (onExported?: () => void) =>
      checkpointComputerWorkspace(store, sandbox, "bot-1", boatComputer, context, {
        prisma: prisma as PrismaClient,
        computer: { ...boatComputer, scope: "bot", spaceId: "space-1" },
        onExported,
      });
    const restored = async () => {
      const reader = await otherHost();
      await reader.hydrate("bot-1");
      for (const [name, content] of files)
        expect((await readFile(path.join(reader.pathFor("bot-1"), name))).equals(content)).toBe(
          true,
        );
    };
    await save();
    expect(copied()).toEqual(["small", "video:0", "video:1", "dir/clip:0"]);
    const unchanged = await save();
    expect(copied()).toEqual(["small"]);
    const objects = storage.objects.size;
    expect(await save()).toBe(unchanged);
    expect(storage.objects.size).toBe(objects);
    await restored();

    files.set("small", Buffer.from("edited"));
    files.get("video")![8 * 1024 ** 2] = files.get("video")![8 * 1024 ** 2]! ^ 1;
    expect(await save()).not.toBe(unchanged);
    expect(copied()).toEqual(["small", "video:1"]);
    await restored();

    // A file changed since the day's baseline is still not copied again.
    files.set("small", Buffer.from("edited again"));
    await save();
    expect(copied()).toEqual(["small"]);
    await restored();
    const repeated = rows[0]!.homeStorageRevision;
    // Nor does an unchanged save copy, within storage, parts it has no use for.
    const puts = vi.spyOn(storage, "put");
    expect(await save()).toBe(repeated);
    expect(puts).not.toHaveBeenCalled();
    puts.mockRestore();

    // A lost part is no longer offered, so its file is copied again.
    const clip = [...storage.objects].find(([, { bytes }]) => {
      const size = bytes.length - 2 * 1024 ** 2;
      return size > 0 && size < 65536;
    })!;
    storage.objects.delete(clip[0]);
    await save();
    expect(copied()).toEqual(["small", "dir/clip:0"]);
    await restored();

    // A computer that restarted meanwhile is saved later instead.
    const current = rows[0]!.homeStorageRevision;
    expect(
      await save(() => {
        rows[0]!.screenGeneration = 42;
      }),
    ).toBeUndefined();
    expect(rows[0]!.homeStorageRevision).toBe(current);

    // A new day's baseline is built from the parts of the last save.
    vi.setSystemTime(new Date("2026-05-11T12:00:00Z"));
    for (const key of storage.objects.keys()) keep.add(key);
    await save();
    expect(copied()).toEqual(["small"]);
    await restored();
    await store.sweep(Date.now() + 48 * 3600000);
    await restored();

    // A damaged part is found when it is copied, and the save starts over from the computer.
    vi.setSystemTime(new Date("2026-05-12T12:00:00Z"));
    for (const [key, { bytes }] of storage.objects)
      if (!keep.has(key) && bytes.length > 1024 ** 2) bytes.fill(0);
    await save();
    expect(copied()).toEqual(["small", "video:0", "video:1", "dir/clip:0"]);
    await restored();
  });

  describe("a save interrupted while it streams", () => {
    const mib = 1024 ** 2;
    const start = new Date("2026-05-10T12:00:00Z");

    async function interruptible(names: string[]) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(start);
      const { root, storage, records, rows, otherHost, prisma } = await setup();
      const open = () =>
        new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true, "true");
      const files = new Map(names.map((name) => [name, Buffer.alloc(9 * mib, name)]));
      files.set("small", Buffer.from("a"));
      const put = storage.put.bind(storage);
      const kept = vi.spyOn(SaveProgress.prototype, "add");
      let sent = 0;
      storage.put = async (key, body) => {
        if (key.includes("/blocks/")) sent++;
        else if (stop?.at === "publish") stop.controller.abort();
        await put(key, body);
      };
      let stop: { at: string; controller: AbortController } | undefined;
      const { sandbox, copied } = partialSandbox(files, async (name) => {
        if (name === stop?.at) {
          // Parts still uploading when a save stops are lost, so let them finish.
          await vi.waitFor(() => expect(kept.mock.calls.length).toBe(sent), 5_000);
          stop.controller.abort();
        }
        stop?.controller.signal.throwIfAborted();
      });
      /** Saves, giving the computer up just before copying `at`, or publishing. */
      const save = async (at?: string) => {
        const controller = new AbortController();
        stop = at ? { at, controller } : undefined;
        const saving = checkpointComputerWorkspace(
          open(),
          sandbox,
          "bot-1",
          boatComputer,
          { ...context, signal: controller.signal },
          {
            prisma: prisma as PrismaClient,
            computer: { ...boatComputer, scope: "bot", spaceId: "space-1" },
          },
        );
        if (at) await expect(saving).rejects.toThrow();
        else expect(await saving).toBe(rows[0]!.homeStorageRevision);
        return copied();
      };
      const restored = async () => {
        const reader = await otherHost();
        await reader.hydrate("bot-1");
        for (const [name, content] of files)
          expect((await readFile(path.join(reader.pathFor("bot-1"), name))).equals(content)).toBe(
            true,
          );
      };
      const groups = () =>
        new Set(
          [...storage.objects.keys()].flatMap((key) => key.match(/blocks\/(rev-[^/]+)/)?.[1] ?? []),
        );
      const unfinished = () =>
        [...storage.objects.keys()].filter((key) => key.includes("/partial-"));
      return { storage, rows, files, kept, save, restored, groups, unfinished, open };
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("continues inside a file across interruptions and publishes one group of parts", async () => {
      const home = await interruptible(["a"]);
      home.files.set("film", Buffer.concat(["x", "y", "z"].map((c) => Buffer.alloc(8 * mib, c))));
      expect(await home.save("film:1")).toEqual(["small", "a:0", "a:1", "film:0"]);
      expect(await home.save("film:2")).toEqual(["small", "film:1"]);
      expect(home.unfinished()).toHaveLength(1);
      expect(home.rows[0]!.homeStorageRevision).toBeNull();
      expect(await home.save()).toEqual(["small", "film:2"]);
      expect(home.groups().size).toBe(1);
      expect(home.unfinished()).toEqual([]);
      await home.open().sweep(Date.now() + 48 * 3_600_000);
      await home.restored();
      // The next save builds on it as on any other.
      home.files.set("small", Buffer.from("edited"));
      expect(await home.save()).toEqual(["small"]);
      await home.restored();
    });

    it("keeps the published group when an unfinished edit is small beside it", async () => {
      const home = await interruptible(["a", "b", "c", "d", "e"]);
      await home.save();
      const [baseline] = home.groups();
      home.files.set("f", Buffer.alloc(9 * mib, "f"));
      home.files.set("g", Buffer.alloc(9 * mib, "g"));
      expect(await home.save("g:0")).toEqual(["small", "f:0", "f:1"]);
      expect(await home.save()).toEqual(["small", "g:0", "g:1"]);
      expect(home.rows[0]!.homeStorageRevision).toContain(`-b1-${baseline}`);
      await home.open().sweep(Date.now() + 48 * 3_600_000);
      await home.restored();
    });

    it("keeps earlier progress when a later attempt stops before using it", async () => {
      const home = await interruptible(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
      await home.save();
      // Sent before the parts already stored, so each attempt stops with only its own.
      const saved = [...home.files];
      home.files.clear();
      for (const name of ["0", "1", "2"]) home.files.set(name, Buffer.alloc(9 * mib, name));
      for (const [name, content] of saved) home.files.set(name, content);
      expect(await home.save("1:0")).toEqual(["small", "0:0", "0:1"]);
      expect(await home.save("2:0")).toEqual(["small", "1:0", "1:1"]);
      expect(await home.save()).toEqual(["small", "2:0", "2:1"]);
      await home.open().sweep(Date.now() + 48 * 3_600_000);
      await home.restored();
    });

    it("keeps progress when writing the index fails", async () => {
      const home = await interruptible(["a"]);
      const put = home.storage.put.bind(home.storage);
      vi.spyOn(home.storage, "put").mockImplementation(async (key, body) => {
        if (/\/rev-[^/]+$/.test(key)) throw new Error("Storage is unavailable");
        await put(key, body);
      });
      await expect(home.save()).rejects.toThrow(/unavailable/);
      vi.mocked(home.storage.put).mockRestore();
      expect(await home.save()).toEqual(["small"]);
      await home.restored();
    });

    it("finds what a worker that died had stored", async () => {
      const home = await interruptible(["a", "b", "c"]);
      const put = home.storage.put.bind(home.storage);
      let dead = false;
      let uploads = 0;
      vi.spyOn(home.storage, "put").mockImplementation(async (key, body) => {
        if (key.includes("/blocks/")) {
          // Parts upload together and only finished ones are recorded, so finish them in order.
          const earlier = uploads++;
          await vi.waitFor(
            () => expect(dead || home.kept.mock.calls.length === earlier).toBe(true),
            5_000,
          );
        }
        if (dead) throw new Error("The worker is gone");
        await put(key, body);
        if (key.includes("/blocks/")) vi.setSystemTime(Date.now() + 31_000);
        if (key.includes("/partial-")) dead = true;
      });
      await home.save("c:1");
      expect(home.unfinished()).toHaveLength(1);
      vi.mocked(home.storage.put).mockRestore();
      // It died right after its first record, which holds only what had finished by then.
      expect(await home.save()).toEqual(["small", "a:1", "b:0", "b:1", "c:0", "c:1"]);
      await home.restored();
    });

    it("copies again what is truncated or about to be swept", async () => {
      const home = await interruptible(["a", "b"]);
      await home.save("b:0");
      vi.setSystemTime(start.getTime() + 21 * 3_600_000);
      expect(await home.save("b:0")).toEqual(["small", "a:0", "a:1"]);
      for (const [key, part] of home.storage.objects)
        if (key.includes("/blocks/")) part.bytes = part.bytes.subarray(1);
      expect(await home.save()).toEqual(["small", "a:0", "a:1", "b:0", "b:1"]);
      await home.restored();
    });

    it("still keeps a new day's recovery point when nothing changed since", async () => {
      const home = await interruptible(["a", "b"]);
      await home.save();
      home.files.set("small", Buffer.from("edited"));
      await home.save();
      const yesterday = home.rows[0]!.homeStorageRevision;
      vi.setSystemTime(start.getTime() + 24 * 3_600_000);
      await home.save("publish");
      expect(home.unfinished()).toHaveLength(1);
      await home.save();
      expect(home.rows[0]!.homeStorageRevision).not.toBe(yesterday);
      await home.restored();
    });
  });

  it("refuses a part that is not stored or has another length", async () => {
    const hash = "a".repeat(64);
    const part = { id: randomUUID(), hash, bytes: 3, baseline: true };
    const owners = { own: "a", base: "a" };
    const stock = new StoredParts(new MemoryObjectStorage(), {} as never, owners, [part]);
    const plan = new StoredFileExport({ maxBytes: 1, maxFiles: 1 }, stock);
    expect(plan.part(hash, 3)).toMatchObject({ hash, length: 3 });
    expect(() => plan.part(hash, 2)).toThrow(/not stored/);
    expect(() => plan.part("b".repeat(64), 3)).toThrow(/not stored/);
  });

  it("skips comparison only for a known different export of the current revision", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { root, storage, records, otherHost } = await setup();
    const store = new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true);
    let value = "a";
    const { sandbox } = remoteSandbox(async function* () {
      yield { path: "notes", content: Buffer.from(value) };
    });
    const save = (host = store) =>
      checkpointComputerWorkspace(host, sandbox, "bot-1", boatComputer, context);
    await save();
    const downloads = vi.spyOn(storage, "get");
    const newWorker = new ObjectAgentHomeStore(root, storage, records, undefined, undefined, true);
    value = "longer";
    const changed = await save(newWorker);
    expect(downloads.mock.calls.map(([key]) => key.split("/").pop())).toEqual([changed]);
    downloads.mockClear();
    value = "edited";
    const edited = await save();
    expect(edited).not.toBe(changed);
    expect(downloads.mock.calls.map(([key]) => key.split("/").pop())).toEqual([changed, edited]);
    expect(await exported(await otherHost(), "bot-1")).toEqual({ notes: "edited" });
    value = "another host wrote this";
    const remote = await save(await otherHost());
    expect(await save()).toBe(remote);
  });

  it("saves a remote computer straight from its staged files and keeps no copy", async () => {
    const { root, store, otherHost } = await setup();
    const { sandbox } = remoteSandbox(async function* () {
      yield { path: "notes/a.txt", content: Buffer.from("saved") };
    });

    await checkpointComputerWorkspace(store, sandbox, "bot-1", boatComputer, context);

    expect(await entries(path.join(root, "homes"))).toEqual([]);
    expect(await entries(path.join(root, "home-revisions"))).toEqual([]);
    expect(await entries(path.join(root, "staging"))).toEqual([]);
    expect(await (await otherHost()).readFile("bot-1", "notes/a.txt", context)).toBe("saved");
    expect(await store.readFile("bot-1", "notes/a.txt", context)).toBe("saved");
  });

  it("never evicts a copy an export is still reading", async () => {
    const { store } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "one", "b.txt": "two" }), context);
    const reading = store.exportHome("bot-1", context)[Symbol.asyncIterator]();
    await reading.next();

    expect(await store.evictCache("bot-1")).toBe(false);
    expect((await reading.next()).done).toBe(false);
    await reading.return?.(undefined);
    expect(await store.evictCache("bot-1")).toBe(true);
  });

  it("moves a local save into place instead of copying it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-local-homes-"));
    dirs.push(root);
    const store = new LocalAgentHomeStore(root);
    const { sandbox } = remoteSandbox(async function* () {
      yield { path: "a.txt", content: Buffer.from("saved") };
    });

    await checkpointComputerWorkspace(store, sandbox, "bot-1", boatComputer, context);

    expect(await store.readFile("bot-1", "a.txt", context)).toBe("saved");
    expect(await entries(path.join(root, "staging"))).toEqual([]);
  });

  it("keeps the only copy of a home that was never stored", async () => {
    const { store } = await setup();
    await mkdir(store.pathFor("bot-1"), { recursive: true });
    await writeFile(path.join(store.pathFor("bot-1"), "a.txt"), "local only");

    expect(await store.evictCache("bot-1")).toBe(false);
    expect(await store.readFile("bot-1", "a.txt", context)).toBe("local only");
  });

  it("never restores a cached copy into a fresh computer once its stored copy is deleted", async () => {
    const { root, rows, store } = await setup(["bot-1", "bot-2"]);
    await store.commit("bot-1", await staged({ "a.txt": "deleted" }), context);
    await store.commit("bot-2", await staged({ "a.txt": "deleted too" }), context);
    await store.hydrate("bot-1");
    await store.hydrate("bot-2");
    // The marker keeps the bare revision a previous release reads, during a rollout or rollback.
    expect(await readFile(path.join(root, "home-revisions", "bot-1.txt"), "utf8")).toBe(
      rows[0]!.homeStorageRevision,
    );
    // A copy an older release downloaded has no download record until it is next read.
    await rm(path.join(root, "home-downloads", "bot-2"));
    expect(await store.readFile("bot-2", "a.txt", context)).toBe("deleted too");
    for (const row of rows)
      Object.assign(row, { homeStorageId: null, homeStorageKey: null, homeStorageRevision: null });

    for (const homeKey of ["bot-1", "bot-2"]) {
      const { sandbox, restored } = remoteSandbox(async function* () {});
      await restoreComputerWorkspace(
        store,
        sandbox,
        homeKey,
        { ...boatComputer, botId: homeKey },
        context,
      );
      expect(restored).toEqual([]);
    }
    expect(await entries(path.join(root, "homes"))).toEqual([]);
  });

  it("evicts idle copies of remote computers' homes, never a Docker computer's", async () => {
    const { root, rows, store } = await setup(["remote-idle", "remote-recent", "docker-idle"]);
    rows[2]!.kind = "docker";
    for (const homeKey of ["remote-idle", "remote-recent", "docker-idle"]) {
      await store.commit(homeKey, await staged({ "a.txt": homeKey }), context);
      await store.hydrate(homeKey);
    }
    const now = Date.now();
    const hoursAgo = new Date(now - 2 * 60 * 60_000);
    for (const homeKey of ["remote-idle", "docker-idle"])
      await utimes(path.join(root, "home-revisions", `${homeKey}.txt`), hoursAgo, hoursAgo);

    await sweepHomeCache(store, now);
    expect((await readdir(path.join(root, "homes"))).sort()).toEqual([
      "docker-idle",
      "remote-recent",
    ]);
    expect(await store.readFile("remote-idle", "a.txt", context)).toBe("remote-idle");
  });

  it("keeps an export that another process started during the idle check", async () => {
    const { root, store, records, storage } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "a", "b.txt": "b" }), context);
    await store.hydrate("bot-1");
    const old = new Date(0);
    await utimes(path.join(root, "home-revisions", "bot-1.txt"), old, old);
    const reading = store.exportHome("bot-1", context);
    class Sweeper extends ObjectAgentHomeStore {
      override async revisionUsedAt(key: string) {
        const used = await super.revisionUsedAt(key);
        if (used === 0) await reading.next();
        return used;
      }
    }
    const other = new Sweeper(root, storage, records);
    expect(await other.evictIdleCaches()).toBe(0);
    expect((await reading.next()).done).toBe(false);
    await reading.return(undefined);
  });

  it("stops before detaching a home when shutdown interrupts the eligibility check", async () => {
    const { root, store, records, storage } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "saved" }), context);
    await store.hydrate("bot-1");
    const stop = new AbortController();
    let checks = 0;
    class Sweeper extends ObjectAgentHomeStore {
      override async revisionUsedAt(key: string) {
        if (++checks === 2) stop.abort();
        return super.revisionUsedAt(key);
      }
    }
    const other = new Sweeper(root, storage, records);
    const old = new Date(0);
    await utimes(path.join(root, "home-revisions", "bot-1.txt"), old, old);
    const orphan = "homes/deleted/rev-old";
    storage.objects.set(orphan, { bytes: Buffer.from("old"), lastModified: old });
    await homeCacheSweeper(other, { signal: stop.signal })();
    await homeStorageSweeper(other, stop.signal)?.();
    expect(storage.objects.has(orphan)).toBe(true);
    expect(stop.signal.aborted).toBe(true);
    expect(await readFile(path.join(store.pathFor("bot-1"), "a.txt"), "utf8")).toBe("saved");
  });

  it("rechecks a boot and a switch to Docker before dropping an idle copy", async () => {
    const { root, rows, store, records, storage } = await setup();
    await store.commit("bot-1", await staged({ "a.txt": "a" }), context);
    await store.hydrate("bot-1");
    const old = new Date(0);
    await utimes(path.join(root, "home-revisions", "bot-1.txt"), old, old);
    rows[0]!.state = "booting";
    expect(await store.evictIdleCaches()).toBe(0);
    rows[0]!.state = "running";
    class Sweeper extends ObjectAgentHomeStore {
      override async revisionUsedAt(key: string) {
        const used = await super.revisionUsedAt(key);
        rows[0]!.kind = "docker";
        return used;
      }
    }
    expect(await new Sweeper(root, storage, records).evictIdleCaches()).toBe(0);
    expect(await readFile(path.join(store.pathFor("bot-1"), "a.txt"), "utf8")).toBe("a");
  });

  it("evicts later downloads before waiting for a failed import to upload", async () => {
    const { store, storage } = await setup(["edit", "idle"]);
    await store.commit("idle", await staged({ file: "saved" }), context);
    await store.hydrate("idle");
    const put = storage.put.bind(storage);
    const started = deferred();
    const resume = deferred();
    vi.spyOn(storage, "put")
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async (...args) => {
        started.resolve();
        await resume.promise;
        await put(...args);
      });
    await expect(store.writeFile("edit", "file", "pending", context)).rejects.toThrow("offline");
    const sweep = store.evictIdleCaches(Date.now() + 2 * 60 * 60_000);
    try {
      await started.promise;
      expect(await store.localHomes()).toEqual(["edit"]);
    } finally {
      resume.resolve();
      await sweep;
    }
    expect(await sweep).toBe(2);
  });

  it("sweeps other homes while a checkpoint holds the local write lock", async () => {
    const { store, storage, root } = await setup(["busy", "idle"]);
    for (const key of ["busy", "idle"]) {
      await store.commit(key, await staged({ file: key }), context);
      await store.hydrate(key);
    }
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      await put(...args);
      expect(await store.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(1);
      expect(await entries(path.join(root, "homes"))).toEqual(["busy"]);
    });
    await store.revise("busy");
  });

  it("reclaims both sides of a completed swap but leaves a possible pod mount alone", async () => {
    const { root, rows, store } = await setup(["swapped", "mounted"]);
    rows[1]!.kind = "kubernetes";
    for (const key of ["swapped", "mounted"]) {
      await store.commit(key, await staged({ file: key }), context);
      await store.hydrate(key);
    }
    await mkdir(`${store.pathFor("swapped")}.previous`);
    expect(await store.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(1);
    expect(await entries(path.join(root, "homes"))).toEqual(["mounted"]);
  });

  it("evicts an optional mount only when the same pod is confirmed unmounted", async () => {
    const { rows, store } = await setup();
    const row = rows[0]!;
    Object.assign(row, { kind: "kubernetes", state: "running", providerRef: "pod" });
    await store.commit("bot-1", await staged({ file: "saved" }), context);
    await store.hydrate("bot-1");
    const later = Date.now() + 2 * 60 * 60_000;
    const sweep = (hasMountedHome: () => Promise<boolean>) =>
      store.evictIdleCaches(later, { sandbox: { hasMountedHome } });
    expect(await sweep(async () => false)).toBe(0);
    row.state = "suspended";
    expect(await sweep(async () => true)).toBe(0);
    expect(
      await sweep(async () => {
        row.providerRef = "replacement";
        return false;
      }),
    ).toBe(0);
    row.state = "error";
    expect(await sweep(async () => false)).toBe(0);
    row.providerRef = null;
    expect(await sweep(async () => true)).toBe(0);
    expect(await sweep(async () => false)).toBe(1);
  });

  it("continues when a different process removes a cache during eviction", async () => {
    const { root, store, records, storage } = await setup(["first", "second"]);
    for (const key of ["first", "second"]) {
      await store.commit(key, await staged({ file: key }), context);
      await store.hydrate(key);
    }
    class Sweeper extends ObjectAgentHomeStore {
      override async detachIdleCache(key: string) {
        if (key === "first") await store.remove(key);
        return super.detachIdleCache(key);
      }
    }
    const other = new Sweeper(root, storage, records);
    expect(await other.evictIdleCaches(Date.now() + 2 * 60 * 60_000)).toBe(1);
    expect(await entries(path.join(root, "homes"))).toEqual([]);
  });

  it("removes only proven downloads when another host deleted the computers", async () => {
    const { root, rows, store } = await setup(["downloaded", "local"]);
    await store.commit("downloaded", await staged({ "a.txt": "a" }), context);
    await store.hydrate("downloaded");
    await new LocalAgentHomeStore(root).commit("local", await staged({ "a.txt": "only" }), context);
    rows.length = 0;
    const later = Date.now() + 2 * 60 * 60_000;
    expect(await store.evictIdleCaches(later)).toBe(1);
    expect(await entries(path.join(root, "homes"))).toEqual(["local"]);
  });

  it("shortens cache retention under disk pressure without evicting recent reads", async () => {
    const { root, store } = await setup(["warm", "recent"]);
    for (const key of ["warm", "recent"]) {
      await store.commit(key, await staged({ "a.txt": key }), context);
      await store.hydrate(key);
    }
    const now = Date.now();
    const warm = new Date(now - 30 * 60_000);
    await utimes(path.join(root, "home-revisions", "warm.txt"), warm, warm);
    expect(await store.evictIdleCaches(now, { space: { blocks: 100, bavail: 50 } })).toBe(0);
    expect(await store.evictIdleCaches(now, { space: { blocks: 100, bavail: 10 } })).toBe(1);
    expect(await entries(path.join(root, "homes"))).toEqual(["recent"]);
  });

  it("evicts a downloaded copy once retention has cleared the stored home", async () => {
    const { root, rows, store } = await setup(["retention-cleared"]);
    await store.commit("retention-cleared", await staged({ "a.txt": "secret" }), context);
    await store.hydrate("retention-cleared");
    // Retention deleted the stored home: the record names no revision, so only this
    // host's downloaded copy is left, and nobody will read it again to clear it.
    Object.assign(rows[0]!, {
      homeStorageId: null,
      homeStorageKey: null,
      homeStorageRevision: null,
    });
    const now = Date.now();
    const hoursAgo = new Date(now - 2 * 60 * 60_000);
    await utimes(path.join(root, "home-revisions", "retention-cleared.txt"), hoursAgo, hoursAgo);

    expect(await store.evictIdleCaches(now)).toBe(1);
    expect(await entries(path.join(root, "homes"))).toEqual([]);
  });

  it("saves a large file streamed to disk and storage one chunk at a time", async () => {
    const { root, rows } = await setup();
    const storage = new CountingStorage();
    const records = new PrismaAgentHomeRecords(fakeComputers(rows), memoryRing());
    const store = new ObjectAgentHomeStore(root, storage, records);
    const chunk = 1024 * 1024;
    const chunks = 64;
    const { sandbox } = remoteSandbox(async function* () {
      yield {
        path: "big.bin",
        body: (async function* () {
          for (let index = 0; index < chunks; index++) {
            // Each chunk reaches the disk before the next one is asked for.
            if (index > 0) expect((await stagedFile(root, "big.bin")).size).toBe(index * chunk);
            yield Buffer.alloc(chunk, index);
          }
        })(),
      };
    });

    await checkpointComputerWorkspace(store, sandbox, "bot-1", boatComputer, context);

    expect(storage.bytes).toBeGreaterThan(chunks * chunk);
    // Packing reads files in 1 MiB pieces and sealing cuts them smaller still.
    expect(storage.largestChunk).toBeLessThanOrEqual(chunk);
  });

  it("refuses a workspace over the save limits and leaves no staged files", async () => {
    const { root, store } = await setup();
    const { sandbox } = remoteSandbox(async function* () {
      for (let index = 0; ; index++) yield { path: `f${index}.txt`, content: Buffer.from("x") };
    });

    const limits = { maxBytes: 1024 ** 3, maxFiles: 100 };

    await expect(
      checkpointComputerWorkspace(
        store,
        sandbox,
        "bot-1",
        boatComputer,
        context,
        undefined,
        limits,
      ),
    ).rejects.toEqual(new WorkspaceTooLargeError("files"));
    await expect(readdir(path.join(root, "staging"))).resolves.toEqual([]);

    const { sandbox: huge } = remoteSandbox(async function* () {
      yield {
        path: "endless.bin",
        body: (async function* () {
          for (;;) yield Buffer.alloc(1024 * 1024);
        })(),
      };
    });
    await expect(
      checkpointComputerWorkspace(store, huge, "bot-1", boatComputer, context, undefined, {
        maxBytes: 8 * 1024 * 1024,
        maxFiles: 100,
      }),
    ).rejects.toEqual(new WorkspaceTooLargeError("bytes"));
    await expect(readdir(path.join(root, "staging"))).resolves.toEqual([]);
  });

  it("removes staging that a killed process left, but not staging in use", async () => {
    const { root, store } = await setup();
    const now = Date.now();
    const old = new Date(now - 60 * 60_000);
    const leftovers = [
      path.join(root, "staging", "rakazo-workspace-dead"),
      path.join(root, "homes", ".bot-1.staging-dead"),
    ];
    for (const dir of leftovers) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "file"), "x");
      await utimes(dir, old, old);
    }
    await chmod(leftovers[1]!, 0o555);
    const live = await store.createStaging();
    await mkdir(path.join(root, "homes", "bot-2"), { recursive: true });
    await utimes(path.join(root, "homes", "bot-2"), old, old);

    // Leftovers of older releases in the shared temp directory may count too.
    expect(await store.removeStaleStaging(now)).toBeGreaterThanOrEqual(2);
    expect(await readdir(path.join(root, "staging"))).toEqual([path.basename(live.path)]);
    expect(await readdir(path.join(root, "homes"))).toEqual(["bot-2"]);
    await live.remove();
  });
});

/** Keeps no bytes; records how much it was sent and in what pieces. */
class CountingStorage extends MemoryObjectStorage {
  bytes = 0;
  largestChunk = 0;

  override async put(key: string, body: AsyncIterable<Uint8Array>) {
    for await (const chunk of body) {
      this.bytes += chunk.byteLength;
      this.largestChunk = Math.max(this.largestChunk, chunk.byteLength);
    }
    this.objects.set(key, { bytes: Buffer.alloc(0), lastModified: new Date() });
  }
}

async function entries(dir: string) {
  return readdir(dir).catch(() => []);
}

async function stagedFile(root: string, name: string) {
  const [dir] = await readdir(path.join(root, "staging"));
  return stat(path.join(root, "staging", dir!, name));
}
