import { ClientError } from "../primitives/client-error.js";
import { formatFileSize } from "../primitives/format-file-size.js";

const GIB = 1024 ** 3;
const MAX_LIMIT_GIB = 1_000_000;

/**
 * The per-person storage limit in bytes from `USER_STORAGE_LIMIT_GB` (GiB; decimals such as 0.5
 * are allowed). Unset or empty means no limit.
 */
export function userStorageLimitFromEnv(source: {
  USER_STORAGE_LIMIT_GB?: string;
}): number | undefined {
  const value = source.USER_STORAGE_LIMIT_GB?.trim();
  if (!value) return undefined;
  const bytes = Math.floor(Number(value) * GIB);
  if (!/^\d+(\.\d+)?$/.test(value) || bytes < 1 || Number(value) > MAX_LIMIT_GIB) {
    throw new Error(
      `USER_STORAGE_LIMIT_GB must be a number of GiB between 0 and ${MAX_LIMIT_GIB}, such as 15 or 0.5`,
    );
  }
  return bytes;
}

/** Where a person stands against the limit; `limitBytes` is absent when there is none. */
export function storageStanding(usedBytes: number, limitBytes: number | undefined) {
  return {
    usedBytes,
    limitBytes: limitBytes ?? null,
    remainingBytes: limitBytes === undefined ? null : Math.max(0, limitBytes - usedBytes),
  };
}

/** Whether `addBytes` more fit. Going over under concurrent writes is accepted, so this is a snapshot check. */
export function storageHasRoom(
  usedBytes: number,
  limitBytes: number | undefined,
  addBytes: number,
): boolean {
  return limitBytes === undefined || usedBytes + addBytes <= limitBytes;
}

/** Storage is full: the person has to delete files before more can be saved. */
export class StorageFullError extends ClientError {
  constructor(usedBytes: number, limitBytes: number) {
    super(
      "FORBIDDEN",
      `Storage is full: ${formatFileSize(usedBytes)} of ${formatFileSize(limitBytes)} used. Delete files in Artifacts to free space.`,
      "STORAGE_FULL",
    );
    this.name = "StorageFullError";
  }
}
