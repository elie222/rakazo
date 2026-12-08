import { t } from "@lingui/core/macro";
import { ClientError, inferAttachmentMimeType } from "@rakazo/core";
import type { ArtifactTarget } from "../pages/artifact-open";
import { uploadArtifactFile } from "../pages/artifact-open";
import { prepareImage } from "./prepare-image";

/**
 * Uploads a picked file as a chat attachment, shrinking a large image first. A repeated
 * `clientNonce` gets back the artifact the first upload made.
 */
export async function uploadAttachment(
  target: ArtifactTarget,
  picked: File,
  clientNonce: string,
  spaceId: string | null,
  expectedThreadId?: string,
) {
  const mimeType = inferAttachmentMimeType(picked.name, picked.type);
  if (!mimeType) throw new ClientError("BAD_REQUEST", t`Unsupported file type: ${picked.name}`);
  const file = await prepareImage(picked);
  return uploadArtifactFile(
    target,
    file,
    { name: picked.name, mimeType, clientNonce, ...(expectedThreadId ? { expectedThreadId } : {}) },
    spaceId,
  );
}
