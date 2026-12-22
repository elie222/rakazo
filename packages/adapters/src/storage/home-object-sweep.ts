import type { ListedObject, ObjectStorage } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { blockOwners } from "./home-incremental.js";
import { HOMES_PREFIX } from "./home-object.js";
import type { AgentHomeRecords } from "./home-records.js";

const STALE_REVISION_MS = 24 * 60 * 60_000;

// Finish listing before any deletion. Bound both the database lookup and the
// backlog held in memory when many incremental revisions expire together.
const PAGE_SIZE = 1_000;
const MAX_CANDIDATES = 10_000;
type HomeObject = ListedObject & { storageId: string; revision: string };

export async function sweepHomeObjects(
  storage: ObjectStorage,
  records: Pick<AgentHomeRecords, "revisions">,
  now: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const retained = async (ids: string[]) => {
    const result = await records.revisions(ids);
    for (const revisions of result.values()) {
      for (const revision of revisions) {
        const owners = blockOwners(revision);
        if (owners) {
          revisions.add(`blocks/${owners.base}`);
          revisions.add(`blocks/${owners.own}`);
        }
      }
    }
    return result;
  };
  let objects = 0;
  let knownHome = false;
  let retainedBytes = 0;
  let pendingBytes = 0;
  let unknownSizes = 0;
  let deferredObjects = 0;
  const page: HomeObject[] = [];
  const candidates: (HomeObject & { known: boolean })[] = [];
  const classify = async () => {
    signal?.throwIfAborted();
    const kept = await retained([...new Set(page.map((object) => object.storageId))]);
    knownHome ||= kept.size > 0;
    for (const object of page) {
      const { storageId, revision, lastModified, size } = object;
      if (size === undefined) unknownSizes++;
      const revisions = kept.get(storageId);
      const stale = now - lastModified.getTime() > STALE_REVISION_MS;
      if (revisions?.has(revision)) retainedBytes += size ?? 0;
      else if (revisions && !stale) pendingBytes += size ?? 0;
      else if (candidates.length < MAX_CANDIDATES)
        candidates.push({ ...object, known: !!revisions });
      else {
        deferredObjects++;
        pendingBytes += size ?? 0;
      }
    }
    page.length = 0;
  };
  for await (const object of storage.list(HOMES_PREFIX, signal)) {
    signal?.throwIfAborted();
    const [storageId, name, owner, id, extra] = object.key.slice(HOMES_PREFIX.length).split("/");
    if (!storageId || !name || extra !== undefined) continue;
    const revision =
      owner === undefined
        ? name
        : name === "blocks" &&
            owner &&
            /^rev-\d+-[a-f0-9]{32}$/.test(owner) &&
            id &&
            /^[a-f0-9-]{36}$/.test(id)
          ? `blocks/${owner}`
          : undefined;
    if (!revision) continue;
    objects++;
    page.push({ ...object, storageId, revision });
    if (page.length === PAGE_SIZE) await classify();
  }
  if (page.length) await classify();
  signal?.throwIfAborted();
  // An empty result for a populated bucket can mean the wrong database.
  if (objects && !knownHome) {
    getLogger().warn("home.storage.sweep_skipped", { "home.objects.unknown": objects });
    return 0;
  }

  // A save may have published while we were scanning other homes.
  const ids = new Set(candidates.map((object) => object.storageId));
  const latest = ids.size ? await retained([...ids]) : new Map<string, Set<string>>();
  const doomed: string[] = [];
  let removableBytes = 0;
  for (const { storageId, revision, key, size, known } of candidates) {
    if (latest.get(storageId)?.has(revision)) retainedBytes += size ?? 0;
    else if (latest.has(storageId) !== known) pendingBytes += size ?? 0;
    else {
      doomed.push(key);
      removableBytes += size ?? 0;
    }
  }
  signal?.throwIfAborted();
  getLogger().info("home.storage.inventory", {
    objects,
    deferredObjects,
    retainedBytes,
    pendingBytes,
    removableBytes,
    unknownSizes,
    removableObjects: doomed.length,
  });
  if (doomed.length) await storage.delete(doomed, signal);
  return doomed.length;
}
