import { existsSync } from "node:fs";
import path from "node:path";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import { MEETING_TRANSCRIPT_STORAGE_PREFIX } from "@rakazo/adapters";
import { OFFICIAL_REPO_URL } from "@rakazo/core";
import type { Row } from "./transfer-selection.js";
import { TransferError } from "./transfer-selection.js";

const OBJECT_ID = /^object:([0-9a-f-]{36})$/;

const STORAGE_SETUP =
  "To transfer stored files, configure separate object storage on each server. " +
  "On the source, migrate local artifacts with `shared-storage artifacts` and local bot homes " +
  "with `home-storage migrate`. " +
  `See ${OFFICIAL_REPO_URL}/blob/main/docs/self-host-space-transfer.md`;

/**
 * The stored files that move with the rows, by object key: chat files and page pictures under
 * `artifacts/<space>/`, and every saved version of a computer's home under `homes/<storage id>/`.
 * Keys stay the same, so the rows that name them need no change.
 */
export class TransferFiles {
  private readonly artifacts = new Map<string, Set<string>>();
  private readonly homes: Array<{ storageId: string; revision: string | null }> = [];

  constructor(private readonly dataDir: string) {}

  add(table: string, row: Row) {
    if (table === "artifacts" || table === "page_images") {
      const storageKey = String(row.storageKey);
      if (storageKey.startsWith(MEETING_TRANSCRIPT_STORAGE_PREFIX)) return;
      const id = OBJECT_ID.exec(storageKey)?.[1];
      if (!id)
        throw new TransferError(
          `${table} ${String(row.id)} is stored on this server's disk. ${STORAGE_SETUP}`,
        );
      const spaceId = String(row.spaceId);
      const keys = this.artifacts.get(spaceId) ?? new Set();
      keys.add(`artifacts/${spaceId}/${id}`);
      this.artifacts.set(spaceId, keys);
    } else if (table === "computers") {
      if (typeof row.homeDiskId === "string")
        throw new TransferError(
          `Computer ${String(row.id)} uses a remote home disk (${String(row.homeDiskProvider ?? "remote")}): space transfer cannot move remote disks directly`,
        );
      if (typeof row.homeStorageId === "string")
        this.homes.push({
          storageId: row.homeStorageId,
          revision: typeof row.homeStorageRevision === "string" ? row.homeStorageRevision : null,
        });
      else if (existsSync(path.resolve(this.dataDir, "homes", String(row.homeKey))))
        throw new TransferError(
          `Computer ${String(row.id)} has a home only on this server's disk. ${STORAGE_SETUP}`,
        );
    }
  }

  get any() {
    return this.artifacts.size > 0 || this.homes.length > 0;
  }

  /** The keys to copy, sorted, and the files rows name that the storage no longer holds. */
  async resolve(storage: ObjectStorage | undefined) {
    if (!this.any) return { keys: [], missing: [] };
    if (!storage)
      throw new TransferError(
        `These Spaces have stored files but object storage is not configured. ${STORAGE_SETUP}`,
      );
    const keys: string[] = [];
    const missing: string[] = [];
    for (const [spaceId, expected] of this.artifacts) {
      const present = new Set<string>();
      for await (const object of storage.list(`artifacts/${spaceId}/`)) present.add(object.key);
      for (const key of expected) (present.has(key) ? keys : missing).push(key);
    }
    for (const { storageId, revision } of this.homes) {
      const listed: string[] = [];
      for await (const object of storage.list(`homes/${storageId}/`)) listed.push(object.key);
      keys.push(...listed);
      const current = `homes/${storageId}/${revision}`;
      if (revision && !listed.includes(current)) missing.push(current);
    }
    return { keys: keys.sort(), missing: missing.sort() };
  }
}
