import type { ArtifactStore, SecretStore } from "@rakazo/adapter-kit";
import {
  FileShareForbiddenError,
  readFileShare,
  readSharedFile,
  setFileShare,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { MCP_APP_MIME_TYPE } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  deleteArtifactShareSecrets,
  IsolationError,
  querySpaceFiles,
  runAsTenant,
} from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOwnedArtifact, deleteArtifactFamily } from "./artifacts.js";
import { mountSharedFiles } from "./shared-files.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const WEB = "https://app.example.test";

describePostgres("file download links (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `file-share-user-${suffix}`;
  const memberId = `file-share-member-${suffix}`;
  const ownerId = `file-share-owner-${suffix}`;
  const organizationId = `file-share-org-${suffix}`;
  const spaceId = `file-share-space-${suffix}`;
  const otherSpaceId = `file-share-other-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  };
  const otherActor: Actor = { ...actor, spaceId: otherSpaceId };
  const blobs = new Map<string, Uint8Array>();
  const sealed = new Map<string, string>();
  let sealedCount = 0;
  const secrets = {
    async put(plaintext: string) {
      sealedCount += 1;
      const id = `secret-${sealedCount}-${suffix}`;
      sealed.set(id, plaintext);
      return { id, ciphertext: `ref:${id}` };
    },
    async load(ref: string) {
      const value = sealed.get(ref.slice(4));
      if (value === undefined) throw new Error("unreadable");
      return value;
    },
    async delete(ref: string) {
      sealed.delete(ref.slice(4));
    },
  } as unknown as SecretStore;
  const artifacts = {
    async put(artifact: { bytes: Uint8Array }) {
      const id = `blob-${blobs.size + 1}-${suffix}`;
      blobs.set(id, artifact.bytes);
      return { id, hash: "h" };
    },
    async get(id: string) {
      return blobs.get(id)!;
    },
    async remove(id: string) {
      blobs.delete(id);
    },
  } as unknown as ArtifactStore;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;
  const deps = () => ({ prisma, secrets, webOrigin: WEB });
  const signal = new AbortController().signal;
  const upload = (name: string, text: string, target: { groupId?: string } = {}) =>
    runAsTenant(actor, () =>
      createOwnedArtifact({ prisma, artifacts }, actor, {
        botId,
        ...target,
        name,
        mimeType: "text/plain",
        contentBase64: Buffer.from(text).toString("base64"),
      }),
    );
  const share = (id: string, shared = true) =>
    runAsTenant(actor, () => setFileShare(deps(), actor, { artifactId: id, shared }, signal));
  const tokenOf = (url: string | null) => url!.split("/")[7]!;
  const app = () => {
    const hono = new Hono();
    mountSharedFiles(hono, { prisma, artifacts }, () => "203.0.113.9");
    return hono;
  };

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    await system.user.create({
      data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
    });
    for (const id of [memberId, ownerId]) {
      await system.user.create({
        data: { id, name: id, email: `${id}@rakazo.test`, emailVerified: false },
      });
    }
    await system.organization.create({
      data: { id: organizationId, name: "Share Org", slug: organizationId, createdAt: new Date() },
    });
    for (const id of [spaceId, otherSpaceId]) {
      await system.space.create({ data: { id, organizationId, name: id } });
    }
    botId = (await system.bot.create({ data: { spaceId, userId, name: "Chief", color: "blue" } }))
      .id;
    const createdAt = new Date();
    for (const [id, role] of [
      [userId, "member"],
      [memberId, "member"],
      [ownerId, "owner"],
    ] as const) {
      await system.member.create({
        data: { id: `member-${id}`, organizationId, userId: id, role, createdAt },
      });
      await system.spaceMember.create({
        data: { id: `space-member-${id}`, spaceId, organizationId, userId: id, role, createdAt },
      });
    }
  });

  afterAll(async () => {
    if (!prisma) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: { in: [userId, memberId, ownerId] } } });
    await close();
  });

  it("makes one link per file, serves the newest version, and ends it when turned off", async () => {
    const first = await upload("report.txt", "v1");
    const url = await share(first.id);
    expect(url).toMatch(
      /^https:\/\/app\.example\.test\/api\/v1\/files\/shared\/[\w-]{43}\/report\.txt$/,
    );
    // Turning it on again, or from another version, returns the one link.
    expect(await share(first.id)).toBe(url);
    const second = await upload("report.txt", "v2 newer");
    expect(second.version).toBe(2);
    expect(await share(second.id)).toBe(url);
    expect(await runAsTenant(actor, () => readFileShare(deps(), actor, second.id))).toEqual({
      shareUrl: url,
      unreadable: false,
    });

    const response = await app().request(new URL(url!).pathname);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("v2 newer");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");

    await share(first.id, false);
    expect(await runAsTenant(actor, () => readFileShare(deps(), actor, first.id))).toEqual({
      shareUrl: null,
      unreadable: false,
    });
    const revoked = await app().request(new URL(url!).pathname);
    expect(revoked.status).toBe(404);
    expect(await system.secret.count({ where: { kind: "file_share", spaceId } })).toBe(0);
    // A new link is a new token; the old one stays dead.
    const again = await share(first.id);
    expect(tokenOf(again)).not.toBe(tokenOf(url));
    expect((await app().request(new URL(url!).pathname)).status).toBe(404);
    await share(first.id, false);
  });

  it("answers the same for unknown, malformed and revoked tokens", async () => {
    const unknown = await app().request(`/api/v1/files/shared/${"A".repeat(43)}`);
    const malformed = await app().request("/api/v1/files/shared/short");
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe(await malformed.text());
    expect(await readSharedFile(prisma, "x".repeat(43))).toBeNull();
  });

  it("replaces a link whose sealed token can't be read", async () => {
    const file = await upload("lost.txt", "lost");
    const url = await share(file.id);
    sealed.clear();
    expect(await runAsTenant(actor, () => readFileShare(deps(), actor, file.id))).toEqual({
      shareUrl: null,
      unreadable: true,
    });
    expect((await app().request(new URL(url!).pathname)).status).toBe(200);
    const fresh = await share(file.id);
    expect(tokenOf(fresh)).not.toBe(tokenOf(url));
    expect(await system.artifactShare.count({ where: { rootArtifactId: file.id } })).toBe(1);
    await share(file.id, false);
  });

  it("refuses another member of the same space, and lets the space owner", async () => {
    const file = await upload("private.txt", "private");
    const member: Actor = {
      ...actor,
      userId: memberId,
      email: `${memberId}@rakazo.test`,
    };
    const owner: Actor = { ...actor, userId: ownerId, email: `${ownerId}@rakazo.test` };
    const asMember = (shared: boolean) =>
      runAsTenant(member, () =>
        setFileShare(
          { prisma, secrets, webOrigin: WEB },
          member,
          { artifactId: file.id, shared },
          signal,
        ),
      );
    await expect(asMember(true)).rejects.toBeInstanceOf(FileShareForbiddenError);
    await expect(
      runAsTenant(member, () => readFileShare(deps(), member, file.id)),
    ).rejects.toBeInstanceOf(FileShareForbiddenError);

    const url = await share(file.id);
    expect(url).toMatch(/private\.txt$/);
    // A member who can see the file still cannot read or end someone else's link.
    await expect(asMember(false)).rejects.toBeInstanceOf(FileShareForbiddenError);
    expect(await runAsTenant(actor, () => readFileShare(deps(), actor, file.id))).toEqual({
      shareUrl: url,
      unreadable: false,
    });

    await runAsTenant(owner, () =>
      setFileShare(
        { prisma, secrets, webOrigin: WEB },
        owner,
        { artifactId: file.id, shared: false },
        signal,
      ),
    );
    expect(await runAsTenant(owner, () => readFileShare(deps(), owner, file.id))).toEqual({
      shareUrl: null,
      unreadable: false,
    });
    expect((await app().request(new URL(url!).pathname)).status).toBe(404);
  });

  it("refuses hidden files and files of another space", async () => {
    const hidden = await system.artifact.create({
      data: {
        spaceId,
        userId,
        botId,
        name: "app.html",
        mimeType: MCP_APP_MIME_TYPE,
        size: 1,
        hash: "x",
        storageKey: "hidden-blob",
      },
    });
    await expect(share(hidden.id)).rejects.toBeInstanceOf(IsolationError);
    const mine = await upload("mine.txt", "mine");
    await expect(
      runAsTenant(otherActor, () =>
        setFileShare(
          { prisma, secrets, webOrigin: WEB },
          otherActor,
          { artifactId: mine.id, shared: true },
          signal,
        ),
      ),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  it("ends the link when its file is deleted, and when its group or space goes", async () => {
    const file = await upload("gone.txt", "bye");
    const url = await share(file.id);
    await runAsTenant(actor, () =>
      deleteArtifactFamily({ prisma, artifacts, secrets }, actor, { familyId: file.id }),
    );
    expect((await app().request(new URL(url!).pathname)).status).toBe(404);
    expect(await system.secret.count({ where: { kind: "file_share", spaceId } })).toBe(0);

    const group = await system.chatGroup.create({ data: { spaceId, userId, name: "G" } });
    const grouped = await upload("group.txt", "in group", { groupId: group.id });
    const groupUrl = await share(grouped.id);
    const removed = await system.$transaction((tx) =>
      deleteArtifactShareSecrets(tx, { rootArtifact: { is: { groupId: group.id } } }),
    );
    expect(removed).toHaveLength(1);
    expect((await app().request(new URL(groupUrl!).pathname)).status).toBe(404);

    const spaceFile = await upload("space.txt", "in space");
    const spaceUrl = await share(spaceFile.id);
    const secretsGone = await system.$transaction(async (tx) => {
      const gone = await deleteArtifactShareSecrets(tx, { spaceId });
      await tx.artifact.deleteMany({ where: { spaceId } });
      return gone;
    });
    expect(secretsGone).toHaveLength(1);
    expect((await app().request(new URL(spaceUrl!).pathname)).status).toBe(404);
    expect(await system.secret.count({ where: { kind: "file_share", spaceId } })).toBe(0);
  });

  it("lists for a bot the files the Space lists, and nothing hidden or from another space", async () => {
    await upload("seen.txt", "seen");
    await system.artifact.create({
      data: {
        spaceId,
        userId,
        botId,
        name: "seen-hidden.html",
        mimeType: MCP_APP_MIME_TYPE,
        size: 1,
        hash: "y",
        storageKey: "hidden-blob-2",
      },
    });
    await system.artifact.create({
      data: {
        spaceId: otherSpaceId,
        userId,
        name: "seen-elsewhere.txt",
        mimeType: "text/plain",
        size: 1,
        hash: "z",
        storageKey: "other-blob",
      },
    });
    const rows = await runAsTenant(actor, () =>
      querySpaceFiles(prisma, {
        spaceId,
        viewerUserId: userId,
        nameContains: "seen",
        asOf: new Date(),
        take: 10,
      }),
    );
    expect(rows.map((row) => row.name)).toEqual(["seen.txt"]);
  });
});
