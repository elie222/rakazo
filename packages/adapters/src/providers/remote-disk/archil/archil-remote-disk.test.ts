import type { AdapterContext } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import type { Delegation, ListObjectsOptions, ListObjectsResult, PutObjectOptions } from "disk";
import { describe, expect, it } from "vitest";
import { createRemoteDiskProvider } from "../../../storage/create-remote-disk.js";
import type { ArchilDiskClient, ArchilDiskHandle } from "./archil-remote-disk.js";
import {
  ARCHIL_UNMOUNT_SCRIPT,
  ArchilRemoteDiskProvider,
  archilRemoteDiskConfigFromEnv,
} from "./archil-remote-disk.js";

function ctx(): AdapterContext {
  return {
    operationId: "op-test",
    traceId: "trace-test",
    spaceId: "space-test",
    userId: "user-test",
    signal: new AbortController().signal,
  };
}

class FakeArchilDisk implements ArchilDiskHandle {
  readonly files = new Map<string, { body: Uint8Array; opts?: PutObjectOptions }>();
  readonly tokens = new Map<string, { nickname: string; token: string }>();
  readonly revokedTokens: string[] = [];
  delegations: Delegation[] = [];
  readonly revokedDelegations: Array<{ clientId: string; inodeId: number }> = [];
  deleted = false;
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

  it("rejects unknown providers or invalid archil config", () => {
    expect(() => createRemoteDiskProvider({ REMOTE_DISK_PROVIDER: "other" })).toThrow(
      'REMOTE_DISK_PROVIDER must be "none" or "archil"',
    );
    expect(() => archilRemoteDiskConfigFromEnv({})).toThrow("ARCHIL_API_KEY is required");
    expect(() =>
      archilRemoteDiskConfigFromEnv({ ARCHIL_API_KEY: "key", ARCHIL_REGION: "bad region!" }),
    ).toThrow("ARCHIL_REGION");
    expect(() =>
      archilRemoteDiskConfigFromEnv({ ARCHIL_API_KEY: "key", ARCHIL_BASE_URL: "ftp://bad" }),
    ).toThrow("ARCHIL_BASE_URL");
  });

  it("reads valid archil configuration with default region", () => {
    expect(archilRemoteDiskConfigFromEnv({ ARCHIL_API_KEY: "arc_test" })).toEqual({
      apiKey: "arc_test",
      region: "aws-us-east-1",
      baseUrl: undefined,
      s3BaseUrl: undefined,
    });
    const provider = createRemoteDiskProvider({
      REMOTE_DISK_PROVIDER: "archil",
      ARCHIL_API_KEY: "arc_test",
      ARCHIL_REGION: "aws-us-west-2",
    });
    expect(provider?.describe().id).toBe("archil");
  });
});

describe("ArchilRemoteDiskProvider", () => {
  it("creates a rakazo-prefixed disk with uid/gid 1000 and revokes the unused initial token", async () => {
    const client = new FakeArchilClient();
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1" },
      async () => client,
    );

    const { diskId } = await provider.createDisk({ homeKey: "home-1" }, ctx());
    const disk = client.disks.get(diskId)!;
    expect(disk.name).toMatch(/^rakazo-[0-9a-f]{16}$/);
    expect(client.createdRequests[0]?.rootAttrs).toEqual({ uid: 1000, gid: 1000, mode: 0o755 });
    expect(disk.tokens.size).toBe(0);
    expect(disk.revokedTokens).toEqual(["tok-1"]);
  });

  it("reclaims orphaned delegations and issues per-session disk-scoped mount tokens", async () => {
    const client = new FakeArchilClient();
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1" },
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
    // Secret must never appear inside the shell script itself.
    expect(mount.mountScript).not.toContain(mount.env.ARCHIL_MOUNT_TOKEN);
    expect(mount.mountScript).toContain(
      `archil mount '${disk.name}' "$target" --region 'aws-us-east-1'`,
    );
    expect(mount.unmountScript).toBe(ARCHIL_UNMOUNT_SCRIPT);
    expect(mount.unmountScript).toContain('archil unmount "$target"');

    await provider.revokeMount(diskId, mount.tokenId, ctx());
    expect(disk.tokens.has(mount.tokenId)).toBe(false);
    // Revoking an already-removed token is idempotent.
    await expect(provider.revokeMount(diskId, mount.tokenId, ctx())).resolves.toBeUndefined();
  });

  it("reads, writes, lists, exports, and deletes files directly via the disk API", async () => {
    const client = new FakeArchilClient();
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1" },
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

    expect(await provider.listFiles(diskId, "", ctx())).toEqual([
      { path: "bin", kind: "dir", size: 0 },
      { path: "node_modules", kind: "dir", size: 0 },
      { path: "shared", kind: "dir", size: 0 },
    ]);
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

    const exported: string[] = [];
    for await (const file of provider.exportFiles(diskId, ctx())) {
      exported.push(file.path);
    }
    expect(exported.sort()).toEqual(["bin/run.sh", "shared/hello.txt"]);

    await provider.deleteFiles(diskId, ["bin/run.sh"], ctx());
    expect(await provider.listAllFilePaths(diskId, "bin", ctx())).toEqual([]);
  });

  it("lists only rakazo-prefixed disks during ownership sweep and deletes idempotently", async () => {
    const client = new FakeArchilClient();
    client.disks.set(
      "dsk-user",
      new FakeArchilDisk("dsk-user", "my-personal-data", "aws-us-east-1"),
    );
    const provider = new ArchilRemoteDiskProvider(
      { apiKey: "arc_test", region: "aws-us-east-1" },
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
});
