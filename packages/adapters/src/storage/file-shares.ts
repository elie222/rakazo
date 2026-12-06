import { createHash, randomBytes } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import { fileShareToken, fileShareUrl } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PageShareSecret, Prisma, PrismaClient } from "@rakazo/db";
import {
  IsolationError,
  isForeignKeyViolation,
  isUniqueViolation,
  LISTED_ARTIFACT,
  runAsSystem,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { forgetPageShareSecrets } from "../secrets/vault/page-share-secrets.js";

const FILE_SHARE_SECRET_KIND = "file_share";

export type FileShareDeps = { prisma: PrismaClient; secrets: SecretStore; webOrigin: string };
type Scope = { spaceId: string; userId: string };

export class FileShareConflictError extends ClientError {
  constructor() {
    super("CONFLICT", "The file's sharing changed at the same time; try again");
  }
}

function hashFileShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The newest listed version of the file family `id` belongs to in `spaceId`, or null when the
 * file is missing, hidden, or belongs to another Space. Any version names its family.
 */
export async function findSpaceFileFamily(
  prisma: Pick<PrismaClient, "artifact">,
  spaceId: string,
  id: string,
) {
  const anchor = await prisma.artifact.findFirst({
    where: { id, spaceId, ...LISTED_ARTIFACT },
    select: { id: true, rootArtifactId: true },
  });
  if (!anchor) return null;
  const rootId = anchor.rootArtifactId ?? anchor.id;
  const latest = await prisma.artifact.findFirst({
    where: { spaceId, OR: [{ id: rootId }, { rootArtifactId: rootId }], ...LISTED_ARTIFACT },
    orderBy: { version: "desc" },
    select: { id: true, name: true, mimeType: true, size: true, version: true, storageKey: true },
  });
  return latest ? { rootId, ...latest } : null;
}

/**
 * The family a file belongs to and its newest name. A file the Space never lists is not shareable
 * and answers as if it did not exist, the same as a file in another Space.
 */
async function requireFamily(prisma: Pick<PrismaClient, "artifact">, scope: Scope, id: string) {
  const file = await findSpaceFileFamily(prisma, scope.spaceId, id);
  if (!file) throw new IsolationError();
  return { rootId: file.rootId, name: file.name };
}

async function shareUrlFor(
  deps: FileShareDeps,
  share: { secretId: string | null },
  name: string,
): Promise<string | null> {
  if (!share.secretId) return null;
  const secret = await deps.prisma.secret.findUnique({
    where: { id: share.secretId },
    select: { id: true, ciphertext: true },
  });
  if (!secret) return null;
  const token = await deps.secrets.load(secret.ciphertext, { recordId: secret.id });
  return fileShareUrl(deps.webOrigin, name, token);
}

/** The file's live download link, or null while it is off or its token can't be read. */
export async function readFileShare(
  deps: FileShareDeps,
  scope: Scope,
  artifactId: string,
): Promise<string | null> {
  const family = await requireFamily(deps.prisma, scope, artifactId);
  const share = await deps.prisma.artifactShare.findUnique({
    where: { rootArtifactId: family.rootId },
    select: { secretId: true },
  });
  if (!share) return null;
  return shareUrlFor(deps, share, family.name).catch((error: unknown) => {
    getLogger().error("file link token load", error);
    return null;
  });
}

/**
 * Ends the link of the file family whose root is `rootId`, and removes its sealed token from the
 * secret store once that commits. Deleting a file ends its link first, so no download can find
 * a half-deleted family.
 */
export async function endFileShare(
  deps: Pick<FileShareDeps, "prisma" | "secrets">,
  rootId: string,
): Promise<void> {
  const { replaced } = await deps.prisma.$transaction(async (tx) => {
    const current = await tx.artifactShare.findUnique({
      where: { rootArtifactId: rootId },
      select: { id: true, secretId: true },
    });
    if (!current) return { replaced: null as PageShareSecret | null };
    // Gone already when a concurrent turn-off won.
    const removed = await tx.artifactShare.deleteMany({ where: { id: current.id } });
    if (removed.count === 0 || !current.secretId)
      return { replaced: null as PageShareSecret | null };
    const replaced = await tx.secret.findUnique({
      where: { id: current.secretId },
      select: { id: true, ciphertext: true },
    });
    await tx.secret.deleteMany({ where: { id: current.secretId } });
    return { replaced };
  });
  if (replaced) await forgetPageShareSecrets(deps.secrets, [replaced]);
}

/**
 * A fresh token when the file has no live link, so a link shared before it was turned off stays
 * dead. Turning on a file that already has a link returns that link, or replaces it when its
 * token can't be read, so a person always gets a link they can copy.
 */
export async function setFileShare(
  deps: FileShareDeps,
  scope: Scope,
  input: { artifactId: string; shared: boolean },
  signal: AbortSignal,
): Promise<string | null> {
  const family = await requireFamily(deps.prisma, scope, input.artifactId);
  if (!input.shared) {
    await endFileShare(deps, family.rootId);
    return null;
  }
  const existing = await deps.prisma.artifactShare.findUnique({
    where: { rootArtifactId: family.rootId },
    select: { id: true, secretId: true },
  });
  let unreadable: string | null = null;
  if (existing) {
    const url = await shareUrlFor(deps, existing, family.name).catch((error: unknown) => {
      getLogger().error("file link token load", error);
      return null;
    });
    if (url) return url;
    unreadable = existing.id;
  }
  const token = randomBytes(32).toString("base64url");
  const stored = await deps.secrets.put(token, {
    operationId: `file-share:${family.rootId}`,
    traceId: `file-share:${family.rootId}`,
    spaceId: scope.spaceId,
    userId: scope.userId,
    signal,
  });
  try {
    const replaced = await deps.prisma.$transaction(async (tx) => {
      // Serialize against root artifact deletion (`FOR UPDATE` in `deleteArtifactRootIfChildless`).
      const rootRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "artifacts" WHERE id = ${family.rootId} FOR SHARE
      `;
      if (rootRows.length === 0) throw new IsolationError();
      const old = unreadable ? await takeDeadShare(tx, unreadable) : null;
      await tx.secret.create({
        data: {
          id: stored.id,
          userId: scope.userId,
          spaceId: scope.spaceId,
          kind: FILE_SHARE_SECRET_KIND,
          ciphertext: stored.ciphertext,
        },
      });
      await tx.artifactShare.create({
        data: {
          spaceId: scope.spaceId,
          rootArtifactId: family.rootId,
          tokenHash: hashFileShareToken(token),
          secretId: stored.id,
        },
      });
      return old;
    });
    if (replaced) await forgetPageShareSecrets(deps.secrets, [replaced]);
    return fileShareUrl(deps.webOrigin, family.name, token);
  } catch (error) {
    await forgetPageShareSecrets(deps.secrets, [stored]);
    // The file went while the token was sealed.
    if (isForeignKeyViolation(error)) throw new IsolationError();
    if (!isUniqueViolation(error)) throw error;
    // Another turn-on won: both callers get the one link that works.
    const winner = await readFileShare(deps, scope, input.artifactId);
    if (winner) return winner;
    throw new FileShareConflictError();
  }
}

/** Removes a link whose token can no longer be read, so a new one can take its place. */
async function takeDeadShare(
  tx: Prisma.TransactionClient,
  shareId: string,
): Promise<PageShareSecret | null> {
  const dead = await tx.artifactShare.findUnique({
    where: { id: shareId },
    select: { secretId: true },
  });
  await tx.artifactShare.deleteMany({ where: { id: shareId } });
  if (!dead?.secretId) return null;
  const secret = await tx.secret.findUnique({
    where: { id: dead.secretId },
    select: { id: true, ciphertext: true },
  });
  await tx.secret.deleteMany({ where: { id: dead.secretId } });
  return secret;
}

/** What the public download needs of a shared file's newest version. */
export type SharedFile = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  name: string;
  mimeType: string;
  size: number;
  storageKey: string;
};

/**
 * The newest version of the file a link opens, or null for any token that does not open one:
 * unknown, malformed, turned off, or left without its sealed token.
 */
export async function readSharedFile(
  prisma: PrismaClient,
  token: string,
): Promise<SharedFile | null> {
  if (fileShareToken(token) !== token) return null;
  const share = await runAsSystem("file share link", () =>
    prisma.artifactShare.findUnique({
      where: { tokenHash: hashFileShareToken(token) },
      select: { rootArtifactId: true, secretId: true },
    }),
  );
  // A link lives only while its sealed token does, whatever removed the token.
  if (!share?.secretId) return null;
  const file = await runAsSystem("file share link", () =>
    prisma.artifact.findFirst({
      where: {
        OR: [{ id: share.rootArtifactId }, { rootArtifactId: share.rootArtifactId }],
        ...LISTED_ARTIFACT,
      },
      orderBy: { version: "desc" },
      select: {
        id: true,
        spaceId: true,
        userId: true,
        botId: true,
        name: true,
        mimeType: true,
        size: true,
        storageKey: true,
      },
    }),
  );
  return file;
}
