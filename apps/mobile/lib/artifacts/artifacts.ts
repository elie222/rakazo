import type { Artifact, RpcInput, RpcOutput } from "@rakazo/contracts";
import { rpc } from "../api/api";
import type { MobileArtifactTarget } from "./artifact-open";

/**
 * The default RPC timeout is sized for small JSON replies and gives up on a multi-megabyte photo
 * over a relayed cellular link, so downloads get a budget of their own: the longest silence while
 * streaming bytes, or the whole reply from an older server that sends base64 inside an RPC body.
 */
export const ARTIFACT_DOWNLOAD_TIMEOUT_MS = 120_000;

export type MobileArtifactSummary = RpcOutput<"artifacts/listSpace">["items"][number];

export function listSpaceArtifacts(input: RpcInput<"artifacts/listSpace">) {
  return rpc("artifacts/listSpace", input);
}

export function removeArtifact(artifactId: string) {
  return rpc("artifacts/remove", { artifactId });
}

/** Group scope wins: a bot-scoped read drops rows that also have a group id. */
export function artifactThreadTarget(
  artifact: Pick<Artifact, "botId" | "groupId">,
): MobileArtifactTarget | null {
  if (artifact.groupId) return { groupId: artifact.groupId };
  if (artifact.botId) return { botId: artifact.botId };
  return null;
}
