import { readResponseWithin, TINYASR_VAD_FILE, tinyAsrModelUrl } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";

const CACHE_NAME = "rakazo-tinyasr-v1";
const MAX_MODEL_GZIP_BYTES = 80 * 1024 * 1024;

type TinyAsrDownloadProgress = {
  loaded: number;
  total: number;
};

async function openCache(): Promise<Cache | null> {
  if (typeof caches === "undefined") return null;
  try {
    return await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

async function gunzip(compressed: ArrayBuffer): Promise<ArrayBuffer> {
  if (typeof DecompressionStream !== "function") {
    throw new Error("This browser cannot decompress TinyASR models.");
  }
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

async function fetchModelBytes(
  file: string,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const url = tinyAsrModelUrl(file);
  const cache = await openCache();
  if (cache) {
    const cached = await cache.match(url);
    if (cached) {
      const buf = await cached.arrayBuffer();
      onProgress?.(buf.byteLength, buf.byteLength);
      return gunzip(buf);
    }
  }
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Could not download TinyASR model (${response.status}).`);
  }
  const total = Number(response.headers.get("content-length")) || 0;
  onProgress?.(0, total);
  const bytes = await readResponseWithin(response, { maxBytes: MAX_MODEL_GZIP_BYTES, signal });
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const compressed = copy.buffer;
  onProgress?.(compressed.byteLength, total || compressed.byteLength);
  if (cache) {
    // Store the gzipped response (~30-38 MiB) so disk usage stays small.
    await bestEffort(
      "cache TinyASR model",
      cache.put(
        url,
        new Response(compressed, {
          headers: {
            "content-type": "application/gzip",
            "content-length": String(compressed.byteLength),
          },
        }),
      ),
    );
  }
  return gunzip(compressed);
}

export async function cachedTinyAsrPackFiles(): Promise<string[]> {
  const cache = await openCache();
  if (!cache) return [];
  const keys = await cache.keys();
  const files: string[] = [];
  for (const request of keys) {
    const name = request.url.split("/").pop()?.replace(/\.gz$/, "");
    if (name?.endsWith(".tzf")) files.push(name);
  }
  return files;
}

export async function downloadTinyAsrPack(
  file: string,
  onProgress?: (progress: TinyAsrDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<{ vad: ArrayBuffer; model: ArrayBuffer }> {
  let vadLoaded = 0;
  let vadTotal = 0;
  let modelLoaded = 0;
  let modelTotal = 0;
  const report = () => {
    onProgress?.({
      loaded: vadLoaded + modelLoaded,
      total: vadTotal + modelTotal,
    });
  };
  const [vad, model] = await Promise.all([
    fetchModelBytes(
      TINYASR_VAD_FILE,
      (loaded, total) => {
        vadLoaded = loaded;
        vadTotal = total;
        report();
      },
      signal,
    ),
    fetchModelBytes(
      file,
      (loaded, total) => {
        modelLoaded = loaded;
        modelTotal = total;
        report();
      },
      signal,
    ),
  ]);
  return { vad, model };
}

export async function clearTinyAsrCache(): Promise<void> {
  if (typeof caches === "undefined") return;
  await bestEffort("clear TinyASR model cache", caches.delete(CACHE_NAME));
}
