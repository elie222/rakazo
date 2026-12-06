import { bestEffort } from "@rakazo/logging/best-effort";
import { withSpaceHeaders } from "../query/rpc";

async function readHttpError(response: Response, fallback: string): Promise<string> {
  const body = (await bestEffort("read artifact error response", response.json())) as {
    error?: unknown;
  } | null;
  return typeof body?.error === "string" ? body.error : fallback;
}

export type ArtifactTarget = { botId: string } | { groupId: string };

export function decodeArtifactBase64(contentBase64: string): Uint8Array {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export async function uploadArtifactFile(
  target: ArtifactTarget,
  file: Blob,
  meta: { name: string; mimeType: string; clientNonce?: string; description?: string },
): Promise<{ id: string }> {
  const params = new URLSearchParams({
    ...target,
    name: meta.name,
    mimeType: meta.mimeType,
    ...(meta.clientNonce ? { clientNonce: meta.clientNonce } : {}),
    ...(meta.description ? { description: meta.description } : {}),
  });
  const response = await fetch(`/api/artifacts?${params.toString()}`, {
    method: "POST",
    headers: withSpaceHeaders({ "content-type": "application/octet-stream" }),
    credentials: "include",
    body: file,
  });
  if (!response.ok) {
    throw new Error(await readHttpError(response, `Upload failed (${response.status})`));
  }
  return (await response.json()) as { id: string };
}

export async function fetchArtifactBlob(target: ArtifactTarget, artifactId: string): Promise<Blob> {
  const params = new URLSearchParams(target);
  const response = await fetch(
    `/api/artifacts/${encodeURIComponent(artifactId)}?${params.toString()}`,
    {
      headers: withSpaceHeaders(),
      credentials: "include",
    },
  );
  if (!response.ok) {
    throw new Error(await readHttpError(response, `Download failed (${response.status})`));
  }
  return response.blob();
}

export async function fetchArtifactBytes(
  target: ArtifactTarget,
  artifactId: string,
): Promise<Uint8Array> {
  const blob = await fetchArtifactBlob(target, artifactId);
  return new Uint8Array(await blob.arrayBuffer());
}

export function downloadArtifactBytes(name: string, mimeType: string, bytes: Uint8Array): void {
  const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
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
  mimeType: string,
): Promise<void> {
  const blob = await fetchArtifactBlob(target, artifactId);
  const typed = blob.type ? blob : new Blob([blob], { type: mimeType });
  const url = URL.createObjectURL(typed);
  downloadArtifactUrl(name, url);
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
