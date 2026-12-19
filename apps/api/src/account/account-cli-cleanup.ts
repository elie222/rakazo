import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  connectablePersonalCli,
  ownerCliAccountCleanupJob,
  ownerCliProfileRoot,
  savedCliProfileId,
} from "@rakazo/adapters";
import type { SpaceDeletionDeps } from "../spaces/space-deletion.js";

/** The mount can be temporarily disabled. Only a known host login has no files to retire. */
async function needsCliCleanup({ prisma, secrets }: SpaceDeletionDeps, userId: string) {
  if (ownerCliProfileRoot()) return true;
  const credentials = await prisma.userModelCredential.findMany({
    where: { userId },
    select: { provider: true, secretId: true },
  });
  for (const { provider, secretId } of credentials) {
    if (!connectablePersonalCli(provider)?.descriptor.forOwnerHome) continue;
    const row = await prisma.secret.findFirst({
      where: { id: secretId, userId, spaceId: null },
      select: { ciphertext: true },
    });
    // Unknown catalogs still need retirement. The owner job needs only the user ID.
    try {
      if (!row || (await savedCliProfileId(secrets, row.ciphertext, secretId)) !== null)
        return true;
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) return true;
      throw error;
    }
  }
  return false;
}

/** Queue before teardown so a crash after the user is deleted cannot strand their logins. */
export async function queueAccountCliCleanup(deps: SpaceDeletionDeps, userId: string) {
  if (await needsCliCleanup(deps, userId))
    await deps.jobs.enqueue(ownerCliAccountCleanupJob(userId));
}
