import * as z from "zod";

/** 32 random bytes as base64url. */
const FILE_SHARE_TOKEN_LENGTH = 43;
const FILE_SHARE_NAME_MAX_LENGTH = 80;

export const FILE_SHARE_PATH_PREFIX = "/api/v1/files/shared/";

/**
 * The link a file's "Anyone with the link" switch makes. `shareUrl` is null while it is off.
 * `unreadable` is a link that is still on but whose token could not be loaded.
 */
export const FileShareSchema = z.strictObject({
  shareUrl: z.string().nullable(),
  unreadable: z.boolean(),
});

function trimEdgeSeparators(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === "-" || value[start] === ".")) start++;
  while (end > start && (value[end - 1] === "-" || value[end - 1] === ".")) end--;
  return value.slice(start, end);
}

/**
 * A file name as it can sit in a URL path: lower-case letters, digits, dots, dashes and
 * underscores, with the extension kept so a chat app can tell what the link is. The name only
 * labels the link; the token before it opens the file.
 */
function fileShareNameSegment(name: string): string {
  const cleaned = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, "-")
    .replace(/\.{2,}/g, ".");
  return trimEdgeSeparators(trimEdgeSeparators(cleaned).slice(0, FILE_SHARE_NAME_MAX_LENGTH));
}

/** `<web origin>/api/v1/files/shared/<token>/<file name>`; the download is served by the API. */
export function fileShareUrl(webOrigin: string, name: string, token: string): string {
  const segment = fileShareNameSegment(name);
  return new URL(`${FILE_SHARE_PATH_PREFIX}${token}${segment ? `/${segment}` : ""}`, webOrigin)
    .href;
}

/** The token in a share path, or null when the segment cannot be one. */
export function fileShareToken(segment: string): string | null {
  return segment.length === FILE_SHARE_TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(segment)
    ? segment
    : null;
}

/** Shared toggle state for web and mobile file-link controls. */
export function fileShareSelection(
  shareUrl: string | null | undefined,
  save: { pending: boolean; input?: boolean },
  unreadable = false,
): { shared: boolean; canChoose: (next: boolean) => boolean } {
  const shared = save.pending ? save.input === true : Boolean(shareUrl) || unreadable;
  return {
    shared,
    canChoose: (next: boolean) => !save.pending && next !== shared,
  };
}
