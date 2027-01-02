import { lstatSync } from "node:fs";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import {
  homeStorageMode,
  LocalAgentHomeStore,
  MEETING_TRANSCRIPT_STORAGE_PREFIX,
} from "@rakazo/adapters";
import { OFFICIAL_REPO_URL } from "@rakazo/core";
import type { LocalRehearsal } from "./transfer-local.js";
import type { Row } from "./transfer-selection.js";
import { TransferError } from "./transfer-selection.js";

const OBJECT_ID = /^object:([0-9a-f-]{36})$/;
const OBJECT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOME_STORAGE_ID = /^[a-f0-9]{32}$/;
const SAFE_KEY_SEGMENT = /^[A-Za-z0-9._~-]+$/;

/**
 * Only lets an imported bundle write the keys its export could have produced: the artifacts
 * and home versions of the Spaces and computers travelling in it. A key's shape is checked
 * before any storage backend sees it.
 */
export function assertBundleObjectKey(
  key: string,
  allowed: { spaceIds: ReadonlySet<string>; homeStorageIds: ReadonlySet<string> },
) {
  const segments = key.split("/");
  if (
    !key ||
    segments.some(
      (segment) => !SAFE_KEY_SEGMENT.test(segment) || segment === "." || segment === "..",
    )
  )
    throw new TransferError(`The bundle has an object key that is not a plain path: ${key}`);
  if (
    segments.length === 3 &&
    segments[0] === "artifacts" &&
    allowed.spaceIds.has(segments[1]!) &&
    OBJECT_UUID.test(segments[2]!)
  )
    return;
  if (
    segments.length >= 3 &&
    segments[0] === "homes" &&
    HOME_STORAGE_ID.test(segments[1]!) &&
    allowed.homeStorageIds.has(segments[1]!)
  )
    return;
  throw new TransferError(`The bundle has an object key outside the transferred Spaces: ${key}`);
}

export function artifactObjectKey(spaceId: string, storageKey: string): string | null {
  const id = OBJECT_ID.exec(storageKey)?.[1];
  return id ? `artifacts/${spaceId}/${id}` : null;
}

const STORAGE_SETUP =
  "To transfer stored files, configure separate object storage on each server. " +
  "On the source, migrate local artifacts with `shared-storage artifacts` and local bot homes " +
  "with `home-storage migrate`. " +
  `See ${OFFICIAL_REPO_URL}/blob/main/docs/self-host-space-transfer.md`;

/**
 * The stored files that move with the rows, by object key: chat files and page pictures under
 * `artifacts/<space>/`, and every saved version of a computer's home under `homes/<storage id>/`.
 * Existing objects keep their keys. A rehearsal can also convert local files.
 */
export class TransferFiles {
  private readonly artifacts = new Map<string, Set<string>>();
  private readonly homes: Array<{ storageId: string; revision: string | null }> = [];

  constructor(
    private readonly dataDir: string,
    private readonly local?: LocalRehearsal,
  ) {}

  add(table: string, row: Row) {
    if (table === "space_keys") this.local?.spaceKey(row);
    if (table === "artifacts" || table === "page_images") {
      const storageKey = String(row.storageKey);
      if (storageKey.startsWith(MEETING_TRANSCRIPT_STORAGE_PREFIX)) return;
      const id = OBJECT_ID.exec(storageKey)?.[1];
      if (!id && this.local) return this.local.artifact(String(row.spaceId), storageKey);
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
      if (typeof row.homeStorageId === "string" && this.local && homeStorageMode() === "local")
        throw new TransferError(
          `A local home still references a previous object store. ${STORAGE_SETUP}`,
        );
      if (typeof row.homeStorageId === "string")
        this.homes.push({
          storageId: row.homeStorageId,
          revision: typeof row.homeStorageRevision === "string" ? row.homeStorageRevision : null,
        });
      else {
        const directory = new LocalAgentHomeStore(this.dataDir).pathFor(String(row.homeKey));
        if (!lstatSync(directory, { throwIfNoEntry: false })) return;
        if (this.local) return this.local.home(String(row.id), directory);
        throw new TransferError(
          `Computer ${String(row.id)} has a home only on this server's disk. ${STORAGE_SETUP}`,
        );
      }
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
