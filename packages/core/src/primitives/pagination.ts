import { ClientError } from "./client-error.js";

type CursorSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
};

type CursorCodecOptions = {
  prefix?: string;
  /** Error thrown when a cursor string cannot be decoded or fails validation. */
  invalid?: () => ClientError;
};

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function encodeBase64Url(text: string): string {
  const bytes = utf8Encoder.encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(encoded: string): string {
  if (!BASE64URL.test(encoded)) throw new Error("Invalid base64url");
  const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const pad = base64.length % 4;
  if (pad === 1) throw new Error("Invalid base64url length");
  const padded = pad === 0 ? base64 : base64 + "=".repeat(4 - pad);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return utf8Decoder.decode(bytes);
}

/**
 * Base64url-JSON cursor encoder/decoder validated by a schema. Bad input always throws a
 * `ClientError("BAD_REQUEST", ...)` (or the caller's custom `ClientError` via `options.invalid`).
 */
export function cursorCodec<T>(
  schema: CursorSchema<T>,
  prefixOrOptions?: string | CursorCodecOptions,
) {
  const options: CursorCodecOptions =
    typeof prefixOrOptions === "string" ? { prefix: prefixOrOptions } : (prefixOrOptions ?? {});
  const prefix = options.prefix ?? "";
  const invalid = options.invalid ?? (() => new ClientError("BAD_REQUEST", "Invalid cursor"));

  return {
    encode(value: T): string {
      return `${prefix}${encodeBase64Url(JSON.stringify(value))}`;
    },
    decode(value: string): T {
      if (prefix && !value.startsWith(prefix)) throw invalid();
      const body = prefix ? value.slice(prefix.length) : value;
      if (!body) throw invalid();
      let raw: unknown;
      try {
        raw = JSON.parse(decodeBase64Url(body));
      } catch {
        throw invalid();
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw invalid();
      return parsed.data;
    },
  };
}

/** Row count to fetch for a keyset page of `limit` items so `keysetPage` can detect another page. */
export function keysetTake(limit: number): number {
  return limit + 1;
}

/**
 * Slice a `keysetTake(limit)` query result to at most `limit` items and compute `hasMore`
 * (and `nextCursor` when `toCursor` is given).
 */
export function keysetPage<Row, Cursor>(
  rows: readonly Row[],
  limit: number,
  toCursor: (last: Row) => Cursor,
): { items: Row[]; nextCursor: Cursor | null; hasMore: boolean };
export function keysetPage<Row>(
  rows: readonly Row[],
  limit: number,
): { items: Row[]; hasMore: boolean };
export function keysetPage<Row, Cursor>(
  rows: readonly Row[],
  limit: number,
  toCursor?: (last: Row) => Cursor,
) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : [...rows];
  if (!toCursor) return { items, hasMore };
  const last = items.at(-1);
  return {
    items,
    hasMore,
    nextCursor: hasMore && last !== undefined ? toCursor(last) : null,
  };
}
