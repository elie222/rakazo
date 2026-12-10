import { createHash } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import { createAdapterContext, DirectUploadError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import {
  attachmentSizeLabel,
  isAttachmentArchiveMimeType,
  isAttachmentAudioMimeType,
} from "@rakazo/contracts";
import {
  AttachmentValidationError,
  attachmentStoredName,
  inferAttachmentMimeType,
  validateAttachmentMimeType,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  createdArtifact,
  findReplayedArtifact,
  persistOwnedArtifactRow,
  privateMemberFor,
  resolveOwnedAttachmentMimeType,
  storeOwnedArtifact,
} from "./artifacts.js";

/** An address a browser can send one large file to, when the deployment takes direct uploads. */
export async function beginDirectUpload(
  deps: { artifacts: ArtifactStore },
  actor: Actor,
  input: { botId: string; name: string; mimeType: string; size: number },
) {
  const direct = deps.artifacts.directUpload;
  if (!direct)
    throw new AttachmentValidationError("Large file uploads are not set up on this server");
  const mimeType = directUploadMimeType(input);
  try {
    return await direct.begin(
      { size: input.size, mimeType },
      createAdapterContext(actor, input.botId, `artifact-upload:${input.botId}`),
    );
  } catch (error) {
    if (error instanceof DirectUploadError) throw new AttachmentValidationError(error.message);
    throw error;
  }
}

function directUploadMimeType(input: { name: string; mimeType: string }): string {
  const inferred = inferAttachmentMimeType(input.name, input.mimeType);
  const mimeType =
    inferred && (isAttachmentArchiveMimeType(inferred) || isAttachmentAudioMimeType(inferred))
      ? inferred
      : input.mimeType;
  validateAttachmentMimeType(mimeType);
  return mimeType;
}

/** Registers a file the browser sent to its address, as the same kind of artifact `create` makes. */
export async function completeDirectUpload(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
  },
  actor: Actor,
  input: {
    botId: string;
    groupId?: string;
    uploadId: string;
    name: string;
    mimeType: string;
    clientNonce: string;
  },
) {
  const memberUserId = input.groupId
    ? null
    : await privateMemberFor(deps.prisma, actor, input.botId);
  const replayed = await findReplayedArtifact(deps.prisma, actor, input, memberUserId);
  if (replayed) return createdArtifact(replayed);
  const direct = deps.artifacts.directUpload;
  if (!direct)
    throw new AttachmentValidationError("Large file uploads are not set up on this server");
  const mimeType = directUploadMimeType(input);
  let held: { id: string; size: number; sha256: string };
  try {
    held = await direct.finish(
      input.uploadId,
      createAdapterContext(actor, input.botId, `artifact-upload:${input.botId}`),
      { maxBytes: direct.maxBytes },
    );
  } catch (error) {
    if (error instanceof DirectUploadError && error.code === "missing") {
      // The other try of this nonce may have finished and deleted the staged file.
      const again = await findReplayedArtifact(deps.prisma, actor, input, memberUserId);
      if (again) return createdArtifact(again);
    }
    if (error instanceof DirectUploadError) throw new AttachmentValidationError(error.message);
    throw error;
  }
  return storeOwnedArtifact(deps, actor, { ...input, mimeType, bytes: new Uint8Array() }, held);
}

/** Streams an upload to storage, hashing and enforcing the size limit as bytes arrive. */
export async function createOwnedArtifactStream(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore; maxUploadSizeBytes: number },
  actor: Actor,
  input: {
    botId: string;
    groupId?: string;
    name: string;
    mimeType: string;
    bytes: AsyncIterable<Uint8Array>;
    clientNonce?: string;
    expectedThreadId?: string;
    signal: AbortSignal;
  },
) {
  // A file sent to a private bot belongs to the sender's own chat with it.
  const memberUserId = input.groupId
    ? null
    : await privateMemberFor(deps.prisma, actor, input.botId);
  const replayed = await findReplayedArtifact(deps.prisma, actor, input, memberUserId);
  if (replayed) return createdArtifact(replayed);
  const mimeType = resolveOwnedAttachmentMimeType(input.name, input.mimeType);
  const storedName = attachmentStoredName(input.name, mimeType);
  const context = {
    ...createAdapterContext(actor, input.botId, `artifact-create:${input.botId}`),
    signal: input.signal,
  };
  let size = 0;
  const hasher = createHash("sha256");
  const bounded = async function* () {
    for await (const chunk of input.bytes) {
      size += chunk.byteLength;
      if (size > deps.maxUploadSizeBytes)
        throw new AttachmentValidationError(
          `Attachment exceeds the ${attachmentSizeLabel(deps.maxUploadSizeBytes)} limit`,
        );
      hasher.update(chunk);
      yield chunk;
    }
    // Failing the stream itself makes the store discard what it wrote.
    if (size === 0) throw new AttachmentValidationError("Attachment content is empty");
  };
  const stored = await deps.artifacts.putStream(
    { name: storedName, mimeType, bytes: bounded() },
    context,
  );
  return persistOwnedArtifactRow(
    deps,
    actor,
    { ...input, name: storedName, mimeType },
    { storageKey: stored.id, size, hash: hasher.digest("hex") },
    context,
    memberUserId,
  );
}
