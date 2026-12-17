import type { ComputerFileEntry } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { computerServesBot } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import {
  normalizeWorkspacePath,
  teamBotWorkspaceDirectory,
  toComputerRef,
} from "../../computers/screens/computer-support.js";
import { RemoteDiskAgentHomeStore } from "../../storage/home-remote-disk.js";
import type { RunContext } from "../assembly/run-context.js";

async function loadStoppedComputerForRead(ctx: RunContext, canReadProviderSnapshot: boolean) {
  const { bot, computer, deps, run } = ctx;
  const stored = computer.stored;
  const remoteDiskHome = deps.home instanceof RemoteDiskAgentHomeStore ? deps.home : undefined;
  if (
    computer.lazy.ready ||
    computer.kind !== stored.kind ||
    (!canReadProviderSnapshot && !remoteDiskHome)
  )
    return undefined;

  const stateFilter = remoteDiskHome
    ? canReadProviderSnapshot
      ? {
          OR: [
            { homeDiskId: { not: null }, state: { in: ["suspended", "stopped"] } },
            { homeDiskId: null, state: "suspended", providerRef: { not: null } },
          ],
        }
      : { homeDiskId: { not: null }, state: { in: ["suspended", "stopped"] } }
    : { state: "suspended", providerRef: { not: null } };

  const where = {
    id: stored.id,
    spaceId: run.spaceId,
    scope: stored.scope,
    kind: stored.kind,
    ...stateFilter,
    restorePending: false,
    maintenanceId: null,
    controlLeaseId: null,
    AND: [computerServesBot(bot.id)],
  };
  const suspended = await deps.prisma.computer.findFirst({
    where,
    select: {
      homeKey: true,
      homeDiskId: true,
      homeDiskMountTokenId: true,
      controlHolder: true,
      kind: true,
      providerRef: true,
      screenGeneration: true,
      homeRevision: true,
      homeRevisionAt: true,
    },
  });
  if (!suspended) return undefined;

  // Migrated computers read authoritatively from their remote disk; unmigrated suspended computers
  // keep using the provider's stopped snapshot (e.g. Boat) without waking the VM.
  const useRemoteDisk = Boolean(remoteDiskHome && suspended.homeDiskId);
  if (!useRemoteDisk && !suspended.providerRef) return undefined;
  if (useRemoteDisk) {
    // An active mount token means the VM never cleanly unmounted, so the remote disk may miss
    // buffered writes. Fall back to waking the VM instead of serving stale data.
    if (suspended.homeDiskMountTokenId) return undefined;
    // On a provider that keeps its own disk (e.g. Boat), an unmounted fallback guest may have
    // suspended after a skipped checkpoint with newer files on Boat than on the remote disk.
    if (suspended.providerRef && canReadProviderSnapshot) {
      if (!suspended.homeRevisionAt || suspended.homeRevision === "empty") return undefined;
      if (suspended.controlHolder === "user") return undefined;
      const computerBots = await deps.prisma.bot.findMany({
        where: { computerId: stored.id },
        select: { id: true },
      });
      const botIds = [...new Set([bot.id, ...computerBots.map((entry) => entry.id)])];
      const [newerRun, newerTakeover] = await Promise.all([
        deps.prisma.run.findFirst({
          where: {
            id: { not: run.id },
            botId: { in: botIds },
            updatedAt: { gt: suspended.homeRevisionAt },
          },
          select: { id: true },
        }),
        deps.prisma.event.findFirst({
          where: {
            spaceId: run.spaceId,
            createdAt: { gt: suspended.homeRevisionAt },
            type: "computer.takeover.granted",
            botId: { in: botIds },
          },
          select: { id: true },
        }),
      ]);
      if (newerRun || newerTakeover) return undefined;
    }
  }

  const unchanged = async () =>
    Boolean(
      await deps.prisma.computer.findFirst({
        where: {
          ...where,
          homeDiskId: suspended.homeDiskId,
          providerRef: suspended.providerRef,
          screenGeneration: suspended.screenGeneration,
          homeRevision: suspended.homeRevision,
          homeRevisionAt: suspended.homeRevisionAt,
        },
        select: { id: true },
      }),
    );

  return { stored, suspended, remoteDiskHome, useRemoteDisk, unchanged };
}

export async function readStoppedRunFile(ctx: RunContext, storedPath: string, maxBytes: number) {
  const { bot, computer, context, deps } = ctx;
  const path = normalizeWorkspacePath(storedPath);
  // Normal startup materializes attachments and removes deleted bots' folders. The provider's
  // snapshot predates that work, so use only ordinary files in this bot's home or shared files.
  if (
    !path ||
    path.split("/").includes("attachments") ||
    (computer.mode === "team" &&
      !path.startsWith(`${teamBotWorkspaceDirectory(bot.id)}/`) &&
      !path.startsWith("shared/"))
  )
    return undefined;

  const canReadProviderSnapshot = Boolean(
    sandboxKindCapabilities(computer.stored.kind).readStoppedFiles && deps.sandbox.readStoppedFile,
  );
  const resolved = await loadStoppedComputerForRead(ctx, canReadProviderSnapshot);
  if (!resolved) return undefined;
  const { stored, suspended, remoteDiskHome, useRemoteDisk, unchanged } = resolved;

  const result = await getLogger().withContext({ "computer.id": stored.id }, () =>
    bestEffort(
      "read stopped computer file",
      (useRemoteDisk
        ? remoteDiskHome!.readStoppedFile(suspended.homeKey, path, context, { maxBytes })
        : deps.sandbox.readStoppedFile?.(toComputerRef(suspended), path, context, {
            maxBytes,
            savedAt:
              suspended.homeRevision === "empty"
                ? undefined
                : (suspended.homeRevisionAt ?? undefined),
          })
      )?.catch((error: unknown) => {
        if (error instanceof SandboxFileTooLargeError) return error;
        throw error;
      }),
    ),
  );
  context.signal.throwIfAborted();
  if (!result) return undefined;

  // Discard a snapshot read if another caller woke, reset, migrated, or moved the computer.
  if (!(await unchanged())) return undefined;
  if (result instanceof SandboxFileTooLargeError) throw result;
  getLogger().info("computer.file_read_without_wake", { "computer.id": stored.id });
  return result;
}

export async function listStoppedRunFiles(
  ctx: RunContext,
  storedDirPath: string,
): Promise<ComputerFileEntry[] | undefined> {
  const { bot, computer, context, deps } = ctx;
  const path = normalizeWorkspacePath(storedDirPath);
  const botDir = teamBotWorkspaceDirectory(bot.id);
  if (
    path.split("/").includes("attachments") ||
    (computer.mode === "team" &&
      path !== botDir &&
      !path.startsWith(`${botDir}/`) &&
      path !== "shared" &&
      !path.startsWith("shared/"))
  )
    return undefined;

  const canReadProviderSnapshot = Boolean(
    sandboxKindCapabilities(computer.stored.kind).readStoppedFiles && deps.sandbox.listStoppedFiles,
  );
  const resolved = await loadStoppedComputerForRead(ctx, canReadProviderSnapshot);
  if (!resolved) return undefined;
  const { stored, suspended, remoteDiskHome, useRemoteDisk, unchanged } = resolved;

  const result = await getLogger().withContext({ "computer.id": stored.id }, () =>
    bestEffort(
      "list stopped computer files",
      useRemoteDisk
        ? remoteDiskHome!.listStoppedFiles(suspended.homeKey, path, context)
        : deps.sandbox.listStoppedFiles?.(toComputerRef(suspended), path, context, {
            savedAt:
              suspended.homeRevision === "empty"
                ? undefined
                : (suspended.homeRevisionAt ?? undefined),
          }),
    ),
  );
  context.signal.throwIfAborted();
  if (!result) return undefined;

  if (!(await unchanged())) return undefined;
  getLogger().info("computer.file_list_without_wake", { "computer.id": stored.id });
  return result;
}
