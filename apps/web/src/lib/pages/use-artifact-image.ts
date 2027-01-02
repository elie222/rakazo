import { useEffect, useLayoutEffect, useState } from "react";
import type { ArtifactTarget } from "./artifact-open";
import { fetchArtifactBlob } from "./artifact-open";

type ImageDownload = {
  promise: Promise<string>;
  consumers: number;
  objectUrl: string | null;
  settled: boolean;
  bytes: number;
};

const downloads = new Map<string, ImageDownload>();

type ArtifactPicture = { target: ArtifactTarget; artifactId: string };

function downloadKey({ target, artifactId }: ArtifactPicture) {
  return JSON.stringify([
    "botId" in target ? "bot" : "group",
    "botId" in target ? target.botId : target.groupId,
    artifactId,
  ]);
}

function releaseUnusedDownload(key: string, download: ImageDownload) {
  // Keep pending work reusable even if its original consumers leave.
  if (download.consumers || !download.settled) return;
  if (download.objectUrl) URL.revokeObjectURL(download.objectUrl);
  if (downloads.get(key) === download) downloads.delete(key);
}

function acquireDownload(target: ArtifactTarget, artifactId: string) {
  const key = downloadKey({ target, artifactId });
  let download = downloads.get(key);
  if (!download) {
    const entry: ImageDownload = {
      consumers: 0,
      objectUrl: null,
      settled: false,
      bytes: 0,
      promise: fetchArtifactBlob(target, artifactId)
        .then((blob) => {
          entry.bytes = blob.size;
          entry.objectUrl = URL.createObjectURL(blob);
          return entry.objectUrl;
        })
        .catch((error) => {
          if (downloads.get(key) === entry) downloads.delete(key);
          throw error;
        })
        .finally(() => {
          entry.settled = true;
          releaseUnusedDownload(key, entry);
        }),
    };
    download = entry;
    downloads.set(key, download);
  }
  return { key, entry: download, release: takeShare(key, download) };
}

function takeShare(key: string, entry: ImageDownload) {
  entry.consumers++;
  return () => {
    entry.consumers--;
    releaseUnusedDownload(key, entry);
  };
}

const MAX_KEPT_BYTES = 64 * 1024 * 1024;

export type ArtifactImageKeeper = ReturnType<typeof createArtifactImageKeeper>;

function createArtifactImageKeeper(maxBytes: number) {
  const kept = new Map<string, { bytes: number; release: () => void }>();
  let allowedKeys = new Set<string>();
  let totalBytes = 0;
  function drop(key: string) {
    const held = kept.get(key);
    if (!held) return;
    kept.delete(key);
    totalBytes -= held.bytes;
    held.release();
  }
  return {
    keep(key: string, entry: ImageDownload) {
      if (!allowedKeys.has(key)) return;
      const held = kept.get(key);
      if (held) {
        kept.delete(key);
        kept.set(key, held);
        return;
      }
      kept.set(key, { bytes: entry.bytes, release: takeShare(key, entry) });
      totalBytes += entry.bytes;
      for (const oldest of kept.keys()) {
        // Keep the last opened image even if it alone exceeds the budget.
        if (totalBytes <= maxBytes || kept.size === 1) break;
        drop(oldest);
      }
    },
    retainOnly(pictures: readonly ArtifactPicture[]) {
      allowedKeys = new Set(pictures.map(downloadKey));
      for (const key of kept.keys()) {
        if (!allowedKeys.has(key)) drop(key);
      }
    },
  };
}

export function useArtifactImageKeeper(
  pictures: readonly ArtifactPicture[],
  maxBytes = MAX_KEPT_BYTES,
) {
  const [keeper] = useState(() => createArtifactImageKeeper(maxBytes));
  // Prune during commit so a newly opened slide cannot evict a picture that still fits.
  useLayoutEffect(() => keeper.retainOnly(pictures), [keeper, pictures]);
  useLayoutEffect(() => () => keeper.retainOnly([]), [keeper]);
  return keeper;
}

/** The picture's address, or null until it is there. */
export function useArtifactImage(...args: Parameters<typeof useArtifactImageLoad>) {
  return useArtifactImageLoad(...args).src;
}

/** The same picture for a place that says when it did not load and offers to try again. */
export function useArtifactImageLoad(
  target: ArtifactTarget | undefined,
  artifactId: string,
  enabled = true,
  keeper?: ArtifactImageKeeper,
) {
  const [image, setImage] = useState<{ key: string; src: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const botId = target && "botId" in target ? target.botId : undefined;
  const groupId = target && "groupId" in target ? target.groupId : undefined;
  useEffect(() => {
    setImage(null);
    if (!enabled || (!botId && !groupId)) return;
    let cancelled = false;
    const owner: ArtifactTarget = botId ? { botId } : { groupId: groupId! };
    const download = acquireDownload(owner, artifactId);
    void download.entry.promise
      .then((objectUrl) => {
        if (cancelled) return;
        keeper?.keep(download.key, download.entry);
        setImage({ key: download.key, src: objectUrl });
      })
      .catch(() => {
        if (!cancelled) setImage({ key: download.key, src: null });
      });
    return () => {
      cancelled = true;
      download.release();
    };
  }, [artifactId, botId, groupId, enabled, keeper, attempt]);
  const settled =
    enabled && target && image?.key === downloadKey({ target, artifactId }) ? image : null;
  return {
    src: settled?.src ?? null,
    failed: settled !== null && settled.src === null,
    retry: () => setAttempt((count) => count + 1),
  };
}
