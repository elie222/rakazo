import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { bestEffort, getLogger } from "@rakazo/logging";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import {
  normalizeWorkspacePath,
  teamBotWorkspaceDirectory,
  toComputerRef,
} from "../../computers/screens/computer-support.js";
import { RemoteDiskAgentHomeStore } from "../../storage/home-remote-disk.js";
import type { RunContext } from "../assembly/run-context.js";

export async function readStoppedRunFile(ctx: RunContext, storedPath: string, maxBytes: number) {
  const { bot, computer, context, deps, run } = ctx;
  const stored = computer.stored;
  const remoteDiskHome = deps.home instanceof RemoteDiskAgentHomeStore ? deps.home : undefined;
  const canReadProviderSnapshot =
    sandboxKindCapabilities(stored.kind).readStoppedFiles && Boolean(deps.sandbox.readStoppedFile);
  if (
    computer.lazy.ready ||
    computer.kind !== stored.kind ||
    (!canReadProviderSnapshot && !remoteDiskHome)
  )
    return undefined;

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
    bots: { some: { id: bot.id, archivedAt: null } },
  };
  const suspended = await deps.prisma.computer.findFirst({
    where,
    select: {
      homeKey: true,
      homeDiskId: true,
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
  const unchanged = await deps.prisma.computer.findFirst({
    where: {
      ...where,
      homeDiskId: suspended.homeDiskId,
      providerRef: suspended.providerRef,
      screenGeneration: suspended.screenGeneration,
      homeRevision: suspended.homeRevision,
      homeRevisionAt: suspended.homeRevisionAt,
    },
    select: { id: true },
  });
  if (!unchanged) return undefined;
  if (result instanceof SandboxFileTooLargeError) throw result;
  getLogger().info("computer.file_read_without_wake", { "computer.id": stored.id });
  return result;
}
