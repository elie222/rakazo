import type { Artifact } from "@rakazo/contracts";
import type { File } from "expo-file-system";
import { captureApiRequestContext } from "../api/api";
import { assertSpaceScope } from "../query/query";
import { downloadArtifactBytes } from "./artifact-bytes";
import type { artifactContentRead } from "./artifact-detail-read";
import { artifactDetailFile } from "./artifact-open";

/** Saves an artifact for the Files detail screen. `listed` is its entry in the version list. */
export async function readArtifactDetail(
  read: ReturnType<typeof artifactContentRead>,
  request: Parameters<typeof read.queryFn>[0],
  listed: Artifact | undefined,
): Promise<{ artifact: Artifact; file: File }> {
  const scope = read.queryKey.slice(0, 3).map(String);
  // Older servers list versions without a file type, and need a bot or group to stream bytes.
  if (listed?.mimeType) {
    const assertCurrent = () => assertSpaceScope(read.queryKey);
    assertCurrent();
    const context = await captureApiRequestContext();
    const file = artifactDetailFile(listed.id, listed.mimeType, scope);
    const options = { assertCurrent, signal: request.signal };
    if (await downloadArtifactBytes(context, listed.id, file, options))
      return { artifact: listed, file };
  }
  const { contentBase64, ...artifact } = await read.queryFn(request);
  if (request.signal.aborted) throw request.signal.reason;
  const file = artifactDetailFile(artifact.id, artifact.mimeType, scope);
  file.create({ overwrite: true });
  file.writeSync(contentBase64, { encoding: "base64" });
  return { artifact, file };
}
