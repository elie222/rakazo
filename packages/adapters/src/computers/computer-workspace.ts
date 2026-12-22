import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  ComputerRef,
  PortableFile,
  SandboxProvider,
  StreamedPortableFile,
  WorkspaceDirectoryRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import {
  SandboxRateLimitError,
  SandboxSnapshotPendingError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
  WorkspaceSaveFailedError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import type { ComputerMode } from "@rakazo/contracts";
import { browserProfilePathForScreen } from "@rakazo/core/node/desktop-runtime";
import { parseScreenLeaseId } from "@rakazo/core/node/screen-lease";
import type { PrismaClient } from "@rakazo/db";
import { assertLeaseHeld, LeaseHeldError, withLease } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { createStagingDirectory, LocalAgentHomeStore } from "../storage/home.js";
import { DEFAULT_HOME_ARCHIVE_LIMITS, packHome } from "../storage/home-archive.js";
import type { StoredParts } from "../storage/home-incremental.js";
import { HomeSaveConflictError, ObjectAgentHomeStore } from "../storage/home-object-store.js";
import type { ExportClaim } from "../storage/home-records.js";
import { RemoteDiskAgentHomeStore } from "../storage/home-remote-disk.js";
import {
  shouldSkipPortableWorkspaceFile,
  WORKSPACE_SAVE_LIMITS,
} from "../storage/workspace-save-policy.js";
import { stagingPeers, workspaceStaging, writeStagedChunk } from "../storage/workspace-staging.js";
import type { ComputerDisk } from "./computer-disk.js";
import {
  checkSaveBackoff,
  diskUpdate,
  measureComputerDisk,
  SAVE_LIMIT_RETRY_MS,
  saveLimitDisk,
} from "./computer-disk.js";
import { exportClaim, keepExportClaim } from "./computer-execution-lease.js";
import {
  isSandboxDamagedError,
  isSandboxGoneError,
  isSandboxPausedError,
} from "./sandbox/sandbox-errors.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";
import { BrowserStillRunningError } from "./screens/computer-screens.js";
import { normalizeWorkspacePath, teamBotWorkspaceDirectory } from "./screens/computer-support.js";
import type { StreamAttempt } from "./stored-file-export.js";
import { nextStreamAttempt, StoredFileExport } from "./stored-file-export.js";
import { ExportCacheMiss, WorkspaceExport } from "./workspace-export.js";

export {
  shouldSkipPortableWorkspaceFile,
  WORKSPACE_SAVE_LIMITS,
} from "../storage/workspace-save-policy.js";

export {
  batchesOf,
  PORTABLE_TRANSFER_BATCH_BYTES,
  PortableFileBatcher,
  writePortableFilesInBatches,
} from "./portable-file-batches.js";

/** The computer already reads and writes the stored home directly, so there is nothing to copy. */
export async function homeIsMounted(
  home: AgentHomeStore,
  sandbox: SandboxProvider,
  computer: ComputerRef,
  context: AdapterContext,
) {
  if (!(home instanceof LocalAgentHomeStore)) return false;
  const { serverHomeMount, remoteDiskMount } = sandboxKindCapabilities(computer.kind);
  // A remote POSIX disk mounted inside the sandbox holds the live home directly.
  if (home instanceof RemoteDiskAgentHomeStore) {
    return (
      remoteDiskMount === "in-guest" && (await sandbox.hasMountedHome?.(computer, context)) === true
    );
  }
  // An "always" computer mounts the server's home directory whichever store keeps it.
  if (serverHomeMount === "always") return true;
  // Object-backed homes must hydrate and export even when a claim was configured.
  if (home.describe().id !== "local-fs") return false;
  return (
    serverHomeMount === "optional" && (await sandbox.hasMountedHome?.(computer, context)) === true
  );
}

export async function restoreComputerWorkspace(
  home: AgentHomeStore,
  sandbox: SandboxProvider,
  homeKey: string,
  computer: ComputerRef,
  context: AdapterContext,
): Promise<void> {
  // Server-mounted homes (Docker) backed by a remote disk were already hydrated atomically into
  // DATA_DIR/homes/<homeKey> before provision; importing again would not remove stale files.
  if (
    home instanceof RemoteDiskAgentHomeStore &&
    sandboxKindCapabilities(computer.kind).serverHomeMount === "always"
  ) {
    return;
  }
  if (await homeIsMounted(home, sandbox, computer, context)) return;
  const files = home.exportHome(homeKey, context);

  const source =
    home instanceof LocalAgentHomeStore && !(home instanceof RemoteDiskAgentHomeStore)
      ? new RestoreFiles(
          files,
          home.exportRoot(homeKey, context.signal),
          context.signal,
          home instanceof ObjectAgentHomeStore &&
            sandboxKindCapabilities(computer.kind).streamedWorkspaceArchive
            ? () => home.storedArchive(homeKey, context.signal)
            : undefined,
        )
      : files;
  await sandbox.importWorkspace(computer, source, context);
}

export class RestoreFiles implements AsyncIterable<PortableFile> {
  constructor(
    private readonly files: AsyncIterable<PortableFile>,
    private readonly roots: AsyncIterable<string>,
    private readonly signal: AbortSignal,
    private readonly stored?: () => Promise<AsyncIterable<Uint8Array> | undefined>,
  ) {}
  async *archive(reuse?: ReadonlySet<string>) {
    const archive = await this.stored?.();
    if (archive) return yield* archive;
    for await (const root of this.roots) {
      // A lower save cap must never truncate a previously accepted revision.
      const limits = DEFAULT_HOME_ARCHIVE_LIMITS;
      yield* packHome(
        root,
        limits,
        { maxBytes: limits.maxBytes, maxFiles: limits.maxEntries },
        () => this.signal.throwIfAborted(),
        reuse,
      );
    }
  }
  [Symbol.asyncIterator]() {
    return this.files[Symbol.asyncIterator]();
  }
}

export async function ensureComputerWorkspaceLayout(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  scope: ComputerMode,
  botId: string | undefined,
  context: AdapterContext,
): Promise<void> {
  if (scope !== "team" || !botId) return;
  await manageComputerWorkspaceDirectories(
    sandbox,
    computer,
    { action: "ensure", paths: ["shared", teamBotWorkspaceDirectory(botId)] },
    context,
  );
}

const TEAM_BOT_FOLDER_NAME = /^[A-Za-z0-9_-]+$/;

/** A bot id that names exactly one folder under bots/ on a Team Computer. */
export function isTeamBotFolderName(botId: string) {
  return TEAM_BOT_FOLDER_NAME.test(botId);
}

/** The bot's browser profile folder under .browser-profiles on a Team Computer. */
export function teamBrowserProfileName(botId: string) {
  const name = path.posix.basename(browserProfilePathForScreen(botId));
  if (!/^chromium-bot-[0-9a-f]{32}$/.test(name)) return null;
  return name;
}

const REMOVE_CONTAINED_DIRECTORIES = [
  'parent="$1"',
  "shift",
  'case "$parent" in',
  "  .browser-profiles) pattern='^chromium-bot-[0-9a-f]{32}$' ;;",
  "  bots) pattern='^[A-Za-z0-9_-]+$' ;;",
  '  *) echo "folder escapes the team home" >&2; exit 1 ;;',
  "esac",
  'if [ -L "$parent" ]; then echo "folder escapes the team home" >&2; exit 1; fi',
  "remove_one() {",
  '  name="$1"',
  '  if [[ ! "$name" =~ $pattern ]]; then echo "folder escapes the team home" >&2; return 1; fi',
  '  target="$parent/$name"',
  '  if [ ! -e "$target" ] && [ ! -L "$target" ]; then return 0; fi',
  '  if [ -L "$target" ]; then rm -- "$target"; return; fi',
  '  if [ ! -d "$target" ]; then echo "folder escapes the team home" >&2; return 1; fi',
  '  resolved_parent=$(cd -- "$parent" && pwd -P)',
  '  resolved_target=$(cd -- "$target" && pwd -P)',
  '  case "$resolved_target" in',
  '    "$resolved_parent/$name") ;;',
  '    *) echo "folder escapes the team home" >&2; return 1 ;;',
  "  esac",
  // Go's module cache has read-only folders. Only folders need write access to empty them; file
  // modes stay, since a hard link can share a file with the rest of the home. find does not
  // follow links.
  '  find "$target" -type d ! -perm -0200 -exec chmod u+w {} + 2>/dev/null || true',
  '  rm -rf -- "$target"',
  "}",
  "status=0",
  'for name in "$@"; do remove_one "$name" || status=1; done',
  'exit "$status"',
].join("\n");

/**
 * Delete folders on the computer. Each name is checked on its own: a symlinked parent is
 * refused, a final symlink is unlinked, and one refused name does not stop the rest.
 */
export async function removeComputerWorkspaceDirectories(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  parent: ".browser-profiles" | "bots",
  names: readonly string[],
  context: AdapterContext,
): Promise<void> {
  if (sandbox.workspaceDirectories) {
    await sandbox.workspaceDirectories(
      computer,
      { action: "remove", parent, names: [...names] },
      context,
    );
    return;
  }
  let exitCode: number | undefined;
  let stderr = "";
  for await (const event of sandbox.execute(
    computer,
    {
      argv: ["bash", "-eu", "-c", REMOVE_CONTAINED_DIRECTORIES, "bash", parent, ...names],
      cwd: ".",
    },
    context,
  )) {
    if (event.type === "stderr") stderr += event.data;
    if (event.type === "exit") exitCode = event.code;
  }
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || "workspace folder cleanup failed");
  }
}

const DELETED_BOT_FOLDER_BATCH = 200;
const DELETED_BOT_FOLDER_BUDGET_MS = 20_000;

/**
 * Remove folders and browser profiles left by bots deleted while this Team Computer was asleep
 * or unreachable. Waits at most budgetMs; anything left is retried on a later boot.
 */
export async function removeDeletedBotWorkspaces(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  computer: ComputerRef,
  spaceId: string,
  context: AdapterContext,
  budgetMs = DELETED_BOT_FOLDER_BUDGET_MS,
): Promise<void> {
  await withCleanupDeadline(context, budgetMs, (cleanupContext) =>
    removeDeletedBotFolders(deps, computer, spaceId, cleanupContext),
  );
}

/**
 * Run best-effort cleanup for at most budgetMs. Its commands are aborted at the deadline, and
 * a provider that ignores the abort still cannot hold the caller past it. Running out of time is
 * not a failure: every boot lists deleted bots' folders again and removes what is left.
 */
export async function withCleanupDeadline(
  context: AdapterContext,
  budgetMs: number,
  work: (context: AdapterContext) => Promise<void>,
): Promise<void> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error("computer cleanup ran out of time")),
    budgetMs,
  );
  const expired = new Promise<void>((resolve) => {
    deadline.signal.addEventListener(
      "abort",
      () => {
        getLogger().warn("computer cleanup ran out of time");
        resolve();
      },
      { once: true },
    );
  });
  const signal = AbortSignal.any([context.signal, deadline.signal]);
  try {
    await Promise.race([work({ ...context, signal }), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function removeDeletedBotFolders(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  computer: ComputerRef,
  spaceId: string,
  context: AdapterContext,
) {
  // Work follows what is still on the computer, not the space's whole deletion history, so
  // every boot makes progress on the leftovers.
  const present = new Set(await listTeamBotEntries(deps.sandbox, computer, context));
  if (!present.size) return;
  const deleted = await deps.prisma.botDeletion.findMany({
    where: { spaceId },
    select: { id: true },
  });
  const folders: string[] = [];
  const profiles: string[] = [];
  for (const { id } of deleted) {
    if (!isTeamBotFolderName(id)) continue;
    if (present.has(`bots/${id}`)) folders.push(id);
    const profile = teamBrowserProfileName(id);
    if (profile && present.has(`.browser-profiles/${profile}`)) profiles.push(profile);
  }
  for (const [parent, names] of [
    ["bots", folders],
    [".browser-profiles", profiles],
  ] as const) {
    for (let start = 0; start < names.length; start += DELETED_BOT_FOLDER_BATCH) {
      if (context.signal.aborted) return;
      await removeComputerWorkspaceDirectories(
        deps.sandbox,
        computer,
        parent,
        names.slice(start, start + DELETED_BOT_FOLDER_BATCH),
        context,
      ).catch((error) => {
        // The deadline's own warning covers a removal it cut short.
        if (context.signal.aborted) return;
        getLogger().error("team bot folder cleanup", error);
      });
    }
  }
}

// A shell glob also lists the symlinks some provider file listings leave out.
const LIST_TEAM_BOT_ENTRIES = [
  "for dir in bots .browser-profiles; do",
  '  if [ ! -d "$dir" ] || [ -L "$dir" ]; then continue; fi',
  '  for entry in "$dir"/*; do',
  '    if [ -e "$entry" ] || [ -L "$entry" ]; then printf \'%s\\n\' "$entry"; fi',
  "  done",
  "done",
].join("\n");

async function listTeamBotEntries(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  context: AdapterContext,
): Promise<string[]> {
  let exitCode: number | undefined;
  let stdout = "";
  let stderr = "";
  if (sandbox.workspaceDirectories)
    return sandbox.workspaceDirectories(computer, { action: "list" }, context);
  for await (const event of sandbox.execute(
    computer,
    { argv: ["bash", "-eu", "-c", LIST_TEAM_BOT_ENTRIES], cwd: "." },
    context,
  )) {
    if (event.type === "stdout") stdout += event.data;
    if (event.type === "stderr") stderr += event.data;
    if (event.type === "exit") exitCode = event.code;
  }
  if (exitCode !== 0) throw new Error(stderr.trim() || "workspace folder listing failed");
  return stdout.split("\n").filter(Boolean);
}

/** Exclude deleted bots' workspaces and browser profiles even before guest cleanup. */
export async function deletedTeamBotFolders(
  prisma: Pick<PrismaClient, "botDeletion">,
  computer: { scope: string; spaceId: string },
): Promise<Set<string> | undefined> {
  if (computer.scope !== "team") return undefined;
  const deleted = await prisma.botDeletion.findMany({
    where: { spaceId: computer.spaceId },
    select: { id: true },
  });
  const folders = new Set<string>();
  for (const { id } of deleted) {
    if (isTeamBotFolderName(id)) folders.add(`bots/${id}`);
    const profile = teamBrowserProfileName(id);
    if (profile) folders.add(`.browser-profiles/${profile}`);
  }
  return folders;
}

type SaveOptions = {
  trigger?: "run" | "idle" | "replacement" | "stop";
  claim?: ExportClaim;
};

export async function checkpointComputerWorkspace(
  home: AgentHomeStore,
  sandbox: SandboxProvider,
  homeKey: string,
  computer: ComputerRef,
  context: AdapterContext,
  /** The computer saved; its deleted bots' folders are read after the export, just before saving. */
  record?: {
    prisma: Pick<PrismaClient, "botDeletion" | "computer">;
    computer: { id: string; scope: string; spaceId: string };
    /** Called once the export has finished, just before the files are stored. */
    onExported?: () => void;
    diskReading?: Promise<ComputerDisk | undefined>;
  } & SaveOptions,
  /** Defaults to the home store's configured limits. */
  saveLimits: WorkspaceExportLimits = home.saveLimits ?? WORKSPACE_SAVE_LIMITS,
): Promise<string | undefined> {
  // Never save a partial restore. A boot during export changes the screen generation,
  // even if it finishes before the second read.
  const lifecycle = () =>
    record?.prisma.computer.findFirst({
      where: { id: record.computer.id, ...record.claim },
      select: {
        state: true,
        restorePending: true,
        screenGeneration: true,
        homeRevision: true,
        homeRevisionAt: true,
        homeSaveLimit: true,
        diskUsedBytes: true,
        providerRef: true,
        updatedAt: true,
      },
    });
  const before = await lifecycle();
  if (record?.claim && !before) return undefined;
  if (before?.restorePending || before?.state === "booting") {
    getLogger().info("computer.checkpoint_skipped", {
      saveTrigger: record?.trigger ?? "direct",
      "computer.id": record?.computer.id,
      provider: computer.kind,
      reason: before.restorePending ? "restore_pending" : "booting",
    });
    return undefined;
  }
  if (
    home instanceof LocalAgentHomeStore &&
    (await homeIsMounted(home, sandbox, computer, context))
  ) {
    return home.revise(homeKey);
  }
  // Only background run checkpoints can wait. Sleep, replacement and explicit saves
  // always recheck the live workspace, even if the last export was over the limit.
  const probe =
    record?.trigger === "run" &&
    before?.providerRef === computer.providerRef &&
    (before?.state === "running" || before?.state === "suspending")
      ? () => measureComputerDisk(sandbox, computer, context)
      : undefined;
  let measured: ComputerDisk | undefined;
  if (record?.trigger === "run" && before?.homeSaveLimit) {
    const decision = await checkSaveBackoff(
      { ...before, id: record.computer.id, kind: computer.kind },
      saveLimits,
      probe,
    );
    context.signal.throwIfAborted();
    if (decision === "skip") return undefined;
    measured = decision;
  }
  const streaming =
    home instanceof ObjectAgentHomeStore &&
    home.incremental(homeKey) &&
    sandboxKindCapabilities(computer.kind).streamedWorkspaceArchive
      ? home
      : undefined;
  const stageBytes = streaming
    ? Math.min(WORKSPACE_SAVE_LIMITS.maxBytes, saveLimits.maxBytes)
    : saveLimits.maxBytes;
  let stagingDirectory: Awaited<ReturnType<typeof createStagingDirectory>> | undefined;
  let superseded = false;
  const started = performance.now();
  const copied = { bytes: 0, files: 0 };
  let exportedAt: number | undefined;
  let commitStarted: number | undefined;
  let outcome: "failed" | "superseded" | "committed" = "failed";
  let limits = saveLimits;
  let stagingFull = false;
  let reason: string | undefined;
  let stage: "staging" | "export" | "prepare_commit" | "commit" = "staging";
  let selected: WorkspaceTooLargeError["selected"];
  // Straight from the computer to encrypted blocks, without staging.
  const stream = async (store: ObjectAgentHomeStore, fresh: boolean) => {
    const deleted = async () => record && deletedTeamBotFolders(record.prisma, record.computer);
    const excluded = await deleted();
    async function* files(stock?: StoredParts) {
      new StoredFileExport(limits, stock);
      for await (const file of sandbox.exportWorkspace(computer, context, limits)) {
        const relative = normalizeWorkspacePath(file.path);
        const folder = relative.split("/", 2).join("/");
        if (shouldSkipPortableWorkspaceFile(relative) || excluded?.has(folder)) continue;
        copied.files++;
        copied.bytes += "body" in file ? (file.size ?? 0) : file.content.length;
        if (copied.files > limits.maxFiles) throw new WorkspaceTooLargeError("files");
        if (copied.bytes > limits.maxBytes) throw new WorkspaceTooLargeError("bytes");
        yield { ...file, path: relative };
      }
      exportedAt = performance.now();
      record?.onExported?.();
      stage = "commit";
      commitStarted = exportedAt;
    }
    const beforePublish = async () => {
      superseded = (await lifecycle())?.screenGeneration !== before?.screenGeneration;
      const current = await deleted();
      if (superseded || (current && [...current].some((folder) => !excluded?.has(folder))))
        throw new HomeSaveConflictError();
    };
    stage = "export";
    return getLogger().withContext(
      { "computer.id": record?.computer.id, "run.id": context.runId },
      () =>
        store.commit(homeKey, { files, beforePublish, fresh }, context, undefined, record?.claim),
    );
  };
  try {
    // Try the smaller budget first. It bounds how long a stuck computer can hold up a save.
    let attempt: StreamAttempt | undefined = streaming && { maxBytes: stageBytes, fresh: false };
    while (streaming && attempt) {
      limits = { ...saveLimits, maxBytes: attempt.maxBytes };
      try {
        const revision = await stream(streaming, attempt.fresh);
        outcome = "committed";
        return revision;
      } catch (error) {
        if (superseded) {
          outcome = "superseded";
          return undefined;
        }
        attempt = nextStreamAttempt(error, attempt, saveLimits, copied.files);
        if (!attempt) throw error;
        copied.bytes = copied.files = 0;
      }
    }
    for (const reuse of [true, false]) {
      try {
        // On the data volume, never a container's own disk, and removed later if this process dies.
        stagingDirectory =
          home instanceof LocalAgentHomeStore
            ? await home.createStaging()
            : await createStagingDirectory();
        const staging = stagingDirectory;
        const disk = await workspaceStaging(staging.path, undefined, stagingPeers(staging.path));
        limits = { ...saveLimits, maxBytes: Math.min(stageBytes, disk.available) };
        if (home instanceof LocalAgentHomeStore && !(home instanceof ObjectAgentHomeStore))
          new WorkspaceExport(limits, home, homeKey, computer.providerRef, reuse);
        const use = async (bytes?: number) => {
          if (!(await disk.fits(bytes))) {
            stagingFull = true;
            throw new WorkspaceTooLargeError("bytes");
          }
        };
        const count = async (bytes: number) => {
          copied.bytes += bytes;
          if (copied.bytes > limits.maxBytes) throw new WorkspaceTooLargeError("bytes");
          await use(bytes);
        };
        stage = "export";
        await getLogger().withContext(
          { "computer.id": record?.computer.id, "run.id": context.runId },
          async () => {
            for await (const file of sandbox.exportWorkspace(computer, context, limits)) {
              if (shouldSkipPortableWorkspaceFile(file.path)) continue;
              if (++copied.files > limits.maxFiles) throw new WorkspaceTooLargeError("files");
              await use();
              await writePortableFile(staging.path, file, count);
            }
          },
        );
        break;
      } catch (error) {
        if (!reuse || !(error instanceof ExportCacheMiss)) throw error;
        WorkspaceExport.plans.get(limits)?.invalidate();
        context.signal.throwIfAborted();
        await stagingDirectory?.remove();
        stagingDirectory = undefined;
        copied.bytes = copied.files = 0;
        getLogger().info("computer.export_cache_miss");
      }
    }
    const staging = stagingDirectory;
    if (!staging) throw new Error("Missing workspace staging directory");
    stage = "prepare_commit";
    exportedAt = performance.now();
    record?.onExported?.();
    if ((await lifecycle())?.screenGeneration !== before?.screenGeneration) {
      outcome = "superseded";
      return undefined;
    }
    const excluded = record && (await deletedTeamBotFolders(record.prisma, record.computer));
    let filtered = false;
    for (const folder of excluded ?? []) {
      try {
        await rm(path.join(staging.path, folder), { recursive: true });
        filtered = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    stage = "commit";
    commitStarted = performance.now();
    const plan = WorkspaceExport.plans.get(limits);
    const counts = filtered ? undefined : (plan?.summary(copied) ?? copied);
    const objects = home instanceof ObjectAgentHomeStore ? home : undefined;
    const revision = objects
      ? await objects.commit(homeKey, staging.path, context, counts, record?.claim)
      : await home.commit(homeKey, staging.path, context);
    if (
      home instanceof RemoteDiskAgentHomeStore &&
      sandboxKindCapabilities(computer.kind).serverHomeMount === "always"
    ) {
      await home.markHostCacheRevision(homeKey, revision);
    }
    if (counts) plan?.remember();
    outcome = "committed";
    return revision;
  } catch (error) {
    if (error instanceof WorkspaceTooLargeError) selected = error.selected;
    const diskLimited =
      stagingFull ||
      (error instanceof WorkspaceTooLargeError &&
        error.limit === "bytes" &&
        limits.maxBytes < saveLimits.maxBytes &&
        // A measured selection can exceed both budgets, even on a full staging disk.
        (selected === undefined || selected.bytes <= saveLimits.maxBytes) &&
        commitStarted === undefined);
    reason = diskLimited ? "staging_full" : checkpointFailureReason(error, context.signal);
    if (
      record &&
      before &&
      error instanceof WorkspaceTooLargeError &&
      !diskLimited &&
      commitStarted === undefined
    ) {
      // The run may have grown the workspace since startup. Compare later cleanup
      // against the refused save and keep the stored reading in sync with it.
      if (!context.signal.aborted) measured ??= await probe?.();
      const used =
        measured?.diskUsedBytes ??
        (await record.diskReading)?.diskUsedBytes ??
        before.diskUsedBytes;
      const attemptedAt = Date.now();
      // Keep our own renewed stamp when recording a refusal.
      const stamp =
        record.trigger === "run" && record.claim ? record.claim.updatedAt.gte : before.updatedAt;
      await bestEffort(
        "remember oversized computer save",
        record.prisma.computer.updateMany({
          where: {
            id: record.computer.id,
            screenGeneration: before.screenGeneration,
            homeRevision: before.homeRevision,
            homeRevisionAt: before.homeRevisionAt,
            updatedAt: stamp,
          },
          data: {
            updatedAt: stamp,
            ...(measured && diskUpdate(measured)),
            homeSaveLimit: {
              limit: error.limit,
              ...(selected ? { selected } : {}),
              maxBytes: saveLimits.maxBytes,
              maxFiles: saveLimits.maxFiles,
              revision: before.homeRevision,
              savedAt: before.homeRevisionAt?.getTime() ?? null,
              generation: before.screenGeneration,
              ...(computer.providerRef && computer.providerRef === before.providerRef
                ? { disk: saveLimitDisk(computer.kind, computer.providerRef) }
                : {}),
              diskUsedBytes: used == null ? null : Number(used),
              attemptedAt,
              retryAt: attemptedAt + SAVE_LIMIT_RETRY_MS,
            },
          },
        }),
      );
    }
    throw error;
  } finally {
    const finished = performance.now();
    await stagingDirectory?.remove();
    getLogger().info("computer.checkpoint", {
      saveTrigger: record?.trigger ?? "direct",
      "computer.id": record?.computer.id,
      "run.id": context.runId,
      provider: computer.kind,
      screenGeneration: before?.screenGeneration,
      outcome,
      ...(reason && { failureStage: stage, reason }),
      exportMs: Math.round((exportedAt ?? finished) - started),
      commitMs: commitStarted === undefined ? undefined : Math.round(finished - commitStarted),
      durationMs: Math.round(performance.now() - started),
      selectedBytes: selected?.bytes,
      selectedFiles: selected?.files,
      exportedBytes: copied.bytes,
      exportedFiles: copied.files,
      maxBytes: limits.maxBytes,
      maxFiles: limits.maxFiles,
    });
  }
}

/** Why a save or stop that failed with `error` left the computer up, to be tried again later. */
export function sleepDeferReason(error: unknown): string | undefined {
  if (error instanceof SandboxSnapshotPendingError) return "snapshot_pending";
  return error instanceof SandboxRateLimitError
    ? "rate_limited"
    : error instanceof SandboxUnresponsiveError
      ? "unresponsive"
      : error instanceof SandboxUnavailableError
        ? "unavailable"
        : error instanceof WorkspaceTooLargeError
          ? error.limit === "bytes"
            ? "too_large"
            : "too_many_files"
          : error instanceof WorkspaceSaveFailedError
            ? error.reason
            : error instanceof HomeSaveConflictError
              ? "saved_elsewhere"
              : error instanceof BrowserStillRunningError
                ? "browser_running"
                : undefined;
}

function checkpointFailureReason(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return "aborted";
  if (isSandboxPausedError(error)) return "paused";
  if (isSandboxDamagedError(error)) return "damaged";
  if (error instanceof Error && isSandboxGoneError(error)) return "gone";
  if (error instanceof Error && "code" in error && error.code === "ENOSPC") return "disk_full";
  return sleepDeferReason(error) ?? "unknown";
}

const TEAM_HOME_SAVE_INTERVAL_MS = 30 * 60_000;

/** Remote exports quiesce browsers, so a run must not checkpoint while peers are driving them. */
export async function checkpointRunComputerWorkspace(
  deps: { home: AgentHomeStore; sandbox: SandboxProvider; prisma: PrismaClient },
  computerRecord: { id: string; homeKey: string; scope: string; spaceId: string },
  computer: ComputerRef,
  context: AdapterContext,
  /** Saves only while no person has the screen, and lets nobody take it until the save ends. */
  options: { requireNoUserControl?: boolean; resumedSave?: boolean } = {},
): Promise<string | undefined> {
  const shared = computerRecord.scope === "team";
  if (!shared && !options.requireNoUserControl && !options.resumedSave)
    return checkpointAndRecordComputerWorkspace(deps, computerRecord, computer, context, {
      trigger: "run",
    });
  const { home, prisma } = deps;
  const { id, homeKey } = computerRecord;
  if (
    shared &&
    home instanceof LocalAgentHomeStore &&
    (await homeIsMounted(home, deps.sandbox, computer, context))
  ) {
    // Mounted homes already contain the live files. Rate-limit backups from runs, including
    // runs finishing together. The idle stop still saves before stopping the computer.
    return withLease(
      prisma,
      `team-home-checkpoint:${id}`,
      { ttlMs: 60_000, signal: context.signal },
      async (lease) => {
        const saved = await prisma.computer.findUnique({
          where: { id },
          select: {
            homeRevisionAt: true,
            state: true,
            restorePending: true,
            screenGeneration: true,
          },
        });
        if (saved?.state !== "running" || saved.restorePending) return undefined;
        const at = new Date();
        if (
          saved.homeRevisionAt &&
          at.getTime() - saved.homeRevisionAt.getTime() < TEAM_HOME_SAVE_INTERVAL_MS
        )
          return undefined;
        const { screenGeneration } = saved;
        if (home instanceof ObjectAgentHomeStore)
          return home.revise(homeKey, { lease, at, screenGeneration });
        // Acquire the local write slot before opening the fenced transaction.
        return home.withRevisionWrite(homeKey, (revision, writeMarker) => {
          lease.signal.throwIfAborted();
          return prisma.$transaction(async (tx) => {
            await assertLeaseHeld(tx, lease);
            const updated = await tx.computer.updateMany({
              where: { id, state: "running", screenGeneration },
              data: { homeRevision: revision, homeRevisionAt: at },
            });
            if (updated.count !== 1) return undefined;
            lease.signal.throwIfAborted();
            return writeMarker();
          });
        });
      },
    ).catch((error: unknown) => {
      if (error instanceof LeaseHeldError) return undefined;
      throw error;
    });
  }
  const now = new Date();
  const { providerRef } = computer;
  const ownLease = context.screenLeaseId ? parseScreenLeaseId(context.screenLeaseId) : undefined;
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: computerRecord.id,
      state: "running",
      providerRef,
      ...(shared || options.resumedSave
        ? {
            executionLeases: {
              none: {
                expiresAt: { gt: now },
                ...(ownLease ? { NOT: { runId: ownLease.ownerId, fence: ownLease.fence } } : {}),
              },
            },
          }
        : {}),
      OR: [
        { controlHolder: { not: "user" } },
        { controlLeaseId: null },
        { controlLeaseExpiresAt: null },
        { controlLeaseExpiresAt: { lte: now } },
      ],
    },
    data: { state: "suspending", updatedAt: now },
  });
  // The last finishing run or the already scheduled idle job will checkpoint the home.
  if (claimed.count !== 1) {
    getLogger().info("computer.checkpoint_skipped", {
      saveTrigger: "run",
      "computer.id": computerRecord.id,
      provider: computer.kind,
      reason: "claim_unavailable",
      resumedSave: Boolean(options.resumedSave),
    });
    return undefined;
  }
  return checkpointAndRecordComputerWorkspace(deps, computerRecord, computer, context, {
    trigger: "run",
    claim: exportClaim(providerRef, now),
  });
}

export async function checkpointAndRecordComputerWorkspace(
  deps: { home: AgentHomeStore; sandbox: SandboxProvider; prisma: PrismaClient },
  computerRecord: { id: string; homeKey: string; scope: string; spaceId: string },
  computer: ComputerRef,
  context: AdapterContext,
  { claim, ...options }: SaveOptions = {},
): Promise<string | undefined> {
  const checkpointedAt = new Date();
  const heartbeat = claim && keepExportClaim(deps, computerRecord.id, claim, context);
  let revision: string | undefined;
  try {
    revision = await checkpointComputerWorkspace(
      deps.home,
      deps.sandbox,
      computerRecord.homeKey,
      computer,
      heartbeat ? { ...context, signal: heartbeat.signal } : context,
      { prisma: deps.prisma, computer: computerRecord, ...heartbeat?.record, ...options },
    );
  } catch (error) {
    if (!heartbeat?.yielded()) throw error;
  } finally {
    await heartbeat?.stop();
    if (claim || revision !== undefined) {
      const recorded = await deps.prisma.computer.updateMany({
        where: { id: computerRecord.id, ...claim },
        data: {
          ...(claim && { state: "running" }),
          ...(revision !== undefined && { homeRevision: revision, homeRevisionAt: checkpointedAt }),
        },
      });
      if (claim && recorded.count === 0) revision = undefined;
    }
  }
  return revision;
}

/**
 * A paused computer keeps its current disk. Only a damaged one falls back to its last good copy.
 * Other save failures abort the stop. `onStop` runs just before asking the provider to stop.
 */
export async function checkpointAndStopComputer(
  deps: { home: AgentHomeStore; sandbox: SandboxProvider; prisma: PrismaClient },
  computerRecord: { id: string; homeKey: string; scope: string; spaceId: string },
  computer: ComputerRef,
  context: AdapterContext,
  onStop?: () => void,
): Promise<"gone" | "stopped"> {
  let paused = false;
  try {
    await checkpointAndRecordComputerWorkspace(deps, computerRecord, computer, context, {
      trigger: "stop",
    });
  } catch (error) {
    if (isSandboxDamagedError(error)) {
      onStop?.();
      await deps.sandbox.stop(computer, context, { discardUnsaved: true });
      return "stopped";
    }
    if (!isSandboxPausedError(error)) throw error;
    paused = true;
  }
  onStop?.();
  const result = await deps.sandbox.stop(computer, context);
  return paused || result === "paused" ? "gone" : "stopped";
}

/** Writes one exported file; a streamed one goes to disk chunk by chunk. */
async function writePortableFile(
  root: string,
  file: PortableFile | StreamedPortableFile,
  count: (bytes: number) => Promise<void>,
) {
  const relative = normalizeWorkspacePath(file.path);
  if (!relative) throw new Error("Workspace snapshots cannot contain an empty file path");
  const target = path.resolve(root, relative);
  const resolvedRoot = path.resolve(root);
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error("Workspace snapshot path escapes its staging directory");
  }
  await mkdir(path.dirname(target), { recursive: true });
  let handle: FileHandle;
  try {
    handle = await open(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
      file.executable ? 0o700 : 0o600,
    );
  } catch (error) {
    // A Unix workspace can yield a path whose normalized form collides with a directory already
    // staged for sibling files (e.g. a trailing backslash); keep the directory and skip the entry.
    if ((error as NodeJS.ErrnoException).code === "EISDIR") return;
    throw error;
  }
  try {
    for await (const chunk of "body" in file ? file.body : [file.content]) {
      await writeStagedChunk(handle, chunk, count);
    }
  } finally {
    await handle.close();
  }
}

/** Route directory intents through native providers while preserving the Unix fallback. */
export async function manageComputerWorkspaceDirectories(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  request: WorkspaceDirectoryRequest,
  context: AdapterContext,
): Promise<string[]> {
  if (sandbox.workspaceDirectories) return sandbox.workspaceDirectories(computer, request, context);
  if (request.action === "list") return listTeamBotEntries(sandbox, computer, context);
  if (request.action === "remove") {
    await removeComputerWorkspaceDirectories(
      sandbox,
      computer,
      request.parent,
      request.names,
      context,
    );
    return [];
  }
  let code: number | undefined;
  let stderr = "";
  for await (const event of sandbox.execute(
    computer,
    { argv: ["mkdir", "-p", ...request.paths] },
    context,
  )) {
    if (event.type === "exit") code = event.code;
    if (event.type === "stderr") stderr += event.data;
  }
  if (code !== 0)
    throw new Error(`Could not prepare Team Computer folders${stderr ? `: ${stderr.trim()}` : ""}`);
  return [];
}
