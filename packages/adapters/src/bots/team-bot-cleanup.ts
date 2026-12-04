import type {
  AdapterContext,
  AgentHomeStore,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { computerScopeKey, legacyTeamHomeKey, teamComputerUserId } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  isTeamBotFolderName,
  removeComputerWorkspaceDirectories,
  teamBrowserProfileName,
  withCleanupDeadline,
} from "../computers/computer-workspace.js";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import { toComputerRef } from "../computers/screens/computer-support.js";
import { removeAgentHomeFolders } from "../storage/home.js";

type TeamCleanupDeps = {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  dataDir?: string;
};

/**
 * Whether only the server writes this computer's stored home. A computer that can mount the
 * server's home directory, and is set up to, writes it itself.
 */
function serverOwnsTeamHome(sandbox: SandboxProvider, kind: string) {
  const { serverOwnsStoredTeamHome, serverHomeMount } = sandboxKindCapabilities(kind);
  if (!serverOwnsStoredTeamHome) return false;
  return !(serverHomeMount === "optional" && sandbox.describe().capabilities.persistentHome);
}

// The bot is already deleted; whatever this misses is removed when the computer next boots.
const LIVE_CLEANUP_BUDGET_MS = 10_000;
const PROFILE_BUSY_ATTEMPTS = 3;
const PROFILE_BUSY_RETRY_MS = 1_000;

function isBusyError(error: unknown) {
  if (!(error instanceof Error)) return false;
  return (
    (error as NodeJS.ErrnoException).code === "EBUSY" ||
    error.message.includes("Device or resource busy")
  );
}

async function removeProfileOnceClosed(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  name: string,
  context: AdapterContext,
) {
  await retry(
    () =>
      removeComputerWorkspaceDirectories(sandbox, computer, ".browser-profiles", [name], context),
    {
      attempts: PROFILE_BUSY_ATTEMPTS,
      delayMs: PROFILE_BUSY_RETRY_MS,
      retryable: isBusyError,
      signal: context.signal,
    },
  );
}

export async function removeTeamBrowserProfile(
  deps: TeamCleanupDeps,
  botId: string,
  computer: {
    scope: string;
    homeKey: string;
    kind: string;
    providerRef: string | null;
    state: string;
  } | null,
  context: AdapterContext,
) {
  if (computer?.scope !== "team") return;
  const name = teamBrowserProfileName(botId);
  if (!name) return;
  const profileContext = { ...context, botId, screenLeaseId: undefined };
  // Only a running computer is cleaned now, since connecting can start a stopped one; others
  // drop the profile on their next boot. Only a remote provider's stored copy is deleted on
  // the server. See removeTeamBotWorkspace.
  if (computer.providerRef && deps.sandbox.releaseScreen && computer.state === "running") {
    await withCleanupDeadline(profileContext, LIVE_CLEANUP_BUDGET_MS, (cleanupContext) =>
      removeProfileOnceClosed(deps.sandbox, toComputerRef(computer), name, cleanupContext),
    ).catch((error) => {
      // Chromium's helpers can hold the profile's databases open briefly after the stop.
      if (isBusyError(error)) {
        getLogger().warn("team browser profile still open; removed on next boot");
        return;
      }
      getLogger().error("team browser profile cleanup", error);
    });
  }
  if (!serverOwnsTeamHome(deps.sandbox, computer.kind)) return;
  await removeAgentHomeFolders(
    deps.home,
    computer.homeKey,
    ".browser-profiles",
    [name],
    deps.dataDir,
  ).catch((error) => {
    getLogger().error("team browser profile cleanup", error);
  });
}

/** A Team Computer that is not running removes the folder when it next boots. */
export async function removeTeamBotWorkspace(
  deps: TeamCleanupDeps,
  bot: { id: string; spaceId: string; userId: string },
  context: AdapterContext,
) {
  if (!isTeamBotFolderName(bot.id)) return;
  // Look the Space's Team Computer up by scope: a bot moved to its own computer can still have
  // a folder there. The space's Team Computer from before each person got their own still holds
  // the folders and browser profiles of every member's bots from then. Any other team computer
  // in the space drops them on boot (botDeletion).
  const teamUserId = await teamComputerUserId(deps.prisma, bot);
  const [own, legacy] = await Promise.all([
    deps.prisma.computer.findUnique({
      where: {
        scopeKey: computerScopeKey({ mode: "team", spaceId: bot.spaceId, userId: teamUserId }),
      },
    }),
    deps.prisma.computer.findUnique({ where: { homeKey: legacyTeamHomeKey(bot.spaceId) } }),
  ]);
  const profile = teamBrowserProfileName(bot.id);
  if (own) await removeBotFolders(deps, bot.id, own, [["bots", bot.id]], context);
  if (legacy && legacy.id !== own?.id && legacy.scope === "team") {
    await removeBotFolders(
      deps,
      bot.id,
      legacy,
      [["bots", bot.id], ...(profile ? [[".browser-profiles", profile] as const] : [])],
      context,
    );
  }
}

/**
 * Remove deleted bots' folders and browser profiles from the stored home of the space's Team
 * Computer from before each person got their own. Throws when the stored copy could not be
 * saved; bot_deletions keeps the ids, so the caller can retry.
 */
export async function removeDeletedBotsFromLegacyTeamHome(
  deps: TeamCleanupDeps,
  spaceId: string,
  botIds: readonly string[],
) {
  const legacy = await deps.prisma.computer.findUnique({
    where: { homeKey: legacyTeamHomeKey(spaceId) },
  });
  // Only a remote provider's stored copy is written by the server alone; see removeBotFolders.
  if (legacy?.scope !== "team" || !serverOwnsTeamHome(deps.sandbox, legacy.kind)) return;
  const folders = botIds.filter(isTeamBotFolderName);
  const profiles = botIds.flatMap((id) => teamBrowserProfileName(id) ?? []);
  if (folders.length)
    await removeAgentHomeFolders(deps.home, legacy.homeKey, "bots", folders, deps.dataDir);
  if (profiles.length)
    await removeAgentHomeFolders(
      deps.home,
      legacy.homeKey,
      ".browser-profiles",
      profiles,
      deps.dataDir,
    );
}

async function removeBotFolders(
  deps: TeamCleanupDeps,
  botId: string,
  computer: { homeKey: string; kind: string; providerRef: string | null; state: string },
  folders: ReadonlyArray<readonly [".browser-profiles" | "bots", string]>,
  context: AdapterContext,
) {
  // Remote providers keep a stored copy that only the server writes, and replacement computers
  // restore from it. Any other home may be mounted by a running computer, where a bot could
  // swap bots/ for a symlink between the checks and rm, so it is only cleaned inside the computer.
  if (serverOwnsTeamHome(deps.sandbox, computer.kind)) {
    for (const [parent, name] of folders) {
      await removeAgentHomeFolders(deps.home, computer.homeKey, parent, [name], deps.dataDir).catch(
        (error) => {
          getLogger().error("team bot folder cleanup", error);
        },
      );
    }
  }
  if (computer.state !== "running" || !computer.providerRef) return;
  const folderContext = { ...context, botId, screenLeaseId: undefined };
  const ref = toComputerRef(computer);
  await withCleanupDeadline(folderContext, LIVE_CLEANUP_BUDGET_MS, async (cleanupContext) => {
    for (const [parent, name] of folders) {
      await removeComputerWorkspaceDirectories(deps.sandbox, ref, parent, [name], cleanupContext);
    }
  }).catch((error) => {
    getLogger().error("team bot folder cleanup", error);
  });
}
