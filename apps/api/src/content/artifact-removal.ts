import type { ArtifactStore } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { STEP_SCREENSHOT_MIME_TYPES } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  artifactVersionLockIdentity,
  artifactVisibilityFilters,
  assertEditableBotInSpace,
  HIDDEN_ARTIFACT_MIME_TYPES,
  IsolationError,
  isRecordNotFound,
  lockArtifactVersion,
  Prisma,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";

const NOT_STEP_SCREENSHOT = { mimeType: { notIn: STEP_SCREENSHOT_MIME_TYPES } };
const HIDDEN_MIME_TYPES = new Set<string>(HIDDEN_ARTIFACT_MIME_TYPES);

type OwnedFamilyMember = {
  id: string;
  userId: string;
  mimeType: string;
  storageKey: string;
  botId: string | null;
  groupId: string | null;
  name: string;
};

const OWNED_FAMILY_SELECT = {
  id: true,
  userId: true,
  mimeType: true,
  storageKey: true,
  botId: true,
  groupId: true,
  name: true,
} as const;

function familyIsWhollyOwned(members: ReadonlyArray<OwnedFamilyMember>, userId: string): boolean {
  return (
    members.length > 0 &&
    members.every((row) => row.userId === userId && !HIDDEN_MIME_TYPES.has(row.mimeType))
  );
}

/** Names a same-name publish would lock, including the file the person asked to delete. */
function versionLockKeys(
  spaceId: string,
  members: ReadonlyArray<OwnedFamilyMember>,
  anchor: { botId: string | null; groupId: string | null; name: string },
) {
  const rows = anchor.botId ? [...members, { ...anchor, botId: anchor.botId }] : members;
  const keys = new Map<
    string,
    { spaceId: string; botId: string; groupId: string | null; name: string }
  >();
  for (const row of rows) {
    if (!row.botId) continue;
    const key = { spaceId, botId: row.botId, groupId: row.groupId, name: row.name };
    keys.set(artifactVersionLockIdentity(key), key);
  }
  return [...keys.values()].sort((a, b) => {
    const left = artifactVersionLockIdentity(a);
    const right = artifactVersionLockIdentity(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/**
 * Deletes a file family only when every version belongs to the caller and none is a file the
 * chat keeps for itself. The storage manager calls this from whatever Space Settings opened, so
 * the family's own Space is checked and used for the delete.
 */
export async function deleteWhollyOwnedArtifactFamily(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  actor: Actor,
  artifactId: string,
) {
  const userId = actor.userId;
  const anchor = await runAsSystem("find a stored file its owner asked to delete", () =>
    deps.prisma.artifact.findFirst({
      where: { id: artifactId, userId },
      select: {
        id: true,
        rootArtifactId: true,
        spaceId: true,
        mimeType: true,
        botId: true,
        groupId: true,
        name: true,
      },
    }),
  );
  if (!anchor || HIDDEN_MIME_TYPES.has(anchor.mimeType)) throw new IsolationError();
  const rootId = anchor.rootArtifactId ?? anchor.id;
  const where = {
    spaceId: anchor.spaceId,
    OR: [{ id: rootId }, { rootArtifactId: rootId }],
  };
  // Hold the family's version locks across the ownership check and the delete. A teammate's
  // same-name upload waits, and a version that landed first is refused before any blob goes.
  await runAsTenant({ spaceId: anchor.spaceId, userId }, () =>
    deps.prisma.$transaction(
      async (tx) => {
        const preview = await tx.artifact.findMany({ where, select: OWNED_FAMILY_SELECT });
        const keys = versionLockKeys(anchor.spaceId, preview, anchor);
        const locked = new Set<string>();
        for (const key of keys) {
          await lockArtifactVersion(tx, key);
          locked.add(artifactVersionLockIdentity(key));
        }
        const members = await tx.artifact.findMany({ where, select: OWNED_FAMILY_SELECT });
        const unseen = versionLockKeys(anchor.spaceId, members, anchor).some(
          (key) => !locked.has(artifactVersionLockIdentity(key)),
        );
        if (unseen || !familyIsWhollyOwned(members, userId)) throw new IsolationError();
        const membership = await tx.spaceMember.findFirst({
          where: { spaceId: anchor.spaceId, userId },
          select: { userId: true },
        });
        if (!membership) throw new IsolationError();
        const root = members.find((row) => row.id === rootId);
        if (!root) throw new IsolationError();
        const owner = { ...actor, spaceId: anchor.spaceId };
        for (const row of [...members.filter((row) => row.id !== rootId), root]) {
          await removeArtifactBlob(deps.artifacts, owner, row);
          await tx.artifact.delete({ where: { id: row.id } });
        }
      },
      { timeout: 60_000 },
    ),
  );
}

type ArtifactMember = { id: string; storageKey: string; botId: string | null };

// Delete each blob before its row, and the root only while it has no versions.
export async function deleteArtifactFamily(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  actor: Actor,
  input: { familyId: string },
) {
  const visibility = await artifactVisibilityFilters(deps.prisma, actor);
  const anchor = await deps.prisma.artifact.findFirst({
    where: { id: input.familyId, spaceId: actor.spaceId, AND: visibility, ...NOT_STEP_SCREENSHOT },
    select: { id: true, rootArtifactId: true, botId: true, memberUserId: true },
  });
  if (!anchor) throw new IsolationError();
  if (anchor.botId && anchor.memberUserId === null)
    await assertEditableBotInSpace(deps.prisma, actor, anchor.botId);
  const rootId = anchor.rootArtifactId ?? anchor.id;
  for (;;) {
    const members = await deps.prisma.artifact.findMany({
      take: 2,
      where: {
        spaceId: actor.spaceId,
        AND: visibility,
        OR: [{ id: rootId }, { rootArtifactId: rootId }],
      },
      select: { id: true, storageKey: true, botId: true },
    });
    const child = members.find((row) => row.id !== rootId);
    if (child) {
      await removeArtifactBlob(deps.artifacts, actor, child);
      await deleteArtifactRowIfPresent(deps.prisma, child.id);
      continue;
    }
    const [root] = members;
    if (!root) return { ok: true as const };
    const outcome = await deleteArtifactRootIfChildless(deps, actor, root);
    if (outcome === "has-child") continue;
    return { ok: true as const };
  }
}

async function deleteArtifactRootIfChildless(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  actor: Actor,
  root: ArtifactMember,
): Promise<"deleted" | "gone" | "has-child"> {
  let outcome: "deleted" | "gone" | "has-child" = "gone";
  await deps.prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM "artifacts" WHERE id = ${root.id} FOR UPDATE
    `);
    if (locked.length === 0) {
      outcome = "gone";
      return;
    }
    const child = await tx.artifact.findFirst({
      where: { rootArtifactId: root.id },
      select: { id: true },
    });
    if (child) {
      outcome = "has-child";
      return;
    }
    await removeArtifactBlob(deps.artifacts, actor, root);
    try {
      await tx.artifact.delete({ where: { id: root.id } });
    } catch (error) {
      if (isRecordNotFound(error)) {
        outcome = "gone";
        return;
      }
      throw error;
    }
    outcome = "deleted";
  });
  return outcome;
}

async function removeArtifactBlob(
  artifacts: ArtifactStore,
  actor: Actor,
  member: ArtifactMember,
): Promise<void> {
  try {
    await artifacts.remove(
      member.storageKey,
      createAdapterContext(actor, member.botId ?? member.id, `artifact-delete:${member.id}`),
    );
  } catch (error) {
    if (isAlreadyRemoved(error)) return;
    throw error;
  }
}

function isAlreadyRemoved(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error ? error.code : undefined;
  const name = "name" in error ? error.name : undefined;
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "NoSuchKey" ||
    name === "NotFound" ||
    name === "NoSuchKey"
  );
}

async function deleteArtifactRowIfPresent(
  prisma: Pick<PrismaClient, "artifact">,
  id: string,
): Promise<void> {
  try {
    await prisma.artifact.delete({ where: { id } });
  } catch (error) {
    if (isRecordNotFound(error)) return;
    throw error;
  }
}
