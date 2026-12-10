import { ClientError, clientErrorKindForStatus } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { recheckSessionOnUnauthorized, withSpaceHeaders } from "../query/rpc";

export type ArtifactTarget = { botId: string } | { groupId: string };

export function decodeArtifactBase64(contentBase64: string): Uint8Array {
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
  meta: { name: string; mimeType: string; clientNonce: string; expectedThreadId?: string },
  spaceId: string | null,
): Promise<{ id: string }> {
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
  const message =
    typeof body?.error === "string" ? body.error : `Request failed (${response.status})`;
  // A refusal the route answered by kind (a file it will not take, a chat that moved) is the
  // caller's to act on, as the same refusal over RPC would be.
  const kind = clientErrorKindForStatus(response.status);
  throw kind ? new ClientError(kind, message) : new Error(message);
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

function downloadBlob(name: string, blob: Blob): void {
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
