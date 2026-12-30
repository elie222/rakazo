import { createHash } from "node:crypto";

export interface ReusableArtifactEntry {
  id: string;
  spaceId: string;
  ownerUserId: string;
  sharedInSpace: boolean;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

/**
 * Compute a lowercase hex SHA-256 digest for content-addressed artifact deduplication.
 */
export function computeArtifactDigest(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function canAccessArtifact(
  entry: ReusableArtifactEntry,
  spaceId: string,
  callerUserId: string,
): boolean {
  if (entry.spaceId !== spaceId) return false;
  return entry.ownerUserId === callerUserId || entry.sharedInSpace;
}

/**
 * Find an existing artifact in the same Space matching both SHA-256 digest and byte size.
 * Never crosses Space boundaries or exposes another member's private artifact.
 */
export function findReusableArtifact(input: {
  spaceId: string;
  callerUserId: string;
  sha256: string;
  sizeBytes: number;
  entries: readonly ReusableArtifactEntry[];
}): ReusableArtifactEntry | null {
  const digest = input.sha256.trim().toLowerCase();
  if (!digest || input.sizeBytes < 0) return null;

  for (const entry of input.entries) {
    if (!canAccessArtifact(entry, input.spaceId, input.callerUserId)) continue;
    if (entry.sizeBytes === input.sizeBytes && entry.sha256.toLowerCase() === digest) {
      return entry;
    }
  }
  return null;
}

/**
 * Search accessible artifacts in the same Space by filename substring so a bot
 * can surface candidates for user confirmation without knowing the artifact ID.
 */
export function matchArtifactsByName(input: {
  spaceId: string;
  callerUserId: string;
  query: string;
  entries: readonly ReusableArtifactEntry[];
  limit?: number;
}): ReusableArtifactEntry[] {
  const needle = input.query.trim().toLowerCase();
  if (!needle) return [];
  const maxResults = Math.max(1, input.limit ?? 10);

  const matches: ReusableArtifactEntry[] = [];
  for (const entry of input.entries) {
    if (!canAccessArtifact(entry, input.spaceId, input.callerUserId)) continue;
    if (entry.name.toLowerCase().includes(needle)) {
      matches.push(entry);
      if (matches.length >= maxResults) break;
    }
  }
  return matches;
}
