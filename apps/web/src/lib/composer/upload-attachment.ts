import { t } from "@lingui/core/macro";
import { ClientError, inferAttachmentMimeType } from "@rakazo/core";
import type { ArtifactTarget } from "../pages/artifact-open";
import { uploadArtifactFile } from "../pages/artifact-open";
import { prepareImage } from "./prepare-image";

/**
 * Validates, prepares (resizing oversized images), and uploads one attachment for a chat or
 * task reply. Shared by both composers so MIME checks, image handling, and account/thread guards
 * stay identical.
 */
export async function uploadAttachment(
  target: ArtifactTarget,
  file: File,
  clientNonce: string,
  spaceId: string | null,
  expectedThreadId?: string,
  expectedUserId?: string,
): Promise<{ id: string }> {
  const mimeType = inferAttachmentMimeType(file.name, file.type);
  if (!mimeType) {
    throw new ClientError("BAD_REQUEST", t`Unsupported file type: ${file.name}`);
  }
  const prepared = await prepareImage(file);
  return uploadArtifactFile(
    target,
    prepared,
    {
      name: file.name,
      mimeType,
      clientNonce,
      ...(expectedThreadId ? { expectedThreadId } : {}),
      ...(expectedUserId ? { expectedUserId } : {}),
    },
    spaceId,
  );
}
