import { StorageFullError, storageHasRoom } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";

/**
 * Bytes a person's files take: every artifact version they own across all their Spaces, plus the
 * stored revision of each bot computer home they own where its size is known (object storage;
 * a home saved before sizes were recorded counts once it is next saved). A home whose stored
 * copy was removed no longer counts, even if a size was left on the row.
 */
export async function userStorageUsedBytes(
  prisma: Pick<PrismaClient, "artifact" | "computer">,
  userId: string,
): Promise<number> {
  const [artifacts, homes] = await runAsSystem("sum one person's stored files across Spaces", () =>
    Promise.all([
      prisma.artifact.aggregate({ where: { userId }, _sum: { size: true } }),
      prisma.computer.aggregate({
        where: { userId, homeStorageId: { not: null }, homeStorageRevision: { not: null } },
        _sum: { homeStorageBytes: true },
      }),
    ]),
  );
  return (artifacts._sum.size ?? 0) + Number(homes._sum.homeStorageBytes ?? 0n);
}

/**
 * Refuses a file that would not fit in the person's limit. The check reads the total before the
 * write, so concurrent uploads can overshoot by their own sizes; that is accepted. `reservedBytes`
 * is usage this operation has already admitted but not inserted yet (an import's earlier files),
 * so one operation cannot overshoot by forgetting its own files. No limit, no query.
 */
export async function assertUserStorageAvailable(
  prisma: Pick<PrismaClient, "artifact" | "computer">,
  userId: string,
  limitBytes: number | undefined,
  addBytes: number,
  reservedBytes = 0,
): Promise<void> {
  if (limitBytes === undefined) return;
  const used = (await userStorageUsedBytes(prisma, userId)) + reservedBytes;
  if (!storageHasRoom(used, limitBytes, addBytes)) throw new StorageFullError(used, limitBytes);
}
