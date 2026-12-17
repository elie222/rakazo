import type { MessagingInboundAttachment } from "@rakazo/adapter-kit";
import { storageFullFileLine, unavailableFileLine } from "@rakazo/adapters";
import { isAttachmentAudioMimeType } from "@rakazo/contracts";
import {
  AttachmentValidationError,
  normalizeVoiceTranscript,
  StorageFullError,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";

type InboundArtifact = { id: string; name: string; mimeType: string; size: number };

/** A stored inbound attachment, with spoken words when audio was transcribed. */
export type StoredInboundAttachment = InboundArtifact & { transcript?: string };

/**
 * Transcribes inbound audio with the bot owner's voice provider. On null or a throw only the file
 * reference is delivered. `signal` aborts when the budget runs out.
 */
export type InboundVoiceTranscriber = (input: {
  spaceId: string;
  userId: string;
  audio: Uint8Array;
  mimeType: string;
  signal: AbortSignal;
}) => Promise<string | null>;

/** Time for all voice note transcripts of one inbound message; files are delivered without them after it. */
export const VOICE_TRANSCRIBE_BUDGET_MS = 20_000;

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
          ? storageFullFileLine(attachment.name)
          : label(
              error instanceof InboundAttachmentUnavailableError ? error.reason : "download failed",
            ),
      );
    }
  }
  return { stored, unavailable };
}

/**
 * Transcribes the audio among stored attachments, in order, under one budget for them all. Run it
 * after every download, so a slow transcription cannot use up the download deadline of the files
 * that follow. Each file keeps its place whether or not it was transcribed. Once `signal` aborts,
 * the call in flight is cancelled and the rest are left untranscribed.
 */
export async function transcribeStoredAttachments(
  transcribe: InboundVoiceTranscriber | undefined,
  ids: { spaceId: string; userId: string },
  stored: ReadonlyArray<{ artifact: InboundArtifact; bytes: Uint8Array | undefined }>,
  signal?: AbortSignal,
): Promise<StoredInboundAttachment[]> {
  const deadline = Date.now() + VOICE_TRANSCRIBE_BUDGET_MS;
  const artifacts: StoredInboundAttachment[] = [];
  for (const { artifact, bytes } of stored)
    artifacts.push(
      signal?.aborted
        ? artifact
        : await withVoiceTranscript(transcribe, ids, artifact, bytes, deadline, signal),
    );
  return artifacts;
}

/**
 * Best-effort transcript for a stored audio attachment. No provider, oversize
 * audio or a failed call leaves the artifact unchanged, so the message is
 * still delivered with the file reference.
 */
async function withVoiceTranscript(
  transcribe: InboundVoiceTranscriber | undefined,
  ids: { spaceId: string; userId: string },
  artifact: InboundArtifact,
  bytes: Uint8Array | undefined,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<StoredInboundAttachment> {
  if (!transcribe || !bytes || !isAttachmentAudioMimeType(artifact.mimeType)) return artifact;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return artifact;
  // The timer both stops waiting and cancels the provider call, so a stalled
  // request does not keep running after the message is delivered without it.
  const cancel = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  const timedOut = new Promise<null>((resolve) => {
    stop = () => {
      cancel.abort();
      resolve(null);
    };
    timer = setTimeout(stop, remaining);
    signal?.addEventListener("abort", stop, { once: true });
  });
  const call = transcribe({
    spaceId: ids.spaceId,
    userId: ids.userId,
    audio: bytes,
    mimeType: artifact.mimeType,
    signal: cancel.signal,
  }).catch((error) => {
    // Reason only: the audio and the transcript never reach the log.
    getLogger().warn("messaging attachment transcription failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  const transcript = await Promise.race([call, timedOut]).finally(() => {
    clearTimeout(timer);
    if (stop) signal?.removeEventListener("abort", stop);
  });
  // Normalized once here, so the direct prompt and the routine payload carry the same bounded text.
  const normalized = normalizeVoiceTranscript(transcript);
  return normalized ? { ...artifact, transcript: normalized } : artifact;
}
