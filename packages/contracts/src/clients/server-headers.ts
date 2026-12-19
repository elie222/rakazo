import type { ModelHeaderRow } from "../models/model-headers.js";
import {
  allowedModelHeaderName,
  ModelHeaderRowsSchema,
  ModelHeadersSchema,
} from "../models/model-headers.js";

/** Rakazo names its own request headers; a configured header must not replace them. */
function allowedServerHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    ![
      "origin",
      "referer",
      "cookie2",
      "set-cookie",
      "via",
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
    ].includes(lower) && !lower.startsWith("x-rakazo-")
  );
}

/**
 * Headers a client sends with every request to one server, such as an access proxy's
 * service credentials. Validated before storage and again when read back.
 */
export const ServerHeadersSchema = ModelHeadersSchema.refine(
  (headers) => Object.keys(headers).every(allowedServerHeaderName),
  "Invalid custom headers",
);

/** Null for anything unusable, so a damaged saved value never reaches a request. */
export function parseServerHeaders(input: unknown): Record<string, string> | null {
  const parsed = ServerHeadersSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

export function serverHeadersFromRows(rows: ModelHeaderRow[]): Record<string, string> {
  const filled = rows.filter((row) => row.name.trim() !== "" || row.value !== "");
  const parsed = ModelHeaderRowsSchema.safeParse(filled);
  const headers = parsed.success
    ? parseServerHeaders(Object.fromEntries(parsed.data.map((row) => [row.name, row.value])))
    : null;
  if (headers === null) throw new Error("Invalid custom headers");
  return headers;
}

/** Where the first row a request cannot send is, so a form can point at it. */
export function serverHeaderRowsProblem(rows: ModelHeaderRow[]): {
  row: number;
  field: "name" | "syntax" | "value" | "duplicate" | "rows";
} | null {
  if (rows.length > 8) return { row: -1, field: "rows" };
  const seen = new Set<string>();
  for (const [row, { name }] of rows.entries()) {
    const lower = name.trim().toLowerCase();
    if (lower === "") continue;
    if (seen.has(lower)) return { row, field: "duplicate" };
    seen.add(lower);
  }
  const parsed = ModelHeaderRowsSchema.safeParse(rows);
  if (!parsed.success) {
    const [row, field] = parsed.error.issues[0]?.path ?? [];
    if (typeof row !== "number") return { row: -1, field: "rows" };
    if (field !== "name") return { row, field: "value" };
    // The schema refuses a reserved name and a name that is not an HTTP token at the same
    // place; which one it is decides the sentence the form shows.
    return { row, field: allowedModelHeaderName(rows[row]?.name ?? "") ? "syntax" : "name" };
  }
  const reserved = rows.findIndex(({ name }) => !allowedServerHeaderName(name));
  return reserved < 0 ? null : { row: reserved, field: "name" };
}

/** The headers one server was given, kept for the origin they were entered for. */
export type SavedServerHeaders = {
  origin: string;
  headers: Record<string, string>;
};

/** Null for anything unusable, so a damaged saved value never reaches a request. */
export function parseSavedServerHeaders(input: unknown): SavedServerHeaders | null {
  if (typeof input !== "object" || input === null) return null;
  const saved = input as { origin?: unknown; headers?: unknown };
  if (typeof saved.origin !== "string" || !isOrigin(saved.origin)) return null;
  const headers = parseServerHeaders(saved.headers);
  // No header left is the same as none saved: the next request behaves as it did before.
  if (headers === null || Object.keys(headers).length === 0) return null;
  return { origin: saved.origin, headers };
}

/**
 * What a request to `url` sends of its server's headers, and the redirect rule that keeps them
 * there. A request carrying one must not follow a redirect, which may point at another origin;
 * with none saved, the request is exactly as it was.
 */
export function serverRequestWithHeaders(
  saved: SavedServerHeaders | null,
  url: string,
): { headers: Record<string, string>; redirect: "error" | null } {
  if (saved === null || !onOrigin(url, saved.origin)) return { headers: {}, redirect: null };
  const headers = { ...saved.headers };
  return { headers, redirect: Object.keys(headers).length > 0 ? "error" : null };
}

/** A bare `http(s)://host[:port]`, as `normalizeServerUrl` writes it; anything else is no origin. */
function isOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

function onOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}
