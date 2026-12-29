import { createHash } from "node:crypto";
import type { LiveMemoryNote, LiveMemoryUpdate } from "@rakazo/adapter-kit";
import { memoryHttpRequest } from "../../../memory/memory-http.js";
import type { LocalServiceConnection } from "../../../network/local-service-endpoint.js";
import { fetchLocalService } from "../../../network/local-service-endpoint.js";

export const HINDSIGHT_CLOUD_BASE_URL = "https://api.hindsight.vectorize.io";

/** Default request timeout; reflect runs an LLM and can take that long. */
const HINDSIGHT_TIMEOUT_MS = 120_000;
/** Credential and bank checks are interactive setup, not LLM-backed work. */
export const HINDSIGHT_CONNECTION_TIMEOUT_MS = 10_000;
/** Recall runs synchronously before every reply, so a slow server must not stall runs for long. */
export const HINDSIGHT_RECALL_TIMEOUT_MS = 15_000;
/** Clear awaits cleanup; its entire purge must not inherit reflection's LLM-sized timeout. */
export const HINDSIGHT_PURGE_TIMEOUT_MS = 10_000;
/** Polling operation metadata does not run the provider's LLM. */
export const HINDSIGHT_STATUS_TIMEOUT_MS = 10_000;
/** Fact extraction writes have a bounded budget separate from long-form reflection. */
export const HINDSIGHT_WRITE_TIMEOUT_MS = 30_000;

export interface HindsightConnectionConfig extends LocalServiceConnection {
  /** Empty for a self-hosted server without authentication. */
  apiKey: string;
}

type HindsightFailure = { ok: false; error: string; accountRefused?: true };
export type HindsightResponse<T> = { ok: true; value: T } | HindsightFailure;
/** `status` is the HTTP status of a write the server refused. */
export type HindsightWriteResponse =
  | { ok: true; value: undefined }
  | (HindsightFailure & { status?: number });

/** A rejected key, an unpaid plan or a used-up quota: every request fails until the operator acts. */
const ACCOUNT_REFUSED_STATUSES = new Set([401, 402, 403]);

export interface HindsightRecallResult {
  text: string;
  updatedAt?: string;
  score: number;
}

const INVALID = "Hindsight returned an invalid response.";

async function hindsightRequest(
  config: HindsightConnectionConfig,
  path: string,
  body: unknown,
  options: {
    method?: "GET" | "POST" | "DELETE";
    timeoutMs?: number;
    signal?: AbortSignal;
    readJson?: boolean;
    /** Answer 404 with `null` instead of an error. */
    allowNotFound?: boolean;
    /** Add the HTTP status to a refused request's error. */
    reportStatus?: boolean;
  } = {},
): Promise<{ ok: true; value: unknown } | Extract<HindsightWriteResponse, { ok: false }>> {
  const method = options.method ?? "POST";
  const result = await memoryHttpRequest({
    url: `${config.baseUrl.replace(/\/+$/, "")}${path}`,
    method,
    apiKey: config.apiKey,
    body: method === "POST" ? (body ?? {}) : undefined,
    timeoutMs: options.timeoutMs ?? HINDSIGHT_TIMEOUT_MS,
    signal: options.signal,
    readJson: options.readJson,
    service: "Hindsight",
    fetch: (url, init) =>
      config.baseUrl === HINDSIGHT_CLOUD_BASE_URL
        ? (config.fetch ?? fetch)(url, init)
        : fetchLocalService(config, url, init),
  });
  if (result.ok) return { ok: true, value: result.data };
  if (result.status === undefined) {
    return {
      ok: false,
      error: result.read
        ? "Hindsight returned an unreadable response."
        : "Hindsight is unreachable or the request timed out.",
    };
  }
  if (result.status === 404 && options.allowNotFound) return { ok: true, value: null };
  return {
    ok: false,
    error: `Hindsight request failed: ${result.status}`,
    ...(ACCOUNT_REFUSED_STATUSES.has(result.status) ? { accountRefused: true as const } : {}),
    ...(options.reportStatus ? { status: result.status } : {}),
  };
}

function bankPath(bank: string): string {
  return `/v1/default/banks/${encodeURIComponent(bank)}`;
}

function operationPath(bank: string, operationId: string): string {
  return `${bankPath(bank)}/operations/${encodeURIComponent(operationId)}`;
}

function sessionPath(bank: string, session: string): string {
  // Session ids have a 256-character ceiling, shorter than legacy document ids.
  const id = session.length <= 256 ? session : createHash("sha256").update(session).digest("hex");
  return `${bankPath(bank)}/sessions/${encodeURIComponent(id)}`;
}

/** The session cursor is per conversation. The bank-wide thought number is only a citation. */
export async function liveHindsightSession(
  config: HindsightConnectionConfig,
  bank: string,
  session: string,
  request: { id: string; count: number } | undefined,
  body: object,
  signal: AbortSignal,
): Promise<HindsightResponse<LiveMemoryUpdate>> {
  const result = await hindsightRequest(config, sessionPath(bank, session), body, {
    signal,
    readJson: true,
    timeoutMs: HINDSIGHT_WRITE_TIMEOUT_MS,
  });
  if (!result.ok) return result;
  const data = result.value as { thoughts?: unknown } | null;
  if (!Array.isArray(data?.thoughts)) return { ok: false, error: INVALID };
  // The opening append returns outstanding thoughts from earlier requests. A check
  // started then can also finish after this request started. Verify its source turns.
  if (!data.thoughts.length) return { ok: true, value: { notes: [] } };
  const discardedThrough = data.thoughts.at(-1)?.seq;
  if (!Number.isSafeInteger(discardedThrough) || discardedThrough <= 0)
    return { ok: false, error: INVALID };
  const expired = { ok: true as const, value: { notes: [], discardedThrough } };
  if (!request) return expired;
  const path = sessionPath(bank, session);
  const read = { method: "GET", signal, readJson: true } as const;
  const detail = await hindsightRequest(config, path, undefined, read);
  if (!detail.ok) return detail;
  const sessionData = detail.value as {
    turn_count?: number;
    recent_moments?: { thought_number: number; from_seq: number; turn_seq: number }[];
  } | null;
  const last = sessionData?.turn_count;
  const moments = sessionData?.recent_moments;
  if (!last || !Number.isSafeInteger(last) || !Array.isArray(moments))
    return { ok: false, error: INVALID };
  // Each submitted tool adds a call and a result. Verify the exact user message
  // before trusting this offset, including on retries or concurrent writes.
  const first = last - 2 * request.count;
  if (first < 1) return { ok: true, value: { notes: [] } };
  const notes: LiveMemoryNote[] = [];
  for (const note of data.thoughts) {
    if (
      !Number.isSafeInteger(note?.seq) ||
      note.seq <= 0 ||
      !Number.isSafeInteger(note.number) ||
      typeof note.text !== "string" ||
      !note.text.trim()
    )
      return { ok: false, error: INVALID };
    const moment = moments.find((m) => m.thought_number === note.number);
    if (
      !moment ||
      !Number.isSafeInteger(moment.from_seq) ||
      moment.from_seq < first ||
      !Number.isSafeInteger(moment.turn_seq) ||
      moment.turn_seq < moment.from_seq ||
      moment.turn_seq > last
    )
      continue;
    const source = note.source;
    notes.push({
      sequence: note.seq,
      memory: note.text,
      provenance: [
        `#${note.number}`,
        typeof source?.document_id === "string" && source.document_id,
        typeof source?.quote === "string" && source.quote,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  if (!notes.length) return expired;
  const turns = await hindsightRequest(
    config,
    `${path}/turns?from_seq=${first}&to_seq=${first}`,
    undefined,
    read,
  );
  if (!turns.ok) return turns;
  const item = (turns.value as { items?: { role: string; id: string; seq: number }[] } | null)
    ?.items?.[0];
  if (item?.role !== "user" || item.id !== request.id || item.seq !== first)
    return { ok: false, error: INVALID };
  return { ok: true, value: { notes } };
}

/** Only a missing Sessions route permits a second write through the older retain API. */
export async function appendHindsightSession(
  config: HindsightConnectionConfig,
  bank: string,
  session: string,
  body: object,
  signal: AbortSignal,
): Promise<HindsightResponse<boolean>> {
  const result = await hindsightRequest(config, sessionPath(bank, session), body, {
    signal,
    timeoutMs: HINDSIGHT_WRITE_TIMEOUT_MS,
    reportStatus: true,
  });
  if (!result.ok)
    return result.status === 404 || result.status === 405 ? { ok: true, value: false } : result;
  return { ok: true, value: true };
}

/** Deleting a session stops future saves but leaves its document in the bank. */
export async function deleteHindsightSession(
  config: HindsightConnectionConfig,
  bank: string,
  session: string,
  signal: AbortSignal,
): Promise<HindsightResponse<boolean>> {
  const result = await hindsightRequest(config, sessionPath(bank, session), undefined, {
    method: "DELETE",
    signal,
    timeoutMs: HINDSIGHT_PURGE_TIMEOUT_MS,
    allowNotFound: true,
    reportStatus: true,
  });
  if (!result.ok && result.status === 405) return { ok: true, value: false };
  return result.ok ? { ok: true, value: result.value !== null } : result;
}

/** Deletes the bank and everything in it, or answers false when there is none. */
export async function deleteHindsightBank(
  config: HindsightConnectionConfig,
  bank: string,
  signal: AbortSignal,
): Promise<HindsightResponse<boolean>> {
  const result = await hindsightRequest(config, bankPath(bank), undefined, {
    method: "DELETE",
    signal,
    timeoutMs: HINDSIGHT_PURGE_TIMEOUT_MS,
    allowNotFound: true,
  });
  return result.ok ? { ok: true, value: result.value !== null } : result;
}

function done(
  result: { ok: true; value: unknown } | Extract<HindsightWriteResponse, { ok: false }>,
): HindsightWriteResponse {
  return result.ok ? { ok: true, value: undefined } : result;
}

/** Listing banks proves the key works and writes nothing. */
export async function probeHindsightKey(
  config: HindsightConnectionConfig,
  signal?: AbortSignal,
): Promise<HindsightResponse<void>> {
  return done(
    await hindsightRequest(config, "/v1/default/banks?limit=1", undefined, {
      method: "GET",
      signal,
      timeoutMs: HINDSIGHT_CONNECTION_TIMEOUT_MS,
    }),
  );
}

export async function hindsightBankExists(
  config: HindsightConnectionConfig,
  bank: string,
  signal?: AbortSignal,
): Promise<HindsightResponse<boolean>> {
  const result = await hindsightRequest(config, `${bankPath(bank)}/config`, undefined, {
    method: "GET",
    signal,
    timeoutMs: HINDSIGHT_CONNECTION_TIMEOUT_MS,
    allowNotFound: true,
  });
  return result.ok ? { ok: true, value: result.value !== null } : result;
}

/** Creates the bank on its first write. */
export async function retainHindsight(
  config: HindsightConnectionConfig,
  bank: string,
  body: object,
  signal?: AbortSignal,
): Promise<HindsightWriteResponse> {
  return done(
    await hindsightRequest(config, `${bankPath(bank)}/memories`, body, {
      signal,
      reportStatus: true,
      timeoutMs: HINDSIGHT_WRITE_TIMEOUT_MS,
    }),
  );
}

/** An async operation's status: pending, processing, completed, failed, cancelled or not_found. */
export async function hindsightOperationStatus(
  config: HindsightConnectionConfig,
  bank: string,
  operationId: string,
  signal?: AbortSignal,
): Promise<HindsightResponse<string>> {
  const result = await hindsightRequest(config, operationPath(bank, operationId), undefined, {
    method: "GET",
    signal,
    readJson: true,
    allowNotFound: true,
    timeoutMs: HINDSIGHT_STATUS_TIMEOUT_MS,
  });
  if (!result.ok) return result;
  if (result.value === null) return { ok: true, value: "not_found" };
  const status =
    result.value && typeof result.value === "object" && "status" in result.value
      ? result.value.status
      : undefined;
  return typeof status === "string" ? { ok: true, value: status } : { ok: false, error: INVALID };
}

function parseRecallResult(value: unknown): HindsightRecallResult | undefined {
  if (!value || typeof value !== "object") return undefined;
  const result = value as Record<string, unknown>;
  if (typeof result.text !== "string") return undefined;
  const updatedAt = [result.mentioned_at, result.occurred_start].find(
    (date): date is string => typeof date === "string",
  );
  const final = (result.scores as { final?: unknown } | null | undefined)?.final;
  return {
    text: result.text,
    ...(updatedAt ? { updatedAt } : {}),
    score: typeof final === "number" && Number.isFinite(final) ? final : 0,
  };
}

/** A bank nothing was retained to answers 404; it has nothing to find. */
export async function recallHindsight(
  config: HindsightConnectionConfig,
  bank: string,
  body: object,
  signal?: AbortSignal,
  /** Shorter for a bank that must not hold up the bot's own results. */
  timeoutMs = HINDSIGHT_RECALL_TIMEOUT_MS,
): Promise<HindsightResponse<HindsightRecallResult[]>> {
  const result = await hindsightRequest(config, `${bankPath(bank)}/memories/recall`, body, {
    timeoutMs,
    signal,
    readJson: true,
    allowNotFound: true,
  });
  if (!result.ok) return result;
  if (result.value === null) return { ok: true, value: [] };
  const items = (result.value as { results?: unknown } | null)?.results;
  if (!Array.isArray(items)) return { ok: false, error: INVALID };
  const parsed: HindsightRecallResult[] = [];
  for (const item of items) {
    const memory = parseRecallResult(item);
    if (!memory) return { ok: false, error: INVALID };
    parsed.push(memory);
  }
  return { ok: true, value: parsed };
}

/** The synthesized answer; a bank nothing was retained to answers with an empty one. */
export async function reflectHindsight(
  config: HindsightConnectionConfig,
  bank: string,
  body: object,
  signal?: AbortSignal,
): Promise<HindsightResponse<string>> {
  const result = await hindsightRequest(config, `${bankPath(bank)}/reflect`, body, {
    signal,
    readJson: true,
    allowNotFound: true,
  });
  if (!result.ok) return result;
  if (result.value === null) return { ok: true, value: "" };
  const text = (result.value as { text?: unknown } | null)?.text;
  return typeof text === "string" ? { ok: true, value: text } : { ok: false, error: INVALID };
}

/** Deletes the document with its memories; a missing document or bank succeeds. */
export async function deleteHindsightDocument(
  config: HindsightConnectionConfig,
  bank: string,
  documentId: string,
  signal?: AbortSignal,
): Promise<HindsightResponse<void>> {
  return done(
    await hindsightRequest(
      config,
      `${bankPath(bank)}/documents/${encodeURIComponent(documentId)}`,
      undefined,
      { method: "DELETE", signal, timeoutMs: HINDSIGHT_PURGE_TIMEOUT_MS, allowNotFound: true },
    ),
  );
}

/** One page of the ids of documents carrying `tag`; a missing bank has none. */
export async function listHindsightDocumentIdsByTag(
  config: HindsightConnectionConfig,
  bank: string,
  tag: string,
  signal?: AbortSignal,
): Promise<HindsightResponse<string[]>> {
  const query = new URLSearchParams({ tags: tag, tags_match: "all_strict", limit: "100" });
  const result = await hindsightRequest(config, `${bankPath(bank)}/documents?${query}`, undefined, {
    method: "GET",
    signal,
    timeoutMs: HINDSIGHT_PURGE_TIMEOUT_MS,
    readJson: true,
    allowNotFound: true,
  });
  if (!result.ok) return result;
  if (result.value === null) return { ok: true, value: [] };
  const items = (result.value as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return { ok: false, error: INVALID };
  const ids: string[] = [];
  for (const item of items) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id !== "string") return { ok: false, error: INVALID };
    ids.push(id);
  }
  return { ok: true, value: ids };
}
