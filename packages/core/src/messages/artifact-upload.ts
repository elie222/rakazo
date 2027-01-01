import { ATTACHMENT_SINGLE_UPLOAD_MAX_BYTES } from "@rakazo/contracts";
import { retry } from "../primitives/retry.js";

// A stalled upload fails rather than holding its send open; the deadline grows with the file, so
// a slow connection that is still moving finishes.
const UPLOAD_BASE_TIMEOUT_MS = 60_000;
const UPLOAD_MIN_BYTES_PER_MS = 32;

export type ArtifactTarget = { botId: string } | { groupId: string };

export type ArtifactUploadMeta = {
  name: string;
  mimeType: string;
  clientNonce: string;
  expectedThreadId?: string;
  pointSource?: "1";
};

type RequestBody = NonNullable<RequestInit["body"]>;

/** The bytes to upload; a `Blob` is one. */
export type ArtifactUploadSource = { size: number; slice(start: number, end: number): RequestBody };

/** How one platform reaches its server. */
export type ArtifactUploadTransport = {
  /** One request, with the server's address and the caller's auth and Space headers added. */
  send(
    path: string,
    init: { method: string; headers: Record<string, string>; body: RequestBody },
    timeoutMs?: number,
  ): Promise<Response>;
  /** The JSON of an ok answer; throws the platform's own error for a refusal. */
  read(response: Response): Promise<unknown>;
  /** `bestEffort` from @rakazo/logging, which core does not import. */
  bestEffort(operation: string, work: Promise<unknown>): Promise<unknown>;
};

type UploadedArtifact = { id: string; replayed?: boolean };

const uploadTimeoutMs = (bytes: number) =>
  UPLOAD_BASE_TIMEOUT_MS + Math.ceil(bytes / UPLOAD_MIN_BYTES_PER_MS);

/** Sends the file's bytes as they are (single request <= 50 MiB, chunked above that). */
export async function uploadArtifactBytes(
  target: ArtifactTarget,
  source: ArtifactUploadSource,
  meta: ArtifactUploadMeta,
  transport: ArtifactUploadTransport,
): Promise<UploadedArtifact> {
  if (source.size > ATTACHMENT_SINGLE_UPLOAD_MAX_BYTES) {
    return uploadArtifactBytesChunked(target, source, meta, transport);
  }
  const { name, ...rest } = meta;
  const params = new URLSearchParams({ ...target, ...rest });
  return transport.read(
    await transport.send(
      `/api/artifacts?${params}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "x-rakazo-file-name": encodeURIComponent(name),
        },
        body: source.slice(0, source.size),
      },
      uploadTimeoutMs(source.size),
    ),
  ) as Promise<UploadedArtifact>;
}

async function uploadArtifactBytesChunked(
  target: ArtifactTarget,
  source: ArtifactUploadSource,
  meta: ArtifactUploadMeta,
  transport: ArtifactUploadTransport,
): Promise<UploadedArtifact> {
  const init = (await transport.read(
    await transport.send(
      "/api/artifacts/uploads",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...target,
          name: meta.name,
          mimeType: meta.mimeType,
          size: source.size,
          clientNonce: meta.clientNonce,
          ...(meta.expectedThreadId ? { expectedThreadId: meta.expectedThreadId } : {}),
          ...(meta.pointSource === "1" ? { pointSource: true } : {}),
        }),
      },
      UPLOAD_BASE_TIMEOUT_MS,
    ),
  )) as { uploadId: string; uploadToken: string; chunkSize: number; partCount: number };

  const uploadPath = `/api/artifacts/uploads/${encodeURIComponent(init.uploadId)}`;
  const jsonHeaders = {
    "content-type": "application/json",
    "x-rakazo-upload-token": init.uploadToken,
  };
  const uploadedParts: Array<{ partNumber: number; receipt: string }> = [];
  try {
    for (let partNumber = 1; partNumber <= init.partCount; partNumber += 1) {
      const start = (partNumber - 1) * init.chunkSize;
      const end = Math.min(start + init.chunkSize, source.size);
      const chunk = source.slice(start, end);
      const putPart = async () =>
        (await transport.read(
          await transport.send(
            `${uploadPath}/parts/${partNumber}`,
            {
              method: "PUT",
              headers: {
                "content-type": "application/octet-stream",
                "x-rakazo-upload-token": init.uploadToken,
              },
              body: chunk,
            },
            uploadTimeoutMs(end - start),
          ),
        )) as { partNumber: number; receipt: string };

      // Retry once on transient network/proxy hiccups before failing the upload.
      const uploaded = await retry(putPart, { attempts: 2, delayMs: 0, retryable: () => true });
      uploadedParts.push({ partNumber: uploaded.partNumber, receipt: uploaded.receipt });
    }

    return transport.read(
      await transport.send(
        `${uploadPath}/complete`,
        {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ parts: uploadedParts }),
        },
        uploadTimeoutMs(source.size),
      ),
    ) as Promise<UploadedArtifact>;
  } catch (error) {
    if (uploadedParts.length > 0) {
      void transport.bestEffort(
        "abort chunked artifact upload",
        transport.send(uploadPath, {
          method: "DELETE",
          headers: jsonHeaders,
          body: JSON.stringify({ receipts: uploadedParts.map((part) => part.receipt) }),
        }),
      );
    }
    throw error;
  }
}
