export const MAX_REPLY_SOURCES = 12;
const MAX_SNIPPET_CHARS = 180;
const SENSITIVE_QUERY_PARAM = /(auth|credential|key|password|secret|token)/i;

export interface RawFetchedSource {
  url: string;
  title?: string;
  snippet?: string;
}

export interface ReplySourceEntry {
  url: string;
  host: string;
  title?: string;
  snippet?: string;
  cited: boolean;
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local")) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Sanitize a fetched URL for safe display in a per-reply Sources row (#7029).
 * Drops non-http(s) URLs, embedded credentials, private/loopback hosts, fragments,
 * and sensitive query parameters.
 */
export function sanitizeSourceUrl(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if (isPrivateHost(url.hostname)) return null;

  for (const key of [...url.searchParams.keys()]) {
    if (SENSITIVE_QUERY_PARAM.test(key)) {
      url.searchParams.delete(key);
    }
  }
  url.hash = "";
  return url.toString();
}

function normalizeForCitation(url: string): string {
  return url.replace(/\/$/, "").toLowerCase();
}

/**
 * Deduplicate, redact, mark citations, and cap fetched sources for a bot reply.
 * Cited sources are ordered ahead of uncited ones.
 */
export function collectReplySources(input: {
  fetched: readonly RawFetchedSource[];
  replyText?: string;
  maxSources?: number;
}): ReplySourceEntry[] {
  const cap = Math.max(1, input.maxSources ?? MAX_REPLY_SOURCES);
  const replyLower = (input.replyText ?? "").toLowerCase();
  const byUrl = new Map<string, ReplySourceEntry>();

  for (const item of input.fetched) {
    const cleanUrl = sanitizeSourceUrl(item.url);
    if (!cleanUrl) continue;
    const key = normalizeForCitation(cleanUrl);
    const existing = byUrl.get(key);
    const title = item.title?.trim() || undefined;
    const snippet = item.snippet?.trim()
      ? item.snippet.trim().slice(0, MAX_SNIPPET_CHARS)
      : undefined;

    if (existing) {
      if (!existing.title && title) existing.title = title;
      if (!existing.snippet && snippet) existing.snippet = snippet;
      continue;
    }

    const host = new URL(cleanUrl).hostname;
    const cited = replyLower.includes(key) || replyLower.includes(cleanUrl.toLowerCase());
    byUrl.set(key, {
      url: cleanUrl,
      host,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
      cited,
    });
  }

  return [...byUrl.values()].sort((a, b) => Number(b.cited) - Number(a.cited)).slice(0, cap);
}
