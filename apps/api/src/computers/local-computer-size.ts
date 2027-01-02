import type { Actor, LocalComputerSize, LocalComputerSizeSetting } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { accountPreferencesChangesScope } from "@rakazo/db";
import type { RouterDeps } from "../router.js";

type Deps = Pick<RouterDeps, "prisma" | "sandbox" | "events">;
type Account = Pick<Actor, "userId">;

/** The size this account's bots' VMs start at, or null where its bots have no VM to size. */
export async function getLocalComputerSize(
  { prisma, sandbox }: Deps,
  { userId }: Account,
): Promise<LocalComputerSizeSetting | null> {
  // Asked first, since it re-reads which provider is selected.
  const kind = await sandbox.provisionKind?.();
  const { id, capabilities } = sandbox.describe();
  const { localSizes } = capabilities;
  // Bots can also work on the Mac itself, which has no size to choose.
  if (!localSizes || (kind && kind !== id)) return null;
  const { localComputerMemoryGb: memoryGb, localComputerCpus: cpus } =
    await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { localComputerMemoryGb: true, localComputerCpus: true },
    });
  return {
    saved: { memoryGb, cpus },
    options: {
      ...localSizes,
      memoryGb: withSaved(localSizes.memoryGb, memoryGb),
      cpus: withSaved(localSizes.cpus, cpus),
    },
  };
}

/** A size chosen before the host changed still shows as what is saved. */
function withSaved(offered: number[], saved: number | null) {
  return saved === null || offered.includes(saved)
    ? offered
    : [...offered, saved].sort((a, b) => a - b);
}

/** Saves only the values given, so a page showing an older size cannot undo a newer choice. */
export async function saveLocalComputerSize(
  deps: Deps,
  account: Account,
  { memoryGb, cpus }: Partial<LocalComputerSize>,
) {
  const setting = await getLocalComputerSize(deps, account);
  if (!setting) throw new ClientError("NOT_FOUND", "Computers here have no size to choose");
  const { options } = setting;
  if ((memoryGb && !options.memoryGb.includes(memoryGb)) || (cpus && !options.cpus.includes(cpus)))
    throw new ClientError("BAD_REQUEST", "That computer size is not offered");
  await deps.prisma.user.update({
    where: { id: account.userId },
    data: { localComputerMemoryGb: memoryGb, localComputerCpus: cpus },
  });
  await deps.events.publishSpaceChange?.(
    accountPreferencesChangesScope(account.userId),
    "preferences",
  );
  return { ok: true as const };
}
