import type { WorkspaceExportLimits } from "@rakazo/adapter-kit";
import type { Pool, PrismaClient } from "@rakazo/db";
import { contentEncryptionOf } from "@rakazo/db";
import { createObjectStorage } from "./create-object-storage.js";
import { createRemoteDiskProvider } from "./create-remote-disk.js";
import { LocalAgentHomeStore } from "./home.js";
import { DEFAULT_HOME_ARCHIVE_LIMITS } from "./home-archive.js";
import { ObjectAgentHomeStore, PrismaAgentHomeRecords } from "./home-object-store.js";
import { PrismaRemoteDiskHomeRecords, RemoteDiskAgentHomeStore } from "./home-remote-disk.js";
import { workspaceSaveLimits } from "./workspace-save-policy.js";

/**
 * Where homes live: `HOME_STORAGE=local` keeps them under `DATA_DIR` even when object storage is
 * configured for files; `object` (the default) stores them in object storage when it is set.
 */
export function homeStorageMode(env: NodeJS.ProcessEnv = process.env): "local" | "object" {
  const mode = env.HOME_STORAGE?.trim().toLowerCase() || "object";
  if (mode !== "local" && mode !== "object")
    throw new Error('HOME_STORAGE must be "local" or "object"');
  return mode;
}

/**
 * The home store for this deployment: remote POSIX disk when `REMOTE_DISK_PROVIDER` is configured
 * (and `HOME_STORAGE` is not `local`), object storage when `OBJECT_STORAGE_BUCKET` is set and
 * `HOME_STORAGE` is not `local`, otherwise homes stay on local disk under `DATA_DIR`.
 */
export function createAgentHomeStore(
  dataDir: string,
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv = process.env,
  {
    saveLimits = workspaceSaveLimits(env),
    pool,
  }: { saveLimits?: WorkspaceExportLimits; pool?: Pool } = {},
): LocalAgentHomeStore {
  const localOnly = homeStorageMode(env) === "local";
  const storage = localOnly ? undefined : createObjectStorage(env);
  let base: LocalAgentHomeStore;
  if (!storage) {
    base = new LocalAgentHomeStore(dataDir, saveLimits);
  } else {
    const ring = contentEncryptionOf(prisma)?.ring;
    if (!ring) throw new Error("Storing homes in object storage needs content encryption keys");
    base = new ObjectAgentHomeStore(
      dataDir,
      storage,
      new PrismaAgentHomeRecords(prisma, ring, pool),
      DEFAULT_HOME_ARCHIVE_LIMITS,
      saveLimits,
      env.HOME_STORAGE_COMPRESSION === "zstd",
      env.HOME_STORAGE_INCREMENTAL === "true",
    );
  }
  const remoteDisk = localOnly ? undefined : createRemoteDiskProvider(env);
  if (!remoteDisk) return base;
  return new RemoteDiskAgentHomeStore(
    dataDir,
    remoteDisk,
    new PrismaRemoteDiskHomeRecords(prisma),
    base,
    saveLimits,
  );
}
