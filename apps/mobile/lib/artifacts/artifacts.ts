import type { Artifact, RpcInput, RpcOutput } from "@rakazo/contracts";
import { rpc } from "../api/api";
import type { MobileArtifactTarget } from "./artifact-open";

/**
 * An artifact travels as base64 inside the RPC body: up to the attachment limit (10 MiB) plus
 * a third of encoding overhead. The default RPC timeout is sized for small JSON replies and
 * gives up on a multi-megabyte photo over a relayed cellular link, so downloads get a budget
 * of their own.
 */
export const ARTIFACT_DOWNLOAD_TIMEOUT_MS = 120_000;

export type MobileArtifactSummary = RpcOutput<"artifacts/listSpace">["items"][number];

export function listSpaceArtifacts(input: RpcInput<"artifacts/listSpace">) {
  return rpc("artifacts/listSpace", input);
}

export function removeArtifact(artifactId: string) {
  return rpc("artifacts/remove", { artifactId });
}

export function pinArtifact(artifactId: string, pinned: boolean) {
  return rpc("artifacts/pin", { artifactId, pinned });
}

/** Group scope wins: a bot-scoped read drops rows that also have a group id. */
export function artifactThreadTarget(
  artifact: Pick<Artifact, "botId" | "groupId">,
): MobileArtifactTarget | null {
  if (artifact.groupId) return { groupId: artifact.groupId };
  if (artifact.botId) return { botId: artifact.botId };
  return null;
}

function searchKey(value: string): string {
  // Lowercasing can create new composable sequences, so normalize again afterward.
  return value.normalize("NFC").toLowerCase().normalize("NFC");
}

/** Client-side search over an already-loaded page, matching the web Artifacts page. */
export function matchesArtifactQuery(
  item: Pick<Artifact, "name" | "description">,
  query: string,
): boolean {
  const needle = searchKey(query.trim());
  if (!needle) return true;
  return (
    searchKey(item.name).includes(needle) || searchKey(item.description ?? "").includes(needle)
  );
}
