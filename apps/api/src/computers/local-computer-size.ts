import type {
  Actor,
  LocalComputerSize,
  LocalComputerSizeOptions,
  LocalComputerSizeSetting,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  accountPreferencesChangesScope,
  assertCanChangeBot,
  assertCanChangeLockedBot,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import { getComputerBot } from "./computer-control.js";

type Deps = Pick<RouterDeps, "prisma" | "sandbox" | "events">;
type Account = Pick<Actor, "userId">;
type SizeColumns = { localComputerMemoryGb: number | null; localComputerCpus: number | null };

/** The size this account's bots' VMs start at, or null where its bots have no VM to size. */
export async function getLocalComputerSize(
  deps: Deps,
  account: Account,
): Promise<LocalComputerSizeSetting | null> {
  const found = await readAccount(deps, account);
  return found && settingOf(found.localSizes, found.user);
}

async function readAccount({ prisma, sandbox }: Deps, { userId }: Account) {
  // Asked first, since it re-reads which provider is selected.
  const kind = await sandbox.provisionKind?.();
  const { id, capabilities } = sandbox.describe();
  const { localSizes } = capabilities;
  // Bots can also work on the Mac itself, which has no size to choose.
  if (!localSizes || (kind && kind !== id)) return null;
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { localComputerMemoryGb: true, localComputerCpus: true },
  });
  return { localSizes, user };
}

/** Saves only the values given, so a page showing an older size cannot undo a newer choice. */
export async function saveLocalComputerSize(
  deps: Deps,
  account: Account,
  size: Partial<LocalComputerSize>,
) {
  assertOffered(await getLocalComputerSize(deps, account), size);
  await deps.prisma.user.update({ where: { id: account.userId }, data: columnsOf(size) });
  await deps.events.publishSpaceChange?.(
    accountPreferencesChangesScope(account.userId),
    "preferences",
  );
  return { ok: true as const };
}

/** The size this bot's own computer starts at, or null while it has none of its own to size. */
export async function getBotComputerSize(
  deps: Deps,
  actor: Actor,
  botId: string,
): Promise<LocalComputerSizeSetting | null> {
  const bot = await getComputerBot(deps, actor, botId);
  await assertCanChangeBot(deps.prisma, actor, bot);
  if (bot.computer?.scope !== "dedicated") return null;
  const owner = await readAccount(deps, bot.computer);
  if (!owner) return null;
  const { localSizes, user } = owner;
  const defaults = {
    memoryGb: user.localComputerMemoryGb ?? localSizes.defaults.memoryGb,
    cpus: user.localComputerCpus ?? localSizes.defaults.cpus,
  };
  return settingOf({ ...localSizes, defaults }, bot);
}

/** Like the account's: saves only the values given. */
export async function saveBotComputerSize(
  deps: Deps,
  actor: Actor,
  { botId, ...size }: Partial<LocalComputerSize> & { botId: string },
) {
  assertOffered(await getBotComputerSize(deps, actor, botId), size);
  await deps.prisma.$transaction(async (tx) => {
    await assertCanChangeLockedBot(tx, actor, botId);
    await tx.bot.update({ where: { id: botId }, data: columnsOf(size) });
  });
  // Everyone who can edit the bot sees its size, not only the account that changed it.
  await deps.events.publishSpaceChange?.(actor.spaceId, "computerUpdates");
  return { ok: true as const };
}

/** What is offered always includes what is saved, even when this Mac no longer offers it. */
function settingOf(options: LocalComputerSizeOptions, row: SizeColumns): LocalComputerSizeSetting {
  const saved = { memoryGb: row.localComputerMemoryGb, cpus: row.localComputerCpus };
  const withSaved = (offered: number[], value: number | null) =>
    value === null || offered.includes(value) ? offered : [...offered, value].sort((a, b) => a - b);
  return {
    saved,
    options: {
      ...options,
      memoryGb: withSaved(options.memoryGb, saved.memoryGb),
      cpus: withSaved(options.cpus, saved.cpus),
    },
  };
}

function columnsOf({ memoryGb, cpus }: Partial<LocalComputerSize>): Partial<SizeColumns> {
  return { localComputerMemoryGb: memoryGb, localComputerCpus: cpus };
}

function assertOffered(
  setting: LocalComputerSizeSetting | null,
  { memoryGb, cpus }: Partial<LocalComputerSize>,
) {
  if (!setting) throw new ClientError("NOT_FOUND", "Computers here have no size to choose");
  const { options } = setting;
  if ((memoryGb && !options.memoryGb.includes(memoryGb)) || (cpus && !options.cpus.includes(cpus)))
    throw new ClientError("BAD_REQUEST", "That computer size is not offered");
}
