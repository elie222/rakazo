import type { AdapterContext } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { deferred, flush } from "@rakazo/core/test-async";
import type { Delegation, ListObjectsOptions, ListObjectsResult, PutObjectOptions } from "disk";
import { describe, expect, it } from "vitest";
import { createRemoteDiskProvider } from "../../../storage/create-remote-disk.js";
import type { ArchilDiskClient, ArchilDiskHandle } from "./archil-remote-disk.js";
import {
  ARCHIL_UNMOUNT_SCRIPT,
  ArchilRemoteDiskProvider,
  archilRemoteDiskConfigFromEnv,
} from "./archil-remote-disk.js";

function ctx(signal = new AbortController().signal): AdapterContext {
  return {
    operationId: "op-test",
    traceId: "trace-test",
    spaceId: "space-test",
    userId: "user-test",
    signal,
  };
}

class FakeArchilDisk implements ArchilDiskHandle {
  readonly files = new Map<string, { body: Uint8Array; opts?: PutObjectOptions }>();
  readonly tokens = new Map<string, { nickname: string; token: string }>();
  readonly revokedTokens: string[] = [];
  delegations: Delegation[] = [];
  readonly revokedDelegations: Array<{ clientId: string; inodeId: number }> = [];
  deleted = false;
  getObjectCalls = 0;
  private tokenSeq = 0;

  constructor(
    readonly id: string,
    readonly name: string,
    readonly region: string,
    readonly createdAt = new Date().toISOString(),
  ) {}

  async createToken(nickname: string) {
    this.tokenSeq += 1;
    const identifier = `tok-${this.tokenSeq}`;
    const token = `secret-${this.id}-${identifier}`;
    this.tokens.set(identifier, { nickname, token });
    return { identifier, token };
  }

  async removeTokenUser(identifier: string) {
    if (!this.tokens.delete(identifier)) {
      throw Object.assign(new Error("token not found"), { status: 404 });
    }
    this.revokedTokens.push(identifier);
  }

  async listDelegations() {
    return this.delegations;
  }

  async revokeDelegation(delegation: Pick<Delegation, "clientId" | "inodeId">) {
    this.revokedDelegations.push({ clientId: delegation.clientId, inodeId: delegation.inodeId });
    this.delegations = this.delegations.filter(
      (entry) => !(entry.clientId === delegation.clientId && entry.inodeId === delegation.inodeId),
    );
  }

  async delete() {
    this.deleted = true;
  }

  async getObject(key: string) {
    this.getObjectCalls += 1;
    const entry = this.files.get(key);
    if (!entry) throw Object.assign(new Error("NoSuchKey"), { statusCode: 404, code: "NoSuchKey" });
    return entry.body;
  }

  async headObject(key: string) {
    const entry = this.files.get(key);
    if (!entry) return null;
    return { size: entry.body.byteLength };
  }

  async putObject(
    key: string,
    body: string | Uint8Array | ArrayBuffer,
    options?: string | PutObjectOptions,
  ) {
    const bytes =
      typeof body === "string"
        ? Buffer.from(body, "utf8")
        : body instanceof ArrayBuffer
          ? new Uint8Array(body)
          : body;
    this.files.set(key, {
      body: new Uint8Array(bytes),
      opts: typeof options === "string" ? undefined : options,
    });
  }

  async deleteObjects(keys: string[]) {
    for (const key of keys) this.files.delete(key);
  }

  async *listObjectsPages(
    prefix?: string,
    opts?: ListObjectsOptions,
  ): AsyncIterable<ListObjectsResult> {
    const cleanPrefix = prefix ?? "";
    const objects: ListObjectsResult["objects"] = [];
    const prefixes = new Set<string>();
    for (const [key, entry] of this.files.entries()) {
      if (cleanPrefix && !key.startsWith(cleanPrefix)) continue;
      const rest = key.slice(cleanPrefix.length);
      if (!opts?.recursive && rest.includes("/")) {
        const segment = rest.split("/")[0]!;
        prefixes.add(`${cleanPrefix}${segment}/`);
      } else {
        objects.push({ key, size: entry.body.byteLength });
      }
    }
    yield {
      objects,
      commonPrefixes: [...prefixes],
      isTruncated: false,
      keyCount: objects.length,
      prefix,
    };
  }
}

class FakeArchilClient implements ArchilDiskClient {
  readonly disks = new Map<string, FakeArchilDisk>();
  readonly createdRequests: Array<{ name: string; rootAttrs?: unknown }> = [];
  private seq = 0;

  async createDisk(request: { name: string; rootAttrs?: unknown }) {
    this.createdRequests.push(request);
    this.seq += 1;
    const disk = new FakeArchilDisk(`dsk-${this.seq}`, request.name, "aws-us-east-1");
    const initial = await disk.createToken("initial");
    this.disks.set(disk.id, disk);
    return { disk, tokenIdentifier: initial.identifier };
  }

  async getDisk(diskId: string) {
    const disk = this.disks.get(diskId);
    if (!disk || disk.deleted) {
      throw Object.assign(new Error("disk not found"), { status: 404 });
    }
    return disk;
  }

  async *listDiskPages() {
    yield { disks: [...this.disks.values()].filter((d) => !d.deleted) as never };
  }
}

describe("archilRemoteDiskConfigFromEnv & createRemoteDiskProvider", () => {
  it("stays off when REMOTE_DISK_PROVIDER is unset or none", () => {
    expect(createRemoteDiskProvider({})).toBeUndefined();
    expect(createRemoteDiskProvider({ REMOTE_DISK_PROVIDER: "none" })).toBeUndefined();
  });

  it("rejects unknown providers, missing keys, bad prefixes, and non-loopback http endpoints", () => {
    expect(() => createRemoteDiskProvider({ REMOTE_DISK_PROVIDER: "other" })).toThrow(
      'REMOTE_DISK_PROVIDER must be "none" or "archil"',
    );
    expect(() => archilRemoteDiskConfigFromEnv({})).toThrow("REMOTE_DISK_API_KEY is required");
    expect(() =>
      archilRemoteDiskConfigFromEnv({
        REMOTE_DISK_API_KEY: "key",
        REMOTE_DISK_REGION: "bad region!",
      }),
    ).toThrow("REMOTE_DISK_REGION");
    expect(() =>
      archilRemoteDiskConfigFromEnv({
        REMOTE_DISK_API_KEY: "key",
        REMOTE_DISK_PREFIX: "bad/prefix",
      }),
    ).toThrow("REMOTE_DISK_PREFIX");
    expect(() =>
      archilRemoteDiskConfigFromEnv({
        REMOTE_DISK_API_KEY: "key",
        REMOTE_DISK_ENDPOINT: "http://remote.example.com",
      }),
    ).toThrow("REMOTE_DISK_ENDPOINT must use https://");
    expect(() =>
      archilRemoteDiskConfigFromEnv({
        REMOTE_DISK_API_KEY: "key",
        REMOTE_DISK_OBJECT_ENDPOINT: "http://remote.example.com",
      }),
    ).toThrow("REMOTE_DISK_OBJECT_ENDPOINT must use https://");
    expect(
      archilRemoteDiskConfigFromEnv({
        REMOTE_DISK_API_KEY: "key",
        REMOTE_DISK_ENDPOINT: "http://127.0.0.1:9000",
      }).baseUrl,
    ).toBe("http://127.0.0.1:9000");
  });

  it("reads shared remote disk configuration with defaults and custom prefix", () => {
    expect(archilRemoteDiskConfigFromEnv({ REMOTE_DISK_API_KEY: "arc_test" })).toEqual({
      apiKey: "arc_test",
      region: "aws-us-east-1",
      prefix: "rakazo-",
      baseUrl: undefined,
      s3BaseUrl: undefined,
    });
    const provider = createRemoteDiskProvider({
      REMOTE_DISK_PROVIDER: "archil",
      REMOTE_DISK_API_KEY: "arc_test",
      REMOTE_DISK_REGION: "aws-us-west-2",
      REMOTE_DISK_PREFIX: "staging",
      REMOTE_DISK_ENDPOINT: "https://control.example.com",
    });
    expect(provider?.describe().id).toBe("archil");
  });
});

describe("ArchilRemoteDiskProvider", () => {
  it("creates a prefixed disk with uid/gid 1000 and revokes the unused initial token", async () => {
    const client = new FakeArchilClient();
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1", prefix: "prod-" },
      async () => client,
    );

    const { diskId } = await provider.createDisk({ homeKey: "home-1" }, ctx());
    const disk = client.disks.get(diskId)!;
    expect(disk.name).toMatch(/^prod-[0-9a-f]{16}$/);
    expect(client.createdRequests[0]?.rootAttrs).toEqual({ uid: 1000, gid: 1000, mode: 0o755 });
    expect(disk.tokens.size).toBe(0);
    expect(disk.revokedTokens).toEqual(["tok-1"]);
  });

  it("reclaims orphaned delegations, requires pre-installed CLI, and issues per-session tokens", async () => {
    const client = new FakeArchilClient();
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1", prefix: "rakazo-" },
      async () => client,
    );

    const { diskId } = await provider.createDisk({ homeKey: "home-1" }, ctx());
    const disk = client.disks.get(diskId)!;
    disk.delegations = [
      { clientId: "dead-vm", inodeId: 10, isOrphaned: true },
      { clientId: "live-vm", inodeId: 20, isOrphaned: false },
    ] as Delegation[];

    const mount = await provider.issueMount(diskId, { sessionId: "boat-sbx1" }, ctx());
    expect(disk.revokedDelegations).toEqual([{ clientId: "dead-vm", inodeId: 10 }]);
    expect(mount.diskId).toBe(diskId);
    expect(mount.env.ARCHIL_MOUNT_TOKEN).toBe(`secret-${diskId}-${mount.tokenId}`);
    // Secret must never appear in script text, and no unpinned remote installer may run.
    expect(mount.mountScript).not.toContain(mount.env.ARCHIL_MOUNT_TOKEN);
    expect(mount.mountScript).not.toContain("archil.com/install");
    expect(mount.mountScript).toContain(
      `"$archil_bin" mount '${disk.name}' "$target" --region 'aws-us-east-1'`,
    );
    expect(provider.preflightScript()).toContain(
      'sudo -n --preserve-env=ARCHIL_MOUNT_TOKEN "$archil_bin" --version',
    );
    expect(mount.unmountScript).toBe(ARCHIL_UNMOUNT_SCRIPT);

    await provider.revokeMount(diskId, mount.tokenId, ctx());
    expect(disk.tokens.has(mount.tokenId)).toBe(false);
    await expect(provider.revokeMount(diskId, mount.tokenId, ctx())).resolves.toBeUndefined();
  });

  it("revokes late-created tokens when issueMount is aborted in flight", async () => {
    const client = new FakeArchilClient();
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1", prefix: "rakazo-" },
      async () => client,
    );
    const { diskId } = await provider.createDisk({ homeKey: "home-1" }, ctx());
    const disk = client.disks.get(diskId)!;

    const tokenEntered = deferred<void>();
    const tokenGate = deferred<void>();
    const origCreateToken = disk.createToken.bind(disk);
    disk.createToken = async (nickname) => {
      tokenEntered.resolve();
      await tokenGate.promise;
      return origCreateToken(nickname);
    };

    const controller = new AbortController();
    const pending = provider.issueMount(diskId, { sessionId: "race" }, ctx(controller.signal));
    await tokenEntered.promise;
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");

    tokenGate.resolve();
    await flush();
    expect(disk.tokens.size).toBe(0);
    expect(disk.revokedTokens).toContain("tok-2");
  });

  it("honors maxFileBytes and onOversizedFile before downloading objects during export", async () => {
    const client = new FakeArchilClient();
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1", prefix: "rakazo-" },
      async () => client,
    );
    const { diskId } = await provider.createDisk({ homeKey: "home-1" }, ctx());
    const disk = client.disks.get(diskId)!;

    await provider.writeFile(
      diskId,
      { path: "shared/small.txt", content: Buffer.from("ok") },
      ctx(),
    );
    await provider.writeFile(
      diskId,
      { path: "shared/huge.bin", content: Buffer.alloc(1024, 1) },
      ctx(),
    );
    disk.getObjectCalls = 0;

    const oversized: number[] = [];
    const exported: string[] = [];
    for await (const file of provider.exportFiles(diskId, ctx(), {
      maxFileBytes: 100,
      onOversizedFile: (bytes) => oversized.push(bytes),
    })) {
      exported.push(file.path);
    }

    expect(exported).toEqual(["shared/small.txt"]);
    expect(oversized).toEqual([1024]);
    // Oversized object was skipped using listing metadata without fetching its body.
    expect(disk.getObjectCalls).toBe(1);
  });

  it("reads, writes, lists, and deletes files directly via the disk API", async () => {
    const client = new FakeArchilClient();
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1", prefix: "rakazo-" },
      async () => client,
    );
    const { diskId } = await provider.createDisk({ homeKey: "home-1" }, ctx());
    const disk = client.disks.get(diskId)!;

    await provider.writeFile(
      diskId,
      { path: "shared/hello.txt", content: Buffer.from("hello world"), executable: false },
      ctx(),
    );
    await provider.writeFile(
      diskId,
      { path: "bin/run.sh", content: Buffer.from("#!/bin/sh\n"), executable: true },
      ctx(),
    );
    await provider.writeFile(
      diskId,
      { path: "node_modules/pkg/index.js", content: Buffer.from("skip") },
      ctx(),
    );

    expect(disk.files.get("bin/run.sh")?.opts).toEqual({ uid: 1000, gid: 1000, mode: 0o755 });
    expect(disk.files.get("shared/hello.txt")?.opts).toEqual({ uid: 1000, gid: 1000, mode: 0o644 });

    expect(await provider.listFiles(diskId, "shared", ctx())).toEqual([
      { path: "shared/hello.txt", kind: "file", size: 11 },
    ]);

    const read = await provider.readFile(diskId, "shared/hello.txt", ctx(), { maxBytes: 100 });
    expect(Buffer.from(read).toString("utf8")).toBe("hello world");

    await expect(
      provider.readFile(diskId, "shared/hello.txt", ctx(), { maxBytes: 5 }),
    ).rejects.toBeInstanceOf(SandboxFileTooLargeError);
    await expect(provider.readFile(diskId, "missing.txt", ctx())).rejects.toMatchObject({
      code: "ENOENT",
    });

    await provider.deleteFiles(diskId, ["bin/run.sh"], ctx());
    expect(await provider.listAllFilePaths(diskId, "bin", ctx())).toEqual([]);

    // POSIX filenames containing literal backslashes round-trip through export and delete.
    disk.files.set("shared/a\\b.txt", { body: Buffer.from("backslash-ok") });
    const exported: Array<{ path: string; text: string }> = [];
    for await (const file of provider.exportFiles(diskId, ctx(), { directory: "shared" })) {
      exported.push({ path: file.path, text: Buffer.from(file.content).toString("utf8") });
    }
    expect(exported).toContainEqual({ path: "a\\b.txt", text: "backslash-ok" });
    expect(await provider.listAllFilePaths(diskId, "shared", ctx())).toContain("shared/a\\b.txt");
    await provider.deleteFiles(diskId, ["shared/a\\b.txt"], ctx());
    expect(disk.files.has("shared/a\\b.txt")).toBe(false);
  });

  it("lists only disks matching the configured deployment prefix and deletes idempotently", async () => {
    const client = new FakeArchilClient();
    client.disks.set(
      "dsk-user",
      new FakeArchilDisk("dsk-user", "my-personal-data", "aws-us-east-1"),
    );
    client.disks.set(
      "dsk-other-deploy",
      new FakeArchilDisk("dsk-other-deploy", "rakazo-abcdef0123456789", "aws-us-east-1"),
    );
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1", prefix: "staging-" },
      async () => client,
    );
    const { diskId } = await provider.createDisk({ homeKey: "home-1" }, ctx());

    const owned: string[] = [];
    for await (const entry of provider.listOwnedDiskIds(ctx())) owned.push(entry.diskId);
    expect(owned).toEqual([diskId]);

    await provider.deleteDisk(diskId, ctx());
    expect(client.disks.get(diskId)?.deleted).toBe(true);
    await expect(provider.deleteDisk(diskId, ctx())).resolves.toBeUndefined();
  });

  it("retries client loading after an initial loadClient failure", async () => {
    const client = new FakeArchilClient();
    let attempts = 0;
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1", prefix: "test-" },
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient init failure");
        return client;
      },
    );

    await expect(provider.createDisk({ homeKey: "home-1" }, ctx())).rejects.toThrow(
      "transient init failure",
    );
    const created = await provider.createDisk({ homeKey: "home-1" }, ctx());
    expect(created.diskId).toBeTruthy();
    expect(attempts).toBe(2);
  });
});
