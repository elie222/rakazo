import { getMaxUploadSizeBytes } from "../bootstrap";
import { rpc, withSpaceHeaders } from "../query/rpc";

export type ArtifactTarget = { botId: string } | { groupId: string };

export function decodeArtifactBase64(contentBase64: string): Uint8Array {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export async function fetchArtifactBytes(
  target: ArtifactTarget,
  artifactId: string,
): Promise<Uint8Array> {
  const artifact = await rpc.artifacts.get({ ...target, artifactId });
  return decodeArtifactBase64(artifact.contentBase64);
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

export async function fetchArtifactBlob(
  target: ArtifactTarget | null,
  artifactId: string,
): Promise<Blob> {
  const response = await fetch(artifactContentPath(target, artifactId), {
    credentials: "include",
    headers: withSpaceHeaders(),
  });
  if (!response.ok) throw new Error("Could not download");
  return response.blob();
}

export async function downloadArtifactContent(
  target: ArtifactTarget | null,
  artifactId: string,
  name: string,
): Promise<void> {
  const blob = await fetchArtifactBlob(target, artifactId);
  const url = URL.createObjectURL(blob);
  downloadArtifactUrl(name, url);
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function downloadArtifact(
  target: ArtifactTarget,
  artifactId: string,
  name: string,
  mimeType: string,
): Promise<void> {
  const bytes = await fetchArtifactBytes(target, artifactId);
  downloadArtifactBytes(name, mimeType, bytes);
}
