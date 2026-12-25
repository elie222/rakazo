import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  AdapterContext,
  ComputerFileEntry,
  PortableFile,
  StreamedPortableFile,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import {
  SandboxFileTooLargeError,
  SandboxRateLimitError,
  SandboxUnresponsiveError,
  WorkspaceSaveFailedError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import { parseRetryAfter, retry } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  RestoreFiles,
  writePortableFilesInBatches,
} from "../../../computers/computer-workspace.js";
import {
  FIND_ENTRY_FORMAT,
  grepLineEndings,
  parseFindEntries,
  VANISHED_ENTRY_ERROR,
} from "../../../computers/sandbox/workspace-shell.js";
import {
  normalizeWorkspacePath,
  shellQuote,
  workspacePath,
  workspaceRelativePath,
} from "../../../computers/screens/computer-support.js";
import { StoredFileExport } from "../../../computers/stored-file-export.js";
import { ExportCacheMiss, WorkspaceExport } from "../../../computers/workspace-export.js";
import { TLS_CERTIFICATE_CODES } from "../../../mcp/remote-mcp.js";
import {
  readWorkspaceArchive,
  workspaceArchiveBudget,
} from "../../../storage/workspace-archive.js";
import {
  shouldSkipPortableWorkspaceFile,
  workspaceSaveFindCommand,
  workspaceSaveTimeoutMs,
} from "../../../storage/workspace-save-policy.js";
import { archiveDownload, InterruptedBoatDownload } from "./boat-archive-download.js";
import type { BoatSandboxSdk } from "./boat-client.js";
import {
  BOAT_LISTING_UNREADABLE,
  commandFailure,
  commandStatus,
  exportFailure,
} from "./boat-command-result.js";
import type { BoatCommands } from "./boat-commands.js";
import { directFileCommand, directMetadata, verifiedFile } from "./boat-direct-export.js";
import { BoatApiError } from "./boat-errors.js";
import { filterExport } from "./boat-export.js";
import type { parseParts } from "./boat-export-parts.js";
import {
  archiveListing,
  archiveOutput,
  archivePartCommand,
  archiveSpace,
  memoryArchive,
  PACKED,
  parseSelection,
  planArchiveParts,
  reportLimit,
  USE_MEMORY,
} from "./boat-export-parts.js";
import { signedFileUrl } from "./boat-file-url.js";
import { knownPartsPath, MAX_LARGE_LIST_BYTES, separateLargeFiles } from "./boat-large-files.js";
import { BOAT_ARCHIVE_PREFIX } from "./boat-leftovers.js";
import type { BoatLifecycle, BoatTarget } from "./boat-lifecycle.js";
import { waitWithSignal } from "./boat-lifecycle.js";
import { inventoryCommand, parseInventory, restoreCommand, uploadRestore } from "./boat-restore.js";
import { readPackedWorkspace } from "./boat-small-files.js";

export const BOAT_HOME = "/home/user";
export const BOAT_WORKSPACE = `${BOAT_HOME}/rakazo-home`;
/** Archiving runs detached: Node's fetch drops a response with no headers after 300 seconds. */
const BOAT_ARCHIVE_TIMEOUT_MS = 9 * 60_000;
const EXPORT_MARGIN_MS = 60_000;
const BOAT_INLINE_FILE_MAX_BYTES = 5 * 1024 * 1024;
const BOAT_ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;
const BOAT_TRANSFER_TIMEOUT_MS = 5 * 60_000;
const BOAT_DOWNLOAD_ATTEMPTS = 3;
const BOAT_DOWNLOAD_RETRY_DELAYS_MS = [250, 750] as const;
const BOAT_DOWNLOAD_MAX_RETRY_AFTER_MS = 10_000;

export class BoatFiles {
  constructor(
    private readonly client: BoatSandboxSdk,
    private readonly lifecycle: BoatLifecycle,
    private readonly commands: BoatCommands,
  ) {}

  async listFiles(
    sandbox: BoatTarget,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    // Name children from the folder find walks, so each listed path reads back the same file.
    const target = workspacePath(BOAT_WORKSPACE, workspaceRelativePath(BOAT_WORKSPACE, directory));
    const relative = workspaceRelativePath(BOAT_WORKSPACE, target);
    const result = await this.commands.runCommand(
      sandbox,
      listBoatFilesCommand(target),
      undefined,
      60_000,
      context.signal,
    );
    // The file browser can ask for a folder deleted since it last listed.
    if (result.exitCode === BOAT_LISTING_MISSING && !result.timedOut) return [];
    if (result.exitCode !== 0 || result.timedOut || result.stdoutTruncated) {
      throw new Error(`could not list Boat workspace (${commandStatus(result)})`);
    }
    return parseBoatFileEntries(Buffer.from(result.stdout, "base64"), relative);
  }

  async readFile(
    sandbox: BoatTarget,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    return this.readRemoteFile(
      sandbox,
      workspacePath(BOAT_WORKSPACE, filePath),
      context.signal,
      options?.maxBytes,
    );
  }

  async *exportWorkspace(
    sandbox: BoatTarget,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile | StreamedPortableFile> {
    const { id } = sandbox;
    // Prefer one archive. Boat rate limits API calls by IP.
    const diskArchive = `${BOAT_ARCHIVE_PREFIX}${randomUUID()}.tar.gz`;
    let archive = diskArchive;
    const plan = limits && WorkspaceExport.plans.get(limits);
    const stored = limits && StoredFileExport.plans.get(limits);
    await plan?.prepare(context.signal);
    const started = performance.now();
    let archiveMs = 0;
    let parts: ReturnType<typeof parseParts>["parts"] | undefined;

    let completed = false;
    let archiveBytes: number | undefined;
    let guestAvailableBytes: number | undefined;
    let selectedBytes: number | undefined;
    // All parts share one deadline, including time spent downloading earlier parts.
    const remainingMs = () => {
      const budget = workspaceSaveTimeoutMs(selectedBytes ?? limits?.maxBytes);
      return Math.floor(started + budget - EXPORT_MARGIN_MS - performance.now());
    };
    try {
      const run = async (command: string, background = true) => {
        const start = performance.now();
        try {
          const remaining = remainingMs();
          if (remaining <= 0) throw new WorkspaceSaveFailedError("timed_out");
          return await this.commands.runCommand(
            sandbox,
            command,
            undefined,
            background ? remaining : Math.min(remaining, 240_000),
            context.signal,
            background,
          );
        } finally {
          archiveMs += performance.now() - start;
        }
      };
      // Before anything needs room: a full disk refuses uploads and detached commands.
      let memory = (await this.commands.removeLeftoverArchives(id, diskArchive)) && !!limits;
      if (memory) archive = path.posix.join("/dev/shm", path.basename(archive));
      const proofs = stored?.proofs;
      // Without them the computer copies everything, so a full disk must not stop the save.
      let sentParts =
        !memory &&
        !!proofs?.length &&
        !!(await bestEffort(
          "send known backup parts",
          this.uploadBytes(sandbox, knownPartsPath(diskArchive), proofs, context).then(() => true),
        ));
      context.signal.throwIfAborted();
      const pack = (diskOnly?: boolean) => ({ limits, largeFiles: stored && archive, diskOnly });
      let result = await run(archiveBoatWorkspaceCommand(archive, pack()), !memory);
      const diskFull =
        !memory && !result.timedOut && /No space left on device/i.test(result.stderr);
      if ((result.exitCode === USE_MEMORY || diskFull) && !result.timedOut && limits) {
        if (diskFull) {
          await this.commands.removeArchive(id, diskArchive);
          sentParts = false;
        }
        memory = true;
        archive = path.posix.join("/dev/shm", path.basename(archive));
        result = await run(archiveBoatWorkspaceCommand(archive, pack()), false);
      }
      // The inventory and its per-part copies can fill shared memory before any transfer.
      if (memory && !diskFull && !result.timedOut && [1, 2, 86].includes(result.exitCode)) {
        await this.commands.removeArchive(id, archive);
        memory = false;
        archive = diskArchive;
        result = await run(archiveBoatWorkspaceCommand(archive, pack(true)));
      }
      if (stored && result.exitCode === PACKED && !result.timedOut) {
        const selected = /^RKZPACKED (\d{1,15}) END$/.exec(result.stdout.trim());
        if (!selected) throw new Error("Invalid workspace inventory");
        selectedBytes = Number(selected[1]);
        const download = async (bundle: string) => {
          const transferMs = remainingMs();
          if (transferMs <= 0) throw new WorkspaceSaveFailedError("timed_out");
          const open = (signal: AbortSignal) =>
            this.signedDownload(sandbox, bundle, signal, transferMs);
          const { body, headers } = await open(context.signal);
          if (!body) throw new Error("Boat returned an empty bundle");
          archiveBytes = (archiveBytes ?? 0) + Number(headers.get("content-length") ?? 0);
          return archiveDownload(body, context.signal, open);
        };
        yield* readPackedWorkspace(stored, {
          archive: diskArchive,
          listed: archive,
          workspace: BOAT_WORKSPACE,
          sentParts,
          run,
          download,
          readList: (list) =>
            this.readRemoteFile(sandbox, list, context.signal, MAX_LARGE_LIST_BYTES),
        });
        completed = true;
        return;
      }
      const output = archiveOutput(result, limits, !!plan?.candidates.size);
      const { reuseReport } = output;
      if ("parts" in output)
        ({ parts, available: guestAvailableBytes, bytes: selectedBytes } = output);
      // Files can grow after listing. Charge actual decompressed bytes across all parts.
      const budget = limits && workspaceArchiveBudget(limits);
      for (let index = 0; index < (parts?.length ?? 1); index++) {
        const part = parts?.[index];
        const direct = part?.maxFiles === 1 && part.maxBytes > (guestAvailableBytes ?? 0) * 0.75;
        if (part)
          result = await run(
            direct
              ? directFileCommand(archive, index, BOAT_WORKSPACE, part.maxBytes)
              : archivePartCommand(archive, index, part.digest, BOAT_WORKSPACE),
            !memory,
          );
        if (
          !result.timedOut &&
          (result.exitCode === BOAT_ARCHIVE_TOO_MANY_FILES ||
            result.exitCode === BOAT_ARCHIVE_TOO_MANY_BYTES)
        ) {
          throw new WorkspaceTooLargeError(
            result.exitCode === BOAT_ARCHIVE_TOO_MANY_FILES ? "files" : "bytes",
            parseSelection(result.stdout),
          );
        }
        if (result.exitCode !== 0 || result.timedOut || result.stdoutTruncated) {
          if (plan?.candidates.size && result.exitCode === 86) throw new ExportCacheMiss();
          const space = /^RKZSPACE (\d{1,15}) (\d{1,15})$/m.exec(result.stderr);
          if (space) {
            guestAvailableBytes = Number(space[1]);
            selectedBytes = Number(space[2]);
          }
          throw exportFailure(result);
        }
        if (index === 0 && plan && reuseReport !== undefined)
          yield* plan.recover(reuseReport, context.signal);
        const transferMs = remainingMs();
        if (transferMs <= 0) throw new WorkspaceSaveFailedError("timed_out");
        const meta = direct && part ? directMetadata(result.stdout, part.digest) : undefined;
        const source = meta ? path.posix.join(BOAT_WORKSPACE, meta.guestPath) : archive;
        const response = source.startsWith("/dev/shm/")
          ? await memoryArchive(source, (command) => run(command, false))
          : await this.signedDownload(sandbox, source, context.signal, transferMs);
        if (!response.body) throw new Error("Boat returned an empty workspace archive");
        const length = response.headers.get("content-length");
        archiveBytes =
          length &&
          Number.isSafeInteger(Number(length)) &&
          (index === 0 || archiveBytes !== undefined)
            ? (archiveBytes ?? 0) + Number(length)
            : undefined;
        const stream = archiveDownload(response.body, context.signal, (signal) =>
          this.signedDownload(sandbox, source, signal, transferMs),
        );
        if (meta && part && budget) {
          budget.remaining -= part.maxBytes;
          if (budget.remaining < 0) throw new WorkspaceTooLargeError("bytes");
          const file = {
            path: meta.path,
            executable: meta.executable,
            size: part.maxBytes,
            body: verifiedFile(stream, part.maxBytes, meta.digest),
          };
          yield plan ? plan.observe(file) : file;
          continue;
        }
        for await (const file of readWorkspaceArchive(stream, budget)) {
          if (!shouldSkipPortableWorkspaceFile(file.path)) yield plan ? plan.observe(file) : file;
        }
      }
      completed = true;
    } finally {
      const finished = performance.now();
      getLogger().info("computer.workspace_archive", {
        provider: "boat",
        "sandbox.id": id,
        completed,
        archiveBytes,
        guestAvailableBytes,
        selectedBytes,
        reusedBytes: plan?.reusedBytes ?? stored?.reusedBytes,
        archiveParts: parts?.length ?? 1,
        archiveMs: Math.round(archiveMs),
        downloadAndStageMs: Math.round(finished - started - archiveMs),
      });
      await this.commands.removeArchive(id, diskArchive);
    }
  }

  async importWorkspace(
    sandbox: BoatTarget,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
    kept: boolean,
  ): Promise<void> {
    if (files instanceof RestoreFiles) {
      const parts = BOAT_ARCHIVE_PREFIX + randomUUID();
      const run = async (
        step: "prepare" | "inventory" | "apply",
        command: string,
        timeoutMs = BOAT_ARCHIVE_TIMEOUT_MS,
      ) => {
        const result = await this.commands.runCommand(
          sandbox,
          command,
          undefined,
          timeoutMs,
          context.signal,
        );
        if (result.exitCode === 0 && !result.timedOut) return;
        // Guest output is untrusted. Only accept the unpacker's fixed phase and integers.
        const detail =
          step === "apply" && !result.timedOut
            ? /^RKZH (stage|transfer|decode|reuse|verify|exchange|cleanup) (\d{1,5}) (\d{1,8})$/.exec(
                result.stderr.trim(),
              )
            : null;
        const phase = detail?.[1] ?? step;
        getLogger().warn("computer.restore_command_failed", {
          provider: "boat",
          "sandbox.id": sandbox.id,
          phase,
          errno: detail ? Number(detail[2]) : undefined,
          part: phase === "transfer" && detail ? Number(detail[3]) : undefined,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
        });
        const status = result.timedOut ? "timed out" : `exit ${result.exitCode}`;
        throw new Error(`Boat restore failed during ${phase} (${status})`);
      };
      await run("prepare", `mkdir -m 700 -- ${shellQuote(parts)}`, 60_000);
      try {
        const prepareReuse = kept
          ? async () => {
              const index = `${parts}/index`;
              await run("inventory", inventoryCommand(BOAT_WORKSPACE, index));
              return parseInventory(
                await this.readRemoteFile(sandbox, index, context.signal, 6500000),
              );
            }
          : undefined;
        const { count, digest, uploadedBytes } = await uploadRestore(
          (signal) => files.archive(prepareReuse, signal),
          (index, bytes, signal) =>
            this.uploadBytes(sandbox, `${parts}/${index}`, bytes, { ...context, signal }),
          context.signal,
        );
        if (!count) throw new Error("Saved workspace unavailable for Boat restore");
        await run("apply", restoreCommand(BOAT_WORKSPACE, parts, count, digest));
        getLogger().info("computer.restore_verified", {
          provider: "boat",
          "sandbox.id": sandbox.id,
          parts: count,
          uploadedBytes,
        });
      } finally {
        await this.commands.removeDirectory(sandbox.id, parts);
      }
      return;
    }
    // A restore can land on a computer that kept its disk, which can hold read-only files such as
    // git packs, and Boat's file API cannot replace a read-only file.
    const writable = await this.commands.runCommand(
      sandbox,
      BOAT_WRITABLE_WORKSPACE_COMMAND,
      undefined,
      60_000,
      context.signal,
    );
    if (writable.timedOut)
      throw new Error("could not prepare Boat workspace for restore (timed out)");
    await writePortableFilesInBatches(
      files,
      8,
      (batch) => this.writeFiles(sandbox, batch, context),
      context.signal,
    );
    // Browser profiles are imported without opening a shared browser.
  }

  async writeFiles(
    sandbox: BoatTarget,
    files: readonly PortableFile[],
    context: AdapterContext,
  ): Promise<void> {
    if (!files.length) return;
    await Promise.all(
      files.map((file) =>
        file.content.byteLength > BOAT_INLINE_FILE_MAX_BYTES
          ? this.uploadBytes(
              sandbox,
              workspacePath(BOAT_WORKSPACE, file.path),
              file.content,
              context,
            )
          : this.lifecycle.whenRunnable(sandbox, context.signal, () =>
              this.client.writeFile(
                {
                  sandboxId: sandbox.id,
                  fileWriteRequest: {
                    path: workspacePath(BOAT_WORKSPACE, file.path),
                    content: Buffer.from(file.content).toString("base64"),
                    encoding: "base64",
                  },
                },
                { signal: context.signal },
              ),
            ),
      ),
    );
    const executable = files.map(
      (file) =>
        `${file.executable ? "700" : "600"} ${shellQuote(workspacePath(BOAT_WORKSPACE, file.path))}`,
    );
    const result = await this.commands.runCommand(
      sandbox,
      executable.map((entry) => `chmod ${entry}`).join(" && "),
      undefined,
      60_000,
      context.signal,
    );
    if (result.exitCode !== 0) {
      throw new Error(`could not set Boat file permissions (${commandFailure(result)})`);
    }
  }

  private async uploadBytes(
    sandbox: BoatTarget,
    filePath: string,
    bytes: Uint8Array,
    context: AdapterContext,
  ): Promise<void> {
    context.signal.throwIfAborted();
    const signed = await this.lifecycle.whenRunnable(sandbox, context.signal, () =>
      this.client.createUploadUrl(
        { sandboxId: sandbox.id, fileUrlRequest: { path: filePath } },
        { signal: context.signal },
      ),
    );
    const url = signedFileUrl(signed, "upload", filePath);
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(BOAT_TRANSFER_TIMEOUT_MS)]);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "PUT",
        // A view, not a copy: a large file is held in memory once.
        body: bytes as Uint8Array<ArrayBuffer>,
        headers: { "Content-Type": "application/octet-stream" },
        credentials: "omit",
        redirect: "error",
        signal,
      });
    } catch {
      context.signal.throwIfAborted();
      throw new SandboxUnresponsiveError("Boat file upload failed");
    }
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw transferError("upload", response.status, retryAfterMs);
  }

  private async readRemoteFile(
    sandbox: BoatTarget,
    filePath: string,
    signal?: AbortSignal,
    maxBytes?: number,
    listedSize?: number,
  ): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of this.remoteFileChunks(
      sandbox,
      filePath,
      signal,
      maxBytes,
      listedSize,
    )) {
      chunks.push(chunk);
      size += chunk.byteLength;
    }
    const content = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return content;
  }

  /** Streams a file in the chunks it arrives in; stopping early cancels the download. */
  private async *remoteFileChunks(
    sandbox: BoatTarget,
    filePath: string,
    signal?: AbortSignal,
    maxBytes?: number,
    listedSize?: number,
  ): AsyncGenerator<Uint8Array> {
    const response = await this.fileResponse(sandbox, filePath, signal, maxBytes, listedSize);
    const reader = response.body?.getReader();
    let finished = false;
    let size = 0;
    try {
      if (maxBytes !== undefined && Number(response.headers.get("content-length")) > maxBytes) {
        throw new SandboxFileTooLargeError(maxBytes);
      }
      if (!reader) {
        finished = true;
        return;
      }
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (maxBytes !== undefined && size > maxBytes) {
          throw new SandboxFileTooLargeError(maxBytes);
        }
        yield value;
      }
      finished = true;
    } finally {
      if (!finished) await reader?.cancel().catch(() => undefined);
      reader?.releaseLock();
    }
  }

  /**
   * The JSON/base64 file endpoint rejects files over 5 MiB and the artifact route files over
   * 50 MiB, and Boat's proxy cuts the artifact route off after about 75 seconds. A file listed
   * over 5 MiB, a larger one, or one the artifact route could not send in time streams from a
   * short-lived URL the sandbox serves itself.
   */
  private async fileResponse(
    sandbox: BoatTarget,
    filePath: string,
    signal: AbortSignal | undefined,
    maxBytes: number | undefined,
    listedSize = 0,
  ) {
    if (listedSize <= BOAT_INLINE_FILE_MAX_BYTES) {
      try {
        const { raw } = await this.lifecycle.whenRunnable(sandbox, signal, () =>
          this.client.artifactRaw(
            { sandboxId: sandbox.id, path: filePath },
            signal ? { signal } : undefined,
          ),
        );
        return raw;
      } catch (error) {
        if (isArtifactTooLarge(error)) {
          if (maxBytes !== undefined && maxBytes < BOAT_ARTIFACT_MAX_BYTES) {
            throw new SandboxFileTooLargeError(maxBytes);
          }
        } else if (!(error instanceof SandboxUnresponsiveError)) throw error;
      }
    }
    return this.signedDownload(sandbox, filePath, signal);
  }

  private async signedDownload(
    sandbox: BoatTarget,
    filePath: string,
    signal: AbortSignal | undefined,
    timeoutMs = BOAT_TRANSFER_TIMEOUT_MS,
  ): Promise<Response> {
    signal?.throwIfAborted();
    // Start the transfer timer after the initial wake and URL mint so waking an archived sandbox
    // does not consume the download's byte-transfer window.
    let timeout: AbortSignal | undefined;
    let downloadSignal: AbortSignal | undefined = signal;
    let deadline = Number.POSITIVE_INFINITY;
    let attempts = 0;
    let lastHost: string | undefined;

    let fetched: { response: Response; url: URL };
    try {
      fetched = await retry(
        async () => {
          attempts += 1;
          signal?.throwIfAborted();
          const mintSignal = attempts === 1 ? signal : downloadSignal;
          const signed = await this.lifecycle.whenRunnable(sandbox, mintSignal, () =>
            this.client.createDownloadUrl(
              { sandboxId: sandbox.id, fileUrlRequest: { path: filePath } },
              mintSignal ? { signal: mintSignal } : undefined,
            ),
          );
          const url = signedFileUrl(signed, "download", filePath);
          lastHost = url.hostname;
          if (!timeout) {
            timeout = AbortSignal.timeout(timeoutMs);
            downloadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
            deadline = Date.now() + timeoutMs;
          }
          const activeTimeout = timeout;
          let response: Response;
          try {
            response = await fetch(url, {
              method: "GET",
              credentials: "omit",
              // Never follow redirects, but surface 3xx as a non-retryable HTTP response rather
              // than a fetch rejection that looks like a retryable transport error.
              redirect: "manual",
              signal: downloadSignal,
            });
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            const timedOut = activeTimeout.aborted;
            const code = timedOut ? undefined : safeTransportCode(error);
            throw new BoatDownloadAttemptError({
              publicError: downloadFailure(signal, activeTimeout) as Error,
              retryable: !timedOut && !(code && TLS_CERTIFICATE_CODES.has(code)),
              host: url.hostname,
              reason: timedOut ? "timeout" : "transport",
              code,
            });
          }
          if (!response.ok) {
            const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
            await response.body?.cancel().catch(() => undefined);
            throw new BoatDownloadAttemptError({
              publicError: transferError("download", response.status, retryAfterMs),
              retryable:
                isRetryableTransferStatus(response.status) &&
                !activeTimeout.aborted &&
                (retryAfterMs === undefined || retryAfterMs <= BOAT_DOWNLOAD_MAX_RETRY_AFTER_MS),
              host: url.hostname,
              reason: "http",
              status: response.status,
              retryAfterMs,
            });
          }
          return { response, url };
        },
        {
          attempts: BOAT_DOWNLOAD_ATTEMPTS,
          delayMs: (attempt, error) => downloadRetryDelayMs(attempt, error),
          delay: (ms) => waitWithSignal(ms, downloadSignal),
          signal,
          retryable: (error) => {
            if (!(error instanceof BoatDownloadAttemptError) || !error.retryable) return false;
            if (signal?.aborted || timeout?.aborted) return false;
            return Date.now() + downloadRetryDelayMs(attempts - 1, error) < deadline;
          },
          onRetry: (error, attempt, delayMs) => {
            if (!(error instanceof BoatDownloadAttemptError)) return;
            getLogger().warn("sandbox.download_retry", {
              provider: "boat",
              "sandbox.id": sandbox.id,
              attempt: attempt + 1,
              maxAttempts: BOAT_DOWNLOAD_ATTEMPTS,
              host: error.host,
              reason: error.reason,
              ...(error.status !== undefined ? { status: error.status } : {}),
              ...(error.code ? { code: error.code } : {}),
              delayMs,
            });
          },
        },
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof BoatDownloadAttemptError) {
        getLogger().warn("sandbox.download_failed", {
          provider: "boat",
          "sandbox.id": sandbox.id,
          attempts,
          host: error.host,
          reason: error.reason,
          ...(error.status !== undefined ? { status: error.status } : {}),
          ...(error.code ? { code: error.code } : {}),
        });
        throw error.publicError;
      }
      if (timeout?.aborted) {
        getLogger().warn("sandbox.download_failed", {
          provider: "boat",
          "sandbox.id": sandbox.id,
          attempts,
          ...(lastHost ? { host: lastHost } : {}),
          reason: "timeout",
        });
        throw downloadFailure(signal, timeout);
      }
      const status = boatApiStatus(error);
      getLogger().warn("sandbox.download_failed", {
        provider: "boat",
        "sandbox.id": sandbox.id,
        attempts,
        phase: "sign",
        ...(lastHost ? { host: lastHost } : {}),
        reason: status !== undefined ? "http" : "sign",
        ...(status !== undefined ? { status } : {}),
      });
      throw error;
    }

    const { response, url } = fetched;
    if (!response.body) return response;
    // The body keeps arriving long after the headers, so a dropped connection or this download's
    // own time limit can still end it there.
    const activeTimeout = timeout!;
    const reader = response.body.getReader();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
          read = await reader.read();
        } catch (error) {
          if (cancelled) return;
          if (!signal?.aborted) {
            const timedOut = activeTimeout.aborted;
            const code = timedOut ? undefined : safeTransportCode(error);
            getLogger().warn("sandbox.download_failed", {
              provider: "boat",
              "sandbox.id": sandbox.id,
              phase: "body",
              host: url.hostname,
              reason: timedOut ? "timeout" : "transport",
              ...(code ? { code } : {}),
            });
            if (!timedOut && !(code && TLS_CERTIFICATE_CODES.has(code))) {
              controller.error(new InterruptedBoatDownload(activeTimeout));
              return;
            }
          }
          controller.error(downloadFailure(signal, activeTimeout));
          return;
        }
        if (cancelled) return;
        if (read.done) controller.close();
        else controller.enqueue(read.value);
      },
      cancel(reason) {
        cancelled = true;
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, headers: response.headers });
  }
}

/**
 * A signed download that ended without its file. The caller's cancellation stays as it is; Boat
 * not delivering in time or dropping the connection is reported as unresponsive, without the
 * transport error, which can carry the signed URL.
 */
function downloadFailure(signal: AbortSignal | undefined, timeout: AbortSignal): unknown {
  if (signal?.aborted) return signal.reason;
  return new SandboxUnresponsiveError(
    timeout.aborted ? "Boat file download timed out" : "Boat file download failed",
  );
}

class BoatDownloadAttemptError extends Error {
  readonly publicError: Error;
  readonly retryable: boolean;
  readonly host: string;
  readonly reason: "http" | "transport" | "timeout";
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;

  constructor(details: {
    publicError: Error;
    retryable: boolean;
    host: string;
    reason: "http" | "transport" | "timeout";
    status?: number;
    code?: string;
    retryAfterMs?: number;
  }) {
    super(details.publicError.message);
    this.publicError = details.publicError;
    this.retryable = details.retryable;
    this.host = details.host;
    this.reason = details.reason;
    this.status = details.status;
    this.code = details.code;
    this.retryAfterMs = details.retryAfterMs;
  }
}

function isRetryableTransferStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function downloadRetryDelayMs(attempt: number, error: unknown): number {
  const base =
    BOAT_DOWNLOAD_RETRY_DELAYS_MS[Math.min(attempt, BOAT_DOWNLOAD_RETRY_DELAYS_MS.length - 1)] ??
    750;
  if (error instanceof BoatDownloadAttemptError && error.retryAfterMs !== undefined) {
    return Math.max(base, error.retryAfterMs);
  }
  return base;
}

const SAFE_TRANSPORT_CODE = /^[A-Z0-9_]{2,40}$/;

function boatApiStatus(error: unknown): number | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (current instanceof BoatApiError) return current.response.status;
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

/** Extracts a short OS/undici transport code without exposing raw error messages or signed URLs. */
function safeTransportCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = "code" in current ? current.code : undefined;
    if (typeof code === "string" && SAFE_TRANSPORT_CODE.test(code)) return code;
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

/** A signed transfer Boat failed on its side is an outage there, like any other Boat call. */
function transferError(
  direction: "upload" | "download",
  status: number,
  retryAfterMs?: number,
): Error {
  if (status === 429) return new SandboxRateLimitError({ retryAfterMs });
  const message = `Boat file ${direction} failed (HTTP ${status})`;
  return status >= 500 ? new SandboxUnresponsiveError(message) : new Error(message);
}

/**
 * Runs `find` with its records on fd 3 and its errors captured. It exits 1 for any error, but
 * an entry that vanished mid-walk leaves the rest of the listing intact, as do the `skippable`
 * errors a caller names. Anything else, such as an unreadable entry or a listing it could not
 * finish writing, fails the listing.
 */
function boatListingWalk(
  find: string,
  skippable: string[] = [],
  format = FIND_ENTRY_FORMAT,
): string {
  const tolerated = grepLineEndings([VANISHED_ENTRY_ERROR, ...skippable]);
  return [
    `errors=$(${find} -printf '${format}' 2>&1 >&3 3>&-)`,
    "status=$?",
    'if [ "$status" -eq 1 ]; then',
    `  if ! printf '%s\\n' "$errors" | grep -qv ${tolerated}; then status=0;`,
    `  elif printf '%s\\n' "$errors" | grep -q 'Permission denied$'; then status=${BOAT_LISTING_UNREADABLE}; fi`,
    "fi",
    'if [ "$status" -ne 0 ]; then printf \'%s\\n\' "$errors" >&2; fi',
    'exit "$status"',
  ].join("\n");
}

/** Exit status of a listing whose folder is not there. */
const BOAT_LISTING_MISSING = 2;

/** Lists a directory's files and folders, following links as the file browser shows them. */
function listBoatFilesCommand(directory: string): string {
  return [
    "set -o pipefail",
    `directory=${shellQuote(directory)}`,
    `test -d "$directory" || exit ${BOAT_LISTING_MISSING}`,
    "{",
    "exec 3>&1",
    // A link that loops is left out, like a broken one.
    boatListingWalk('find -L "$directory" -mindepth 1 -maxdepth 1 \\( -type f -o -type d \\)', [
      "Too many levels of symbolic links",
    ]),
    "} | base64 -w0",
  ].join("\n");
}

/** Gives the owner write access to everything in the workspace; find does not follow links. */
export const BOAT_WRITABLE_WORKSPACE_COMMAND = `find ${shellQuote(BOAT_WORKSPACE)} \\( -type f -o -type d \\) ! -perm -0200 -exec chmod u+w -- {} + 2>/dev/null || true`;

/** Exit statuses of an archive command that refused a workspace over the export's limits. */
const BOAT_ARCHIVE_TOO_MANY_FILES = 4;
const BOAT_ARCHIVE_TOO_MANY_BYTES = 5;

/**
 * Writes a gzipped pax tar at `archive`, or prepares bounded file lists on a tight disk.
 * The same walk as a listing chooses the files, and a workspace over
 * `limits` is refused from that walk before anything is archived. tar stores hard links as
 * files and symbolic links are never selected. A file that vanished or changed mid-archive is
 * tolerated as the listing tolerates one that vanished mid-walk; any other error fails it.
 */
export function archiveBoatWorkspaceCommand(
  archive: string,
  options: {
    limits?: WorkspaceExportLimits;
    workspace?: string;
    diskOnly?: boolean;
    /** The archive path, always on disk, whose list receives the files to send part by part. */
    largeFiles?: string;
  } = {},
): string {
  const { limits, workspace = BOAT_WORKSPACE } = options;
  const plan = limits && WorkspaceExport.plans.get(limits);
  const memory = archive.startsWith("/dev/shm/");
  const cleanup =
    'rm -f -- "$archive.list" "$archive.list.delta" "$archive.sizes" "$archive.sizes.delta" "$archive.errors"';
  return [
    `archive=${shellQuote(archive)}`,
    ...(limits && !memory ? archiveSpace(false, options.diskOnly) : []),
    `cd ${shellQuote(workspace)} || exit 2`,
    'exec 3> "$archive.list" || exit 2',
    // Names start with `./`, so tar never reads one as an option.
    "(",
    boatListingWalk(
      // Excluded home content is neither counted toward the limits nor read.
      `${workspaceSaveFindCommand()} -fprintf "$archive.sizes" '%s\\n'`,
      [],
      "%p\\0",
    ),
    `) || { status=$?; ${cleanup}; exit "$status"; }`,
    "exec 3>&-",
    ...(limits
      ? [
          `counts=$(awk '{ total += $1 } END { printf "%d %.0f", NR, total }' "$archive.sizes") || { ${cleanup}; exit 2; }`,
          'read -r files bytes <<< "$counts"',
          `if [ "$files" -gt ${Math.floor(limits.maxFiles)} ]; then refusal=${BOAT_ARCHIVE_TOO_MANY_FILES}; elif [ "$bytes" -gt ${Math.floor(limits.maxBytes)} ]; then refusal=${BOAT_ARCHIVE_TOO_MANY_BYTES}; else refusal=0; fi`,
          `if [ "$refusal" -ne 0 ]; then ${reportLimit}; ${cleanup}; exit "$refusal"; fi`,
        ]
      : []),
    ...(plan?.candidates.size ? [`${filterExport(plan)} || { ${cleanup}; exit 86; }`] : []),
    ...(options.largeFiles ? separateLargeFiles(options.largeFiles, cleanup) : []),
    ...(limits ? planArchiveParts(memory, cleanup) : []),
    ...archiveListing(),
    cleanup,
    'exit "$status"',
  ].join("\n");
}

function parseBoatFileEntries(listing: Uint8Array, directory: string): ComputerFileEntry[] {
  return parseFindEntries(Buffer.from(listing).toString("utf8"))
    .filter((entry) => entry.type === "f" || entry.type === "d")
    .map((entry): ComputerFileEntry => {
      const kind = entry.type === "d" ? "dir" : "file";
      return {
        path: normalizeWorkspacePath(path.posix.join(directory, entry.path)),
        kind,
        size: entry.size,
        ...(kind === "file" && (entry.mode & 0o111) !== 0 ? { executable: true } : {}),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** The artifact route refuses files over its size cap with this error. */
function isArtifactTooLarge(error: unknown): boolean {
  return (
    error instanceof BoatApiError &&
    (error.response.status === 413 ||
      (error.response.status === 400 && error.code === "artifact_failed"))
  );
}
