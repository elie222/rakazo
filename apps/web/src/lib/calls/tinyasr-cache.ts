import {
  readResponseWithin,
  TINYASR_VAD_FILE,
  tinyAsrModelArtifact,
  tinyAsrModelUrl,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";

const CACHE_NAME = "rakazo-tinyasr-v1";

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

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("This browser cannot verify TinyASR model integrity.");
  }
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyAndGunzipTinyAsr(
  compressed: ArrayBuffer,
  options: {
    file: string;
    expectedSha256: string;
    maxDecompressedBytes: number;
    signal?: AbortSignal;
  },
): Promise<ArrayBuffer> {
  const actualSha256 = await sha256Hex(compressed);
  if (actualSha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error(`TinyASR model integrity check failed for ${options.file}.`);
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("This browser cannot decompress TinyASR models.");
  }
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const bytes = await readResponseWithin(new Response(stream), {
    maxBytes: options.maxDecompressedBytes,
    tooLargeMessage: `Decompressed TinyASR model ${options.file} exceeds size limit.`,
    signal: options.signal,
  });
  return toArrayBuffer(bytes);
}

async function fetchModelBytes(
  file: string,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const artifact = tinyAsrModelArtifact(file);
  if (!artifact) {
    throw new Error(`Unknown TinyASR model artifact: ${file}`);
  }
  const url = tinyAsrModelUrl(artifact.file);
  const cache = await openCache();
  if (cache) {
    const cached = await cache.match(url);
    if (cached) {
      const buf = await cached.arrayBuffer();
      try {
        const decompressed = await verifyAndGunzipTinyAsr(buf, {
          file: artifact.file,
          expectedSha256: artifact.sha256,
          maxDecompressedBytes: artifact.maxDecompressedBytes,
          signal,
        });
        onProgress?.(buf.byteLength, buf.byteLength);
        return decompressed;
      } catch (error) {
        if (signal?.aborted) throw error;
        // Evict corrupted cache entries and re-download fresh verified bytes.
        await bestEffort("evict corrupted TinyASR cache entry", cache.delete(url));
      }
    }
  }
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Could not download TinyASR model (${response.status}).`);
  }
  const total = Number(response.headers.get("content-length")) || 0;
  onProgress?.(0, total);
  const bytes = await readResponseWithin(response, {
    maxBytes: artifact.gzipBytes,
    tooLargeMessage: `Downloaded TinyASR model ${artifact.file} exceeds expected size.`,
    signal,
  });
  const compressed = toArrayBuffer(bytes);
  const decompressed = await verifyAndGunzipTinyAsr(compressed, {
    file: artifact.file,
    expectedSha256: artifact.sha256,
    maxDecompressedBytes: artifact.maxDecompressedBytes,
    signal,
  });
  onProgress?.(compressed.byteLength, total || compressed.byteLength);
  if (cache) {
    // Store the verified gzipped response (~30-38 MiB) so disk usage stays small.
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
  return decompressed;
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
