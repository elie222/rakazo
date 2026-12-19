import { lstat } from "node:fs/promises";
import type { WorkspaceExportLimits } from "@rakazo/adapter-kit";
import type { DataKey } from "@rakazo/db";
import { sealArtifact } from "@rakazo/db";
import { newRevision } from "./home.js";
import { DEFAULT_HOME_ARCHIVE_LIMITS, packHome } from "./home-archive.js";
import { compressHome } from "./home-blocks.js";
import type { StoredHome } from "./home-records.js";
import { createHomeKey } from "./home-records.js";

export const HOMES_PREFIX = "homes/";

export function objectKey(storageId: string, revision: string) {
  return `${HOMES_PREFIX}${storageId}/${revision}`;
}

/** Bound into every sealed segment, so an object moved to another home or revision fails. */
export function sealedId(storageId: string, revision: string) {
  return `home/${storageId}/${revision}`;
}

/** One portable revision for a transfer, without publishing a save on the source. */
export function exportLocalHome(
  directory: string,
  computerId: string,
  spaceKey: DataKey,
  limits: WorkspaceExportLimits,
) {
  async function* archive() {
    if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid local home directory");
    yield* packHome(directory, DEFAULT_HOME_ARCHIVE_LIMITS, limits);
  }
  const { key, wrapped } = createHomeKey(computerId, spaceKey);
  const revision = newRevision();
  return {
    columns: { homeStorageId: key.id, homeStorageKey: wrapped, homeStorageRevision: revision },
    path: objectKey(key.id, revision),
    body: sealArtifact(key, sealedId(key.id, revision), archive()),
  };
}

function measured(source: AsyncIterable<Buffer>) {
  let bytes = 0;
  async function* stream() {
    for await (const chunk of source) {
      bytes += chunk.length;
      yield chunk;
    }
  }
  return { stream: stream(), bytes: () => bytes };
}

export function sealedHome(
  stored: StoredHome,
  revision: string,
  source: AsyncIterable<Buffer>,
  compress: boolean,
) {
  const archive = measured(source);
  const object = measured(
    sealArtifact(
      stored.key,
      sealedId(stored.storageId, revision),
      compress ? compressHome(archive.stream) : archive.stream,
    ),
  );
  return { archive, object };
}
