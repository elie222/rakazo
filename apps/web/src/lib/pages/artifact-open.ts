import { bestEffort } from "@rakazo/logging/best-effort";
import { getMaxUploadSizeBytes } from "../bootstrap";
import { recheckSessionOnUnauthorized, withSpaceHeaders } from "../query/rpc";

export type ArtifactTarget = { botId: string } | { groupId: string };

export function decodeArtifactBase64(contentBase64: string) {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Sends the file's bytes as the request body, so a large file is never held as base64. */
export async function uploadArtifactFile(
  target: ArtifactTarget,
  file: Blob,
  meta: {
    name: string;
    mimeType: string;
    clientNonce: string;
    expectedThreadId?: string;
    pointSource?: "1";
  },
  spaceId: string | null,
): Promise<{ id: string; replayed?: boolean }> {
  const { name, ...rest } = meta;
  const params = new URLSearchParams({ ...target, ...rest });
  return readArtifactResponse(
    await fetch(`/api/artifacts?${params}`, {
      method: "POST",
      headers: withSpaceHeaders(
        {
          "content-type": "application/octet-stream",
          "x-rakazo-file-name": encodeURIComponent(name),
        },
        spaceId,
      ),
      body: file,
    }),
  ).then((response) => response.json());
}

export async function fetchArtifactBlob(target: ArtifactTarget, artifactId: string): Promise<Blob> {
  const params = new URLSearchParams(target);
  const response = await fetch(`/api/artifacts/${encodeURIComponent(artifactId)}?${params}`, {
    headers: withSpaceHeaders(),
  });
  return (await readArtifactResponse(response)).blob();
}

async function readArtifactResponse(response: Response): Promise<Response> {
  if (response.ok) return response;
  recheckSessionOnUnauthorized(response.status);
  const body = await bestEffort("read artifact error", response.json());
  throw new Error(
    typeof body?.error === "string" ? body.error : `Request failed (${response.status})`,
  );
}

export async function fetchArtifactBytes(
  target: ArtifactTarget,
  artifactId: string,
): Promise<Uint8Array> {
  const blob = await fetchArtifactBlob(target, artifactId);
  return new Uint8Array(await blob.arrayBuffer());
}

export function downloadArtifactBytes(name: string, mimeType: string, bytes: Uint8Array): void {
  downloadBlob(name, new Blob([new Uint8Array(bytes)], { type: mimeType }));
}

export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  downloadArtifactUrl(name, url);
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function downloadArtifactUrl(name: string, url: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
}

export async function downloadArtifact(
  target: ArtifactTarget,
  artifactId: string,
  name: string,
): Promise<void> {
  downloadBlob(name, await fetchArtifactBlob(target, artifactId));
}

/** Files over the JSON upload limit are downloaded as a stream, not as base64. */
export function artifactContentPath(target: ArtifactTarget | null, artifactId: string): string {
  const params = new URLSearchParams();
  if (target && "groupId" in target) params.set("groupId", target.groupId);
  else if (target && "botId" in target) params.set("botId", target.botId);
  const query = params.toString();
  return `/api/artifacts/${encodeURIComponent(artifactId)}/content${query ? `?${query}` : ""}`;
}

/** Files the JSON artifact read will refuse are downloaded as a stream instead. */
export function downloadsArtifactAsStream(size: number, limit = getMaxUploadSizeBytes()): boolean {
  return size > limit;
}

/** A stored file with no bot or group on the request, downloaded from the content route. */
export async function downloadArtifactContent(
  target: ArtifactTarget | null,
  artifactId: string,
  name: string,
): Promise<void> {
  const response = await fetch(artifactContentPath(target, artifactId), {
    credentials: "include",
    headers: withSpaceHeaders(),
  });
  if (!response.ok) throw new Error("Could not download");
  downloadBlob(name, await response.blob());
}
