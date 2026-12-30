export const BOT_EMAIL_SEND_ATTACHMENTS_MAX = 10;
export const BOT_EMAIL_SEND_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const BOT_EMAIL_SEND_ATTACHMENTS_TOTAL_MAX_BYTES = 20 * 1024 * 1024;

export interface BotEmailAttachmentCandidate {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  artifactId?: string;
}

export type ValidateBotEmailAttachmentsResult =
  | {
      ok: true;
      attachments: BotEmailAttachmentCandidate[];
      totalBytes: number;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Strip path segments, quotes, and CR/LF control characters from an outbound email filename.
 */
export function sanitizeAttachmentFilename(rawName: string): string {
  const withoutPath = rawName.split(/[\\/]/).pop() ?? "";
  let cleaned = "";
  for (const ch of withoutPath) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || ch === '"') continue;
    cleaned += ch;
  }
  const trimmed = cleaned.trim();
  return trimmed.length > 0 ? trimmed : "attachment";
}

/**
 * Validate outbound `send_email` attachment candidates against count, size,
 * and header-safety rules (#7067).
 */
export function validateBotEmailAttachments(
  attachments: readonly BotEmailAttachmentCandidate[],
  limits?: {
    maxCount?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
  },
): ValidateBotEmailAttachmentsResult {
  const maxCount = limits?.maxCount ?? BOT_EMAIL_SEND_ATTACHMENTS_MAX;
  const maxFileBytes = limits?.maxFileBytes ?? BOT_EMAIL_SEND_ATTACHMENT_MAX_BYTES;
  const maxTotalBytes = limits?.maxTotalBytes ?? BOT_EMAIL_SEND_ATTACHMENTS_TOTAL_MAX_BYTES;

  if (attachments.length > maxCount) {
    return { ok: false, error: `At most ${maxCount} attachments may be sent per email.` };
  }

  let totalBytes = 0;
  const sanitized: BotEmailAttachmentCandidate[] = [];
  for (const item of attachments) {
    const mimeType = item.mimeType.trim();
    if (!mimeType.includes("/")) {
      return { ok: false, error: "Each attachment must specify a valid MIME type." };
    }
    if (!Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0) {
      return { ok: false, error: "Attachment size must be a non-negative integer." };
    }
    if (item.sizeBytes > maxFileBytes) {
      return {
        ok: false,
        error: `Attachment exceeds the ${maxFileBytes}-byte per-file limit.`,
      };
    }
    totalBytes += item.sizeBytes;
    if (totalBytes > maxTotalBytes) {
      return {
        ok: false,
        error: `Total attachment size exceeds the ${maxTotalBytes}-byte limit.`,
      };
    }
    sanitized.push({
      ...item,
      filename: sanitizeAttachmentFilename(item.filename),
      mimeType,
    });
  }

  return { ok: true, attachments: sanitized, totalBytes };
}
