import type { PageShareSecret } from "../artifacts/page-shares.js";
import type { Prisma } from "../database/client.js";

/**
 * Ends the download links of the files matched and deletes their sealed tokens. Deleting files
 * or their owners any way other than one family at a time (a group going, an account leaving)
 * must do this first, or the cascade leaves the secrets behind. Returns the deleted secrets, so
 * once the transaction commits the caller can remove them from a remote secret store too.
 */
export async function deleteArtifactShareSecrets(
  tx: Prisma.TransactionClient,
  shares: Prisma.ArtifactShareWhereInput,
): Promise<PageShareSecret[]> {
  const secrets = await tx.secret.findMany({
    where: { artifactShare: { is: shares } },
    select: { id: true, ciphertext: true },
  });
  // Locks and removes the links, so a download after this finds nothing.
  await tx.artifactShare.deleteMany({ where: shares });
  await tx.secret.deleteMany({ where: { id: { in: secrets.map((secret) => secret.id) } } });
  return secrets;
}
