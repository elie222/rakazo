import { inferAttachmentMimeType } from "@rakazo/core";
import { prepareImage } from "../../../lib/composer/prepare-image";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { uploadArtifactFile } from "../../../lib/pages/artifact-open";
import type { PendingAttachment } from "../chat/chat-shared";

export async function uploadComposerAttachments({
  attachments,
  clientNonce,
  uploadedBySend,
  target,
  expectedThreadId,
  spaceId,
  unsupportedType,
}: {
  attachments: PendingAttachment[];
  clientNonce: string;
  uploadedBySend: Map<string, WeakMap<File, string>>;
  target: ArtifactTarget;
  expectedThreadId?: string;
  spaceId: string | null;
  unsupportedType: (name: string) => string;
}) {
  const targetId = "groupId" in target ? target.groupId : target.botId;
  const artifactIds: string[] = [];
  const uploaded = uploadedBySend.get(clientNonce) ?? new WeakMap<File, string>();
  uploadedBySend.set(clientNonce, uploaded);
  for (const pending of attachments) {
    const existing = uploaded.get(pending.file);
    if (existing) {
      artifactIds.push(existing);
      continue;
    }
    const mimeType = inferAttachmentMimeType(pending.file.name, pending.file.type);
    if (!mimeType) {
      throw new Error(unsupportedType(pending.file.name));
    }
    const file = await prepareImage(pending.file);
    // Stable per pending attachment, so a retry under a new send nonce
    // (an edited draft) gets back the artifact this upload already made.
    // Scoped to the target: a retry rerouted to a group uploads afresh
    // rather than replaying another chat's artifact.
    const uploadNonce = `attachment:${targetId}:${pending.id}`;
    const artifact = await uploadArtifactFile(
      target,
      file,
      {
        name: pending.file.name,
        mimeType,
        clientNonce: uploadNonce,
        ...("groupId" in target || !expectedThreadId ? {} : { expectedThreadId }),
      },
      spaceId,
    );
    uploaded.set(pending.file, artifact.id);
    artifactIds.push(artifact.id);
  }
  return artifactIds;
}
