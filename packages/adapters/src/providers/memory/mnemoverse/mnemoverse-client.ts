import { sliceWellFormed } from "@rakazo/core";
import { memoryHttpRequest } from "../../../memory/memory-http.js";

export const MNEMOVERSE_BASE_URL = "https://core.mnemoverse.com/api/v1";

const MNEMOVERSE_TIMEOUT_MS = 15_000;

/** Mnemoverse rejects memory content longer than this. */
export const MAX_MEMORY_CONTENT_CHARS = 10_000;

/** Mnemoverse rejects a query longer than this. */
export const MAX_QUERY_CHARS = 5_000;

/** The most memories one recall asks for. */
export const MAX_RECALL_LIMIT = 20;

const DEFAULT_RECALL_LIMIT = 5;

export interface MnemoverseConnectionConfig {
  apiKey: string;
}

export interface MnemoverseItem {
  atomId: string;
  content: string;
  relevance: number;
  domain: string;
}

export type MnemoverseResponse<T = void> = { ok: true; value: T } | { ok: false; error: string };

type Reply = { ok: true; data: unknown } | { ok: false; status?: number; error: string };

function failure(action: string, error: unknown): string {
  return `Mnemoverse ${action} failed: ${error instanceof Error ? error.message : String(error)}`;
}

/** One request. Every failure, returned or thrown, comes back as a value. */
async function request(
  config: MnemoverseConnectionConfig,
  action: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { body?: unknown; signal?: AbortSignal } = {},
): Promise<Reply> {
  const result = await memoryHttpRequest({
    url: `${MNEMOVERSE_BASE_URL}${path}`,
    method,
    headers: { "X-Api-Key": config.apiKey },
    body: options.body,
    timeoutMs: MNEMOVERSE_TIMEOUT_MS,
    signal: options.signal,
    // A delete only needs the status.
    readJson: method !== "DELETE",
    service: "Mnemoverse",
  });
  if (result.ok) return { ok: true, data: result.data };
  if (result.status === undefined) return { ok: false, error: failure(action, result.error) };
  return {
    ok: false,
    status: result.status,
    error: `Mnemoverse ${action} failed: ${result.status}`,
  };
}

export function boundedLimit(limit: number): number {
  return Number.isFinite(limit)
    ? Math.min(Math.max(1, Math.floor(limit)), MAX_RECALL_LIMIT)
    : DEFAULT_RECALL_LIMIT;
}

/** Null when the reply has no `items` list: that is not an answer, so it must not read as no matches. */
function parseItems(data: unknown): MnemoverseItem[] | null {
  const items = (data as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  const parsed: MnemoverseItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    // A replaced revision is history. Which ones a read returns depends on an account setting.
    if (row.superseded_by) continue;
    if (typeof row.atom_id !== "string" || typeof row.domain !== "string") continue;
    const content = typeof row.content === "string" ? row.content.trim() : "";
    if (!content) continue;
    parsed.push({
      atomId: row.atom_id,
      content,
      relevance: typeof row.relevance === "number" ? row.relevance : 0,
      domain: row.domain,
    });
  }
  return parsed;
}

/** Checks the key with a read that changes nothing. */
export async function probeMnemoverse(
  config: MnemoverseConnectionConfig,
  signal?: AbortSignal,
): Promise<MnemoverseResponse> {
  const reply = await request(config, "connection check", "GET", "/memory/stats", { signal });
  if (reply.ok) return { ok: true, value: undefined };
  return {
    ok: false,
    error:
      reply.status === 401 || reply.status === 403
        ? `Mnemoverse rejected the API key: ${reply.status}`
        : reply.error,
  };
}

export async function readMnemoverse(
  config: MnemoverseConnectionConfig,
  query: string,
  domain: string,
  limit: number,
  signal?: AbortSignal,
): Promise<MnemoverseResponse<MnemoverseItem[]>> {
  const reply = await request(config, "recall", "POST", "/memory/read", {
    body: { query: sliceWellFormed(query, MAX_QUERY_CHARS), domain, top_k: boundedLimit(limit) },
    signal,
  });
  if (!reply.ok) return { ok: false, error: reply.error };
  const items = parseItems(reply.data);
  return items
    ? { ok: true, value: items }
    : { ok: false, error: "Mnemoverse recall failed: unexpected response." };
}

/**
 * A write answers 200 with `stored: false` and `reason: "exact_duplicate"` when the account admits
 * by exact content and a byte-identical memory already sits in that domain: that is saved. Any other
 * `stored: false` wrote nothing. Its other reasons are prose, so they are only quoted, never matched.
 */
export async function writeMnemoverse(
  config: MnemoverseConnectionConfig,
  content: string,
  domain: string,
  signal?: AbortSignal,
): Promise<MnemoverseResponse> {
  const memory = content.trim();
  if (!memory) return { ok: false, error: "Mnemoverse save skipped: memory content is empty." };
  if (memory.length > MAX_MEMORY_CONTENT_CHARS) {
    return {
      ok: false,
      error: `Mnemoverse save skipped: memory content is longer than ${MAX_MEMORY_CONTENT_CHARS} characters. Save a shorter fact.`,
    };
  }
  const reply = await request(config, "save", "POST", "/memory/write", {
    body: { content: memory, domain },
    signal,
  });
  if (!reply.ok) return { ok: false, error: reply.error };
  const written = reply.data as { stored?: unknown; reason?: unknown } | null;
  if (written?.stored === false) {
    if (written.reason === "exact_duplicate") return { ok: true, value: undefined };
    const reason =
      typeof written.reason === "string" && written.reason ? `: ${written.reason}` : "";
    return { ok: false, error: `Mnemoverse did not store this memory${reason}.` };
  }
  // Only an explicit confirmation counts as saved.
  if (written?.stored !== true) {
    return { ok: false, error: "Mnemoverse save failed: unexpected response." };
  }
  return { ok: true, value: undefined };
}

/** The domain an atom lives in, or null when no such atom is reachable with this key. */
export async function getMnemoverseAtomDomain(
  config: MnemoverseConnectionConfig,
  atomId: string,
  signal?: AbortSignal,
): Promise<MnemoverseResponse<string | null>> {
  const reply = await request(
    config,
    "lookup",
    "GET",
    `/memory/atoms/${encodeURIComponent(atomId)}`,
    { signal },
  );
  if (!reply.ok) {
    return reply.status === 404 ? { ok: true, value: null } : { ok: false, error: reply.error };
  }
  const domain = (reply.data as { domain?: unknown } | null)?.domain;
  // A found atom with no domain is not an answer: only a 404 says the atom is gone.
  if (typeof domain !== "string") {
    return { ok: false, error: "Mnemoverse lookup failed: unexpected response." };
  }
  return { ok: true, value: domain };
}

/** Deletes every atom in a domain. One that holds nothing answers 200 with `deleted: 0`. */
export async function deleteMnemoverseDomain(
  config: MnemoverseConnectionConfig,
  domain: string,
  signal?: AbortSignal,
): Promise<MnemoverseResponse> {
  const reply = await request(
    config,
    "domain delete",
    "DELETE",
    `/memory/domain/${encodeURIComponent(domain)}`,
    { signal },
  );
  return reply.ok ? { ok: true, value: undefined } : { ok: false, error: reply.error };
}

/** Deleting an atom that is already gone answers 200 with `deleted: 0`, so a retry or a race is safe. */
export async function deleteMnemoverseAtom(
  config: MnemoverseConnectionConfig,
  atomId: string,
  signal?: AbortSignal,
): Promise<MnemoverseResponse> {
  const reply = await request(
    config,
    "delete",
    "DELETE",
    `/memory/atoms/${encodeURIComponent(atomId)}`,
    { signal },
  );
  return reply.ok ? { ok: true, value: undefined } : { ok: false, error: reply.error };
}
