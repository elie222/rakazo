import type { ListedObject, ObjectStorage } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { HOMES_PREFIX } from "./home-object.js";
import type { AgentHomeRecords } from "./home-records.js";

const STALE_REVISION_MS = 24 * 60 * 60_000;

export async function sweepHomeObjects(
  storage: ObjectStorage,
  records: AgentHomeRecords,
  now: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const homes = new Set<string>();
  const objects: Array<ListedObject & { storageId: string; revision: string }> = [];
  for await (const object of storage.list(HOMES_PREFIX, signal)) {
    signal?.throwIfAborted();
    const [storageId, revision, extra] = object.key.slice(HOMES_PREFIX.length).split("/");
    if (!storageId || !revision || extra !== undefined) continue;
    homes.add(storageId);
    objects.push({ ...object, storageId, revision });
  }
  signal?.throwIfAborted();
  const kept = await records.revisions([...homes]);
  // An empty result for a populated bucket can mean the wrong database.
  if (homes.size && !kept.size) {
    getLogger().warn("home.storage.sweep_skipped", { "home.objects.unknown": homes.size });
    return 0;
  }

  let retainedBytes = 0;
  let pendingBytes = 0;
  let unknownSizes = 0;
  const candidates = objects.filter(({ storageId, revision, lastModified, size }) => {
    if (size === undefined) unknownSizes++;
    const revisions = kept.get(storageId);
    if (revisions?.has(revision)) retainedBytes += size ?? 0;
    else if (!revisions || now - lastModified.getTime() > STALE_REVISION_MS) return true;
    else pendingBytes += size ?? 0;
    return false;
  });

  // A save may have published while we were scanning other homes.
  signal?.throwIfAborted();
  const ids = new Set(candidates.map((object) => object.storageId));
  const latest = ids.size ? await records.revisions([...ids]) : kept;
  const doomed: string[] = [];
  let removableBytes = 0;
  for (const { storageId, revision, key, size } of candidates) {
    if (latest.get(storageId)?.has(revision)) retainedBytes += size ?? 0;
    else if (latest.has(storageId) !== kept.has(storageId)) pendingBytes += size ?? 0;
    else {
      doomed.push(key);
      removableBytes += size ?? 0;
    }
  }
  signal?.throwIfAborted();
  getLogger().info("home.storage.inventory", {
    objects: objects.length,
    retainedBytes,
    pendingBytes,
    removableBytes,
    unknownSizes,
    removableObjects: doomed.length,
  });
  if (doomed.length) await storage.delete(doomed, signal);
  return doomed.length;
}
