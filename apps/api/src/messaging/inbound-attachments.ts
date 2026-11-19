import type { MessagingInboundAttachment } from "@rakazo/adapter-kit";
import { unavailableFileLine } from "@rakazo/adapters";
import { isAttachmentAudioMimeType } from "@rakazo/contracts";
import { AttachmentValidationError, StorageFullError, sanitizeMessagingLabel } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";

type InboundArtifact = { id: string; name: string; mimeType: string; size: number };

/**
 * Why a file never reached the bot, in plain words: refused for its size or type, tried and
 * failed, or never tried because its time ran out first.
 */
export type UnavailableReason =
  | "too large"
  | "unsupported type"
  | "download failed"
  | "not received";

/** A file the store did not take for a reason other than a failed download. */
export class InboundAttachmentUnavailableError extends AttachmentValidationError {
  constructor(
    readonly reason: Exclude<UnavailableReason, "download failed">,
    message: string,
  ) {
    super(message);
  }
}

/** Stores a platform file (Telegram photo, Slack upload, voice note, …) as a thread artifact. */
export type InboundAttachmentStore = (input: {
  spaceId: string;
  userId: string;
  botId: string;
  attachment: MessagingInboundAttachment;
  clientNonce: string;
  downloadDeadline?: number;
  downloadTimeoutMs?: number;
  attempts?: number;
}) => Promise<
  InboundArtifact & {
    /** Downloaded content; absent when a replayed delivery returned a stored row. */
    bytes?: Uint8Array;
  }
>;

/**
 * Stores inbound files in order. Files past `limit`, or that the store rejects, become
 * `[file: name (unavailable)]` lines, which say why (`(unavailable: too large)`) with
 * `reasons`, or `(not saved: storage is full)` when the owner is at their storage limit;
 * the sender controls the name, so it is sanitized before it can reach a prompt.
 * The store enforces the download deadline itself, after looking up a file a replayed
 * delivery already saved. Only audio keeps its bytes.
 */
export async function storeInboundAttachments(
  store: InboundAttachmentStore | undefined,
  owner: { spaceId: string; userId: string; botId: string },
  attachments: MessagingInboundAttachment[],
  options: {
    clientNonce: (index: number) => string;
    limit: number;
    downloadDeadline?: number;
    downloadTimeoutMs?: number;
    attempts?: number;
    reasons?: boolean;
  },
) {
  const stored: Array<{ artifact: InboundArtifact; bytes: Uint8Array | undefined }> = [];
  const unavailable: string[] = [];
  const { downloadDeadline, downloadTimeoutMs, attempts } = options;
  for (const [index, attachment] of attachments.entries()) {
    const name = sanitizeMessagingLabel(attachment.name);
    const label = (reason: UnavailableReason) =>
      unavailableFileLine(attachment.name, options.reasons ? reason : undefined);
    // Past the cap, or with nowhere to keep it, the file is never fetched.
    if (!store || index >= options.limit) {
      unavailable.push(label("not received"));
      continue;
    }
    try {
      const { bytes, ...artifact } = await store({
        spaceId: owner.spaceId,
        userId: owner.userId,
        botId: owner.botId,
        attachment,
        clientNonce: options.clientNonce(index),
        ...(downloadDeadline !== undefined ? { downloadDeadline } : {}),
        ...(downloadTimeoutMs !== undefined ? { downloadTimeoutMs } : {}),
        ...(attempts !== undefined ? { attempts } : {}),
      });
      stored.push({
        artifact,
        bytes: isAttachmentAudioMimeType(artifact.mimeType) ? bytes : undefined,
      });
    } catch (error) {
      getLogger().warn("inbound attachment was not stored", {
        reason: error instanceof Error ? error.message : String(error),
      });
      unavailable.push(
        error instanceof StorageFullError
          ? `[file: ${name} (not saved: storage is full)]`
          : label(
              error instanceof InboundAttachmentUnavailableError ? error.reason : "download failed",
            ),
      );
    }
  }
  return { stored, unavailable };
}
