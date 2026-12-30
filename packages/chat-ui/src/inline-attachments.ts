const INLINE_ATTACHMENT_PATTERN = /!\[([^\]]*)\]\(attachment:([^)\s]+)\)/g;

export interface InlineImageAttachment {
  artifactId: string;
  name: string;
  mimeType: string;
}

export type InlineAttachmentSegment =
  | {
      kind: "text";
      text: string;
    }
  | {
      kind: "image";
      alt: string;
      artifactId: string;
      name: string;
      mimeType: string;
    };

function resolveImageAttachment(
  ref: string,
  attachments: readonly InlineImageAttachment[],
): InlineImageAttachment | undefined {
  let decoded = ref;
  try {
    decoded = decodeURIComponent(ref);
  } catch {
    decoded = ref;
  }
  const lower = decoded.trim().toLowerCase();
  return attachments.find(
    (item) =>
      item.mimeType.toLowerCase().startsWith("image/") &&
      (item.artifactId === decoded || item.name.trim().toLowerCase() === lower),
  );
}

/**
 * Split chat Markdown into plain text and resolved inline `attachment:` image segments (#7232).
 * Unmatched references, non-image attachments, and external URLs remain untouched as text.
 */
export function parseInlineAttachmentSegments(
  markdown: string,
  attachments: readonly InlineImageAttachment[],
): InlineAttachmentSegment[] {
  const segments: InlineAttachmentSegment[] = [];
  let cursor = 0;
  INLINE_ATTACHMENT_PATTERN.lastIndex = 0;

  for (let match = INLINE_ATTACHMENT_PATTERN.exec(markdown); match !== null; ) {
    const [full, alt = "", ref = ""] = match;
    const resolved = resolveImageAttachment(ref, attachments);
    if (resolved) {
      if (match.index > cursor) {
        segments.push({ kind: "text", text: markdown.slice(cursor, match.index) });
      }
      segments.push({
        kind: "image",
        alt: alt || resolved.name,
        artifactId: resolved.artifactId,
        name: resolved.name,
        mimeType: resolved.mimeType,
      });
      cursor = match.index + full.length;
    }
    match = INLINE_ATTACHMENT_PATTERN.exec(markdown);
  }

  if (cursor < markdown.length) {
    segments.push({ kind: "text", text: markdown.slice(cursor) });
  }
  return segments;
}

/**
 * Return the set of attachment IDs already rendered inline so the bottom strip can omit duplicates.
 */
export function listEmbeddedAttachmentIds(
  markdown: string,
  attachments: readonly InlineImageAttachment[],
): Set<string> {
  const ids = new Set<string>();
  for (const segment of parseInlineAttachmentSegments(markdown, attachments)) {
    if (segment.kind === "image") ids.add(segment.artifactId);
  }
  return ids;
}
