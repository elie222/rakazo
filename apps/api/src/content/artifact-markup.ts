import type { ArtifactStore } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import { ImageMarkupError, renderImageMarkup } from "@rakazo/adapters";
import type { Actor, ImageMark } from "@rakazo/contracts";
import {
  ARTIFACT_NAME_MAX_LENGTH,
  attachmentMaxCount,
  isAttachmentImageMimeType,
} from "@rakazo/contracts";
import { attachmentExtensionForMimeType, ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { ChatMovedError } from "@rakazo/db";
import { privateMemberFor } from "./artifact-audience.js";
import {
  createdArtifact,
  findClientArtifact,
  findReplayedArtifact,
  storeOwnedArtifact,
} from "./artifacts.js";

const MAX_CONCURRENT_MARKUP_RENDERS = 4;
let activeMarkupRenders = 0;
const markupRenderWaiters: Array<() => void> = [];

export async function withMarkupRenderSlot<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  if (activeMarkupRenders < MAX_CONCURRENT_MARKUP_RENDERS) activeMarkupRenders += 1;
  else {
    await new Promise<void>((resolve, reject) => {
      const waiter = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const at = markupRenderWaiters.indexOf(waiter);
        if (at >= 0) markupRenderWaiters.splice(at, 1);
        reject(signal?.reason);
      };
      markupRenderWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  try {
    signal?.throwIfAborted();
    return await fn();
  } finally {
    // The slot goes straight to the longest waiter, still counted, so a newcomer cannot take it.
    const next = markupRenderWaiters.shift();
    if (next) next();
    else activeMarkupRenders -= 1;
  }
}

/**
 * A copy of a picture in this chat with the marks drawn on it, stored as a file of its own so the
 * original stays as it was. A retry with the same nonce returns the copy it made.
 */
export async function markUpArtifact(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
    maxUploadSizeBytes?: number;
    maxAttachmentsPerMessage?: number;
  },
  actor: Actor,
  input: {
    botId: string;
    groupId?: string;
    artifactId: string;
    marks: ImageMark[];
    clientNonce: string;
    /** The chat the client shows; refused unless the copy lands in that chat's audience. */
    expectedThreadId?: string;
  },
  signal?: AbortSignal,
) {
  const expectedMemberUserId = input.groupId
    ? null
    : await privateMemberFor(deps.prisma, actor, input.botId);
  const replayed = await findReplayedArtifact(deps.prisma, actor, input, expectedMemberUserId);
  if (replayed) return createdArtifact(replayed);
  // The picture and its marked copy go in one message.
  if (attachmentMaxCount(deps) < 2)
    throw new ClientError("BAD_REQUEST", "This deployment allows one attachment per message.");
  const original = await findClientArtifact(deps.prisma, actor, {
    artifactId: input.artifactId,
    botId: input.botId,
    groupId: input.groupId,
  });
  // A private-chat original must never be copied into a shared chat after a mode switch.
  if (original.memberUserId && original.memberUserId !== expectedMemberUserId)
    throw new ChatMovedError();
  if (!isAttachmentImageMimeType(original.mimeType))
    throw new ClientError("BAD_REQUEST", "Only a picture can be marked up.");
  // The picture is read once a slot is held, so the calls waiting for one hold no picture.
  const marked = await withMarkupRenderSlot(
    async () =>
      renderImageMarkup(
        await deps.artifacts.get(
          original.storageKey,
          createAdapterContext(actor, input.botId, `artifact-get:${original.id}`),
        ),
        input.marks,
        deps.maxUploadSizeBytes,
      ),
    signal,
  ).catch((error: unknown) => {
    if (error instanceof ImageMarkupError) throw new ClientError("BAD_REQUEST", error.message);
    throw error;
  });
  const stem = original.name.replace(/\.[^.]+$/, "") || "picture";
  const suffix = `-marked${attachmentExtensionForMimeType(marked.mimeType)}`;
  return storeOwnedArtifact(deps, actor, {
    botId: input.botId,
    groupId: input.groupId,
    name: `${stem.slice(0, ARTIFACT_NAME_MAX_LENGTH - suffix.length)}${suffix}`,
    mimeType: marked.mimeType,
    bytes: marked.bytes,
    clientNonce: input.clientNonce,
    expectedThreadId: input.expectedThreadId,
    expectedMemberUserId,
    standalone: true,
  });
}
