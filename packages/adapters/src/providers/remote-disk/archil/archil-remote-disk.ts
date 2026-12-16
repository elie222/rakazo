import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ComputerFileEntry,
  HomeExportOptions,
  PortableFile,
  RemoteDiskMount,
  RemoteDiskProvider,
} from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError, WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import { withAbort } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type {
  ArchilOptions,
  CreateDiskRequest,
  Delegation,
  DiskListPage,
  ListObjectsOptions,
  ListObjectsResult,
  ObjectMetadata,
  PutObjectOptions,
} from "disk";
import { shellQuote, WorkspacePathError } from "../../../computers/screens/computer-support.js";
import {
  CACHE_DIRECTORY_SIGNATURE,
  isInsideDirectorySet,
  MAX_CACHE_DIRECTORY_TAG_BYTES,
  shouldSkipPortableWorkspaceFile,
  WORKSPACE_SAVE_LIMITS,
} from "../../../storage/workspace-save-policy.js";

const DEFAULT_ARCHIL_REGION = "aws-us-east-1";
const DEFAULT_DISK_PREFIX = "rakazo-";
const ARCHIL_REQUEST_TIMEOUT_SECONDS = 60;
/** Cap per-file in-memory buffering during direct S3 exports when caller sets no lower limit. */
const MAX_BUFFERED_EXPORT_FILE_BYTES = 128 * 1024 * 1024;
/** Cap single-directory listings so huge directories cannot exhaust API memory. */
const MAX_LIST_FILES_ENTRIES = 10_000;
const VALID_DISK_NAME = /^[A-Za-z0-9_-]+$/;
const VALID_DISK_SUFFIX = /^[0-9a-f]{16}$/;
const VALID_REGION = /^[a-z0-9-]+$/;

interface ArchilRemoteDiskConfig {
  apiKey: string;
  region: string;
  prefix: string;
  baseUrl?: string;
  s3BaseUrl?: string;
}

/** The subset of an Archil `Disk` handle this provider uses; tests pass an in-memory stand-in. */
export interface ArchilDiskHandle {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly createdAt?: string;
  createToken(nickname: string): Promise<{ token: string; identifier: string }>;
  removeTokenUser(identifier: string): Promise<void>;
  listDelegations(): Promise<Delegation[]>;
  revokeDelegation(delegation: Pick<Delegation, "clientId" | "inodeId">): Promise<void>;
  delete(): Promise<void>;
  getObject(key: string): Promise<Uint8Array>;
  headObject(key: string): Promise<ObjectMetadata | null>;
  putObject(
    key: string,
    body: string | Uint8Array | ArrayBuffer,
    options?: string | PutObjectOptions,
  ): Promise<unknown>;
  deleteObjects(keys: string[]): Promise<unknown>;
  listObjectsPages(prefix?: string, opts?: ListObjectsOptions): AsyncIterable<ListObjectsResult>;
}

/** The Archil SDK calls this provider makes; tests pass an in-memory stand-in. */
export interface ArchilDiskClient {
  createDisk(
    request: CreateDiskRequest,
  ): Promise<{ disk: ArchilDiskHandle; tokenIdentifier: string | null }>;
  getDisk(diskId: string): Promise<ArchilDiskHandle>;
  listDiskPages(): AsyncIterable<Pick<DiskListPage, "disks">>;
}

/** Reads shared remote-disk connection settings for Archil from the environment. */
export function archilRemoteDiskConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ArchilRemoteDiskConfig {
  const apiKey = env.REMOTE_DISK_API_KEY?.trim();
  if (!apiKey) throw new Error("REMOTE_DISK_API_KEY is required when REMOTE_DISK_PROVIDER=archil");
  const region = env.REMOTE_DISK_REGION?.trim() || DEFAULT_ARCHIL_REGION;
  if (!VALID_REGION.test(region))
    throw new Error("REMOTE_DISK_REGION may use only lower-case letters, digits and dashes");
  const prefix = normalizeDiskPrefix(env.REMOTE_DISK_PREFIX);
  const baseUrl = parseEndpointUrl(env.REMOTE_DISK_ENDPOINT, "REMOTE_DISK_ENDPOINT");
  const s3BaseUrl = parseEndpointUrl(
    env.REMOTE_DISK_OBJECT_ENDPOINT,
    "REMOTE_DISK_OBJECT_ENDPOINT",
  );
  return { apiKey, region, prefix, baseUrl, s3BaseUrl };
}

/** Loads the Archil SDK only when Archil remote disks are configured. */
async function nativeArchilClient(config: ArchilRemoteDiskConfig): Promise<ArchilDiskClient> {
  const { Archil } = await import("disk");
  const options: ArchilOptions = {
    apiKey: config.apiKey,
    region: config.region,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.s3BaseUrl ? { s3BaseUrl: config.s3BaseUrl } : {}),
    timeout: ARCHIL_REQUEST_TIMEOUT_SECONDS,
  };
  const client = new Archil(options);
  return {
    createDisk: (request) => client.disks.create(request),
    getDisk: (diskId) => client.disks.get(diskId),
    listDiskPages: () => client.disks.listPages(),
  };
}

/**
 * Durable remote computer homes backed by Archil POSIX disks.
 * Sandboxes with FUSE mount the disk directly at their workspace root using a per-session
 * disk-scoped token; non-FUSE sandboxes and stopped-computer reads use the disk's S3 object API.
 */
export class ArchilRemoteDiskProvider implements RemoteDiskProvider {
  private loaded: Promise<ArchilDiskClient> | undefined;

  constructor(
    private readonly config: ArchilRemoteDiskConfig,
    private readonly loadClient: () => Promise<ArchilDiskClient> = () => nativeArchilClient(config),
  ) {}

  describe() {
    return {
      id: "archil",
      contractVersion: "1" as const,
      adapterVersion: "0.1.0",
      capabilities: {
        readStoppedFiles: true,
        crossProviderMount: true,
      },
    };
  }

  private client() {
    if (!this.loaded) {
      const pending = this.loadClient().catch((error: unknown) => {
        if (this.loaded === pending) this.loaded = undefined;
        throw error;
      });
      this.loaded = pending;
    }
    return this.loaded;
  }

  async createDisk(
    request: { homeKey: string; uid?: number; gid?: number },
    context: AdapterContext,
  ): Promise<{ diskId: string }> {
    context.signal.throwIfAborted();
    const client = await this.client();
    const prefix = this.config.prefix || DEFAULT_DISK_PREFIX;
    const name = `${prefix}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createPromise = client.createDisk({
      name,
      rootAttrs: {
        uid: request.uid ?? 1000,
        gid: request.gid ?? 1000,
        mode: 0o755,
      },
    });
    let created: { disk: ArchilDiskHandle; tokenIdentifier: string | null };
    try {
      created = await withAbort(createPromise, context.signal);
    } catch (error) {
      // If the caller aborted while creation was in flight, delete any disk that finishes late.
      void bestEffort(
        "delete archil disk created after abort",
        createPromise.then((late) => late.disk.delete()),
      );
      throw error;
    }
    // Do not keep the unused creation-time token active; each sandbox mount mints its own.
    if (created.tokenIdentifier) {
      await bestEffort(
        "revoke initial archil disk token",
        created.disk.removeTokenUser(created.tokenIdentifier),
      );
    }
    return { diskId: created.disk.id };
  }

  async issueMount(
    diskId: string,
    request: { sessionId: string },
    context: AdapterContext,
  ): Promise<RemoteDiskMount> {
    context.signal.throwIfAborted();
    const client = await this.client();
    const disk = await withAbort(client.getDisk(diskId), context.signal);
    const diskName = assertSafeDiskName(disk.name);
    const region = assertSafeRegion(disk.region || this.config.region);

    // Reclaim orphaned delegations from a crashed or killed VM before the replacement mounts.
    await bestEffort(
      "reclaim orphaned archil delegations",
      (async () => {
        const delegations = await withAbort(disk.listDelegations(), context.signal);
        for (const delegation of delegations) {
          if (!delegation.isOrphaned) continue;
          await withAbort(disk.revokeDelegation(delegation), context.signal);
        }
      })(),
    );

    const sessionSlug =
      request.sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48) ||
      randomUUID().replace(/-/g, "").slice(0, 12);
    const tokenPromise = disk.createToken(`rakazo-${sessionSlug}`);
    let issued: { token: string; identifier: string };
    try {
      issued = await withAbort(tokenPromise, context.signal);
    } catch (error) {
      // If cancellation raced with token creation, revoke the token if the server still minted it.
      void bestEffort(
        "revoke archil mount token created after abort",
        tokenPromise.then((late) => disk.removeTokenUser(late.identifier)),
      );
      throw error;
    }
    return {
      diskId: disk.id,
      tokenId: issued.identifier,
      env: { ARCHIL_MOUNT_TOKEN: issued.token },
      mountScript: archilMountScript(diskName, region),
      unmountScript: ARCHIL_UNMOUNT_SCRIPT,
    };
  }

  preflightScript(): string {
    return ARCHIL_PREFLIGHT_SCRIPT;
  }

  checkMountedScript(): string {
    return ARCHIL_CHECK_MOUNTED_SCRIPT;
  }

  unmountScript(): string {
    return ARCHIL_UNMOUNT_SCRIPT;
  }

  async revokeMount(diskId: string, tokenId: string, context: AdapterContext): Promise<void> {
    context.signal.throwIfAborted();
    const client = await this.client();
    try {
      const disk = await withAbort(client.getDisk(diskId), context.signal);
      await withAbort(disk.removeTokenUser(tokenId), context.signal);
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw error;
    }
  }

  async deleteDisk(diskId: string, context: AdapterContext): Promise<void> {
    context.signal.throwIfAborted();
    const client = await this.client();
    try {
      const disk = await withAbort(client.getDisk(diskId), context.signal);
      await withAbort(disk.delete(), context.signal);
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw error;
    }
  }

  async listFiles(
    diskId: string,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    context.signal.throwIfAborted();
    const rel = normalizeDirectory(directory);
    const prefix = rel ? `${rel}/` : "";
    const client = await this.client();
    const disk = await withAbort(client.getDisk(diskId), context.signal);
    const entries = new Map<string, ComputerFileEntry>();
    for await (const page of disk.listObjectsPages(prefix || undefined, { recursive: false })) {
      context.signal.throwIfAborted();
      for (const dirPrefix of page.commonPrefixes) {
        if (entries.size >= MAX_LIST_FILES_ENTRIES) break;
        const clean = trimTrailingSlashes(dirPrefix);
        if (!clean || clean === rel) continue;
        entries.set(clean, { path: clean, kind: "dir", size: 0 });
      }
      for (const obj of page.objects) {
        if (entries.size >= MAX_LIST_FILES_ENTRIES) break;
        if (!obj.key || obj.key.endsWith("/")) continue;
        const clean = normalizePosixObjectKey(obj.key);
        if (!clean || clean === rel) continue;
        entries.set(clean, { path: clean, kind: "file", size: obj.size });
      }
      if (entries.size >= MAX_LIST_FILES_ENTRIES) break;
    }
    return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  async listAllFilePaths(
    diskId: string,
    prefix: string,
    context: AdapterContext,
  ): Promise<string[]> {
    context.signal.throwIfAborted();
    const rel = normalizeDirectory(prefix);
    const listPrefix = rel ? `${rel}/` : undefined;
    const client = await this.client();
    const disk = await withAbort(client.getDisk(diskId), context.signal);
    const paths: string[] = [];
    for await (const page of disk.listObjectsPages(listPrefix, { recursive: true })) {
      context.signal.throwIfAborted();
      for (const obj of page.objects) {
        if (!obj.key || obj.key.endsWith("/")) continue;
        const normalized = normalizePosixObjectKey(obj.key);
        if (normalized) paths.push(normalized);
      }
    }
    return paths;
  }

  async readFile(
    diskId: string,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    context.signal.throwIfAborted();
    const key = normalizeFileKey(filePath);
    const client = await this.client();
    const disk = await withAbort(client.getDisk(diskId), context.signal);
    if (options?.maxBytes !== undefined) {
      const meta = await withAbort(disk.headObject(key), context.signal);
      if (!meta) throw notFoundError(key);
      if (meta.size > options.maxBytes) throw new SandboxFileTooLargeError(options.maxBytes);
    }
    let bytes: Uint8Array;
    try {
      bytes = await withAbort(disk.getObject(key), context.signal);
    } catch (error) {
      if (isNotFoundError(error)) throw notFoundError(key);
      throw error;
    }
    if (options?.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
      throw new SandboxFileTooLargeError(options.maxBytes);
    }
    return bytes;
  }

  async writeFile(diskId: string, file: PortableFile, context: AdapterContext): Promise<void> {
    context.signal.throwIfAborted();
    const key = normalizeFileKey(file.path);
    const client = await this.client();
    const disk = await withAbort(client.getDisk(diskId), context.signal);
    await withAbort(
      disk.putObject(key, file.content, {
        uid: 1000,
        gid: 1000,
        mode: file.executable ? 0o755 : 0o644,
      }),
      context.signal,
    );
  }

  async deleteFiles(
    diskId: string,
    paths: readonly string[],
    context: AdapterContext,
  ): Promise<void> {
    context.signal.throwIfAborted();
    const keys = paths
      .map((entry) => normalizePosixObjectKey(entry))
      .filter((entry): entry is string => Boolean(entry));
    if (!keys.length) return;
    const client = await this.client();
    const disk = await withAbort(client.getDisk(diskId), context.signal);
    await withAbort(disk.deleteObjects(keys), context.signal);
  }

  async *exportFiles(
    diskId: string,
    context: AdapterContext,
    options?: HomeExportOptions,
  ): AsyncIterable<PortableFile> {
    context.signal.throwIfAborted();
    const baseDir = normalizeDirectory(options?.directory ?? "");
    const prefix = baseDir ? `${baseDir}/` : "";
    const client = await this.client();
    const disk = await withAbort(client.getDisk(diskId), context.signal);
    const listed: Array<{ rawKey: string; normalized: string; size: number }> = [];
    const cacheTagKeys: Array<{ rawKey: string; dir: string; size: number }> = [];
    for await (const page of disk.listObjectsPages(prefix || undefined, { recursive: true })) {
      context.signal.throwIfAborted();
      for (const obj of page.objects) {
        if (!obj.key || obj.key.endsWith("/")) continue;
        const normalized = normalizePosixObjectKey(obj.key);
        if (!normalized || shouldSkipPortableWorkspaceFile(normalized)) continue;
        if (normalized.endsWith("/CACHEDIR.TAG")) {
          cacheTagKeys.push({
            rawKey: obj.key,
            dir: normalized.slice(0, normalized.length - "/CACHEDIR.TAG".length),
            size: obj.size,
          });
        }
        listed.push({ rawKey: obj.key, normalized, size: obj.size });
        if (listed.length > WORKSPACE_SAVE_LIMITS.maxFiles) {
          throw new WorkspaceTooLargeError("files");
        }
      }
    }
    const cacheDirs = new Set<string>();
    for (const tag of cacheTagKeys) {
      context.signal.throwIfAborted();
      if (tag.size > MAX_CACHE_DIRECTORY_TAG_BYTES) continue;
      try {
        const bytes = await withAbort(disk.getObject(tag.rawKey), context.signal);
        if (
          bytes.byteLength <= MAX_CACHE_DIRECTORY_TAG_BYTES &&
          Buffer.from(bytes).toString("utf8").startsWith(CACHE_DIRECTORY_SIGNATURE)
        ) {
          cacheDirs.add(tag.dir);
        }
      } catch (error) {
        if (isNotFoundError(error)) continue;
        throw error;
      }
    }
    for (const obj of listed) {
      context.signal.throwIfAborted();
      if (isInsideDirectorySet(obj.normalized, cacheDirs)) continue;
      const relative = baseDir
        ? obj.normalized.startsWith(prefix)
          ? obj.normalized.slice(prefix.length)
          : ""
        : obj.normalized;
      if (!relative) continue;
      if (options?.skipHidden && relative.split("/")[0]?.startsWith(".")) continue;
      const effectiveMaxFileBytes = options?.maxFileBytes ?? MAX_BUFFERED_EXPORT_FILE_BYTES;
      const onOversized = (bytes: number) => {
        if (options?.maxFileBytes !== undefined) {
          options.onOversizedFile?.(bytes);
          return;
        }
        throw new SandboxFileTooLargeError(effectiveMaxFileBytes);
      };
      if (obj.size > effectiveMaxFileBytes) {
        onOversized(obj.size);
        continue;
      }
      try {
        const content = await withAbort(disk.getObject(obj.rawKey), context.signal);
        if (content.byteLength > effectiveMaxFileBytes) {
          onOversized(content.byteLength);
          continue;
        }
        yield { path: relative, content };
      } catch (error) {
        if (isNotFoundError(error)) {
          // File vanished while exporting; skip like local workspace walks do.
          getLogger().debug("archil.export_vanished", { diskId, key: obj.rawKey });
          continue;
        }
        throw error;
      }
    }
  }

  async *listOwnedDiskIds(
    context: AdapterContext,
  ): AsyncIterable<{ diskId: string; createdAt?: Date }> {
    context.signal.throwIfAborted();
    const client = await this.client();
    const prefix = this.config.prefix || DEFAULT_DISK_PREFIX;
    for await (const page of client.listDiskPages()) {
      context.signal.throwIfAborted();
      for (const disk of page.disks) {
        if (
          !disk.name.startsWith(prefix) ||
          !VALID_DISK_SUFFIX.test(disk.name.slice(prefix.length))
        ) {
          continue;
        }
        const parsed = disk.createdAt ? new Date(disk.createdAt) : undefined;
        yield {
          diskId: disk.id,
          createdAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined,
        };
      }
    }
  }
}

const ARCHIL_IS_MOUNTED_FN = [
  "is_archil_mounted() {",
  "  awk -v p=\"$1\" '$2 == p && ($3 ~ /^fuse/ || $1 ~ /archil/) { found=1 } END { exit(found ? 0 : 1) }' /proc/mounts",
  "}",
].join("\n");

/**
 * Resolves the `archil` CLI strictly from standard system install paths (never guest-writable
 * `$HOME/.local/bin` or arbitrary `$PATH` entries) so guest processes cannot hijack mounts.
 */
const ARCHIL_RESOLVE_BIN = [
  'archil_bin=""',
  "for candidate in /usr/local/bin/archil /usr/bin/archil; do",
  '  if [ -x "$candidate" ]; then archil_bin="$candidate"; break; fi',
  "done",
].join("\n");

const ARCHIL_PREFLIGHT_CHECKS = [
  '[ -e /dev/fuse ] || { echo "Archil remote disk mount requires /dev/fuse in this sandbox" >&2; exit 1; }',
  ARCHIL_RESOLVE_BIN,
  '[ -n "$archil_bin" ] || { echo "archil CLI must be pre-installed in /usr/local/bin or /usr/bin" >&2; exit 1; }',
  'if [ "$(id -u)" -ne 0 ]; then',
  '  ARCHIL_MOUNT_TOKEN=preflight sudo -n --preserve-env=ARCHIL_MOUNT_TOKEN "$archil_bin" --version >/dev/null 2>&1 || {',
  '    echo "Archil remote disk mount requires passwordless sudo preserving ARCHIL_MOUNT_TOKEN" >&2',
  "    exit 1",
  "  }",
  "fi",
].join("\n");

const ARCHIL_PREFLIGHT_SCRIPT = ARCHIL_PREFLIGHT_CHECKS;

const ARCHIL_CHECK_MOUNTED_SCRIPT = [
  'target="$1"',
  '[ -n "$target" ] || { echo "missing mount target" >&2; exit 2; }',
  ARCHIL_IS_MOUNTED_FN,
  'is_archil_mounted "$target"',
].join("\n");

function archilMountScript(diskName: string, region: string): string {
  const quotedDisk = shellQuote(assertSafeDiskName(diskName));
  const quotedRegion = shellQuote(assertSafeRegion(region));
  return [
    'target="$1"',
    '[ -n "$target" ] || { echo "missing mount target" >&2; exit 1; }',
    ARCHIL_IS_MOUNTED_FN,
    'uid="$(id -u)"',
    'gid="$(id -g)"',
    'if is_archil_mounted "$target"; then',
    '  echo "Archil remote disk target is already mounted" >&2',
    "  exit 1",
    "fi",
    ARCHIL_PREFLIGHT_CHECKS,
    'mkdir -p "$target"',
    'if [ "$uid" -eq 0 ]; then',
    `  "$archil_bin" mount ${quotedDisk} "$target" --region ${quotedRegion}`,
    "else",
    `  sudo -n --preserve-env=ARCHIL_MOUNT_TOKEN "$archil_bin" mount ${quotedDisk} "$target" --region ${quotedRegion}`,
    "fi",
    "cleanup_mount() {",
    '  if [ "$uid" -eq 0 ]; then',
    '    "$archil_bin" unmount "$target" >/dev/null 2>&1 || true',
    "  else",
    '    sudo -n "$archil_bin" unmount "$target" >/dev/null 2>&1 || true',
    "  fi",
    "}",
    'if [ "$uid" -ne 0 ] && [ ! -w "$target" ]; then',
    '  sudo -n chown "$uid:$gid" "$target" || { cleanup_mount; exit 1; }',
    "fi",
    'mkdir -p "$target/.browser-profiles" || { cleanup_mount; exit 1; }',
  ].join("\n");
}

/** Always use `archil unmount` (never `umount` or `--force`) so buffered writes flush and delegations release. */
export const ARCHIL_UNMOUNT_SCRIPT = [
  'target="$1"',
  '[ -n "$target" ] || { echo "missing mount target" >&2; exit 1; }',
  ARCHIL_IS_MOUNTED_FN,
  'if ! is_archil_mounted "$target"; then exit 0; fi',
  ARCHIL_RESOLVE_BIN,
  '[ -n "$archil_bin" ] || { echo "archil CLI not found for unmount" >&2; exit 1; }',
  'if [ "$(id -u)" -eq 0 ]; then',
  '  "$archil_bin" unmount "$target"',
  "else",
  '  sudo -n "$archil_bin" unmount "$target"',
  "fi",
].join("\n");

function normalizeDiskPrefix(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) return DEFAULT_DISK_PREFIX;
  if (!VALID_DISK_NAME.test(trimmed))
    throw new Error("REMOTE_DISK_PREFIX may use only letters, digits, dashes and underscores");
  return trimmed.endsWith("-") ? trimmed : `${trimmed}-`;
}

function parseEndpointUrl(value: string | undefined, name: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${name} must be an HTTPS URL`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`${name} must use https:// (http:// is allowed only for loopback addresses)`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error(`${name} must not include credentials or a fragment`);
  }
  return trimmed;
}

function assertSafeDiskName(name: string): string {
  const trimmed = name.trim();
  if (!VALID_DISK_NAME.test(trimmed)) {
    throw new Error(`Unexpected Archil disk name: ${JSON.stringify(name)}`);
  }
  return trimmed;
}

function assertSafeRegion(region: string): string {
  const trimmed = region.trim();
  if (!VALID_REGION.test(trimmed)) {
    throw new Error(`Unexpected Archil region: ${JSON.stringify(region)}`);
  }
  return trimmed;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function normalizeDirectory(directory: string): string {
  return normalizePosixObjectKey(directory);
}

/**
 * Normalizes a POSIX object key returned by Archil without rewriting literal backslashes
 * (valid characters in Linux filenames), while still rejecting `..` path traversal segments.
 */
function normalizePosixObjectKey(value: string): string {
  const segments = value.split("/").filter((segment) => segment && segment !== ".");
  if (segments.includes("..")) throw new WorkspacePathError("Path escapes the computer workspace");
  return segments.join("/");
}

function normalizeFileKey(filePath: string): string {
  const normalized = normalizePosixObjectKey(filePath);
  if (!normalized) throw new WorkspacePathError(`Invalid workspace path: ${filePath}`);
  return normalized;
}

function notFoundError(key: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: no such file: ${key}`), { code: "ENOENT" });
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: number; statusCode?: number; code?: string };
  return (
    candidate.status === 404 ||
    candidate.statusCode === 404 ||
    candidate.code === "NoSuchKey" ||
    candidate.code === "NotFound" ||
    candidate.code === "ENOENT"
  );
}
