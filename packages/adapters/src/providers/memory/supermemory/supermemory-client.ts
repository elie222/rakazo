import { ResponseTooLargeError, sliceWellFormed } from "@autobots/core";
import type { MemoryHttpResult } from "../../../memory/memory-http.js";
import { memoryHttpRequest } from "../../../memory/memory-http.js";
import type { LocalServiceConnection } from "../../../network/local-service-endpoint.js";
import { fetchLocalService, parseServiceBaseUrl } from "../../../network/local-service-endpoint.js";

const SUPERMEMORY_TIMEOUT_MS = 15_000;
export const SUPERMEMORY_CLOUD_BASE_URL = "https://api.supermemory.ai";

/** How many recalled memories a search asks for, and the most that are ever injected into a run. */
export const MAX_RECALLED_MEMORIES = 5;

const MIN_RECALL_SIMILARITY = 0.6;

/** Supermemory rejects memory content longer than this. */
export const MAX_MEMORY_CONTENT_CHARS = 10_000;

export interface SupermemoryResult {
  memory: string;
  similarity: number;
  updatedAt?: string;
  id?: string;
  /** The namespace the memory was found in. */
  containerTag: string;
}

/** Memory ids are short opaque tokens such as `mem_abc123`. */
export const SUPERMEMORY_MEMORY_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type SupermemorySearchResponse =
  | { ok: true; results: SupermemoryResult[] }
  | { ok: false; error: string };

export type SupermemorySaveResponse = { ok: true } | { ok: false; error: string };
export type SupermemoryProbeResponse = { ok: true } | { ok: false; error: string };

export interface SupermemoryConnectionConfig extends LocalServiceConnection {
  apiKey: string;
}

function namespacePath(containerTag: string, suffix = ""): string {
  return `/ns/${encodeURIComponent(containerTag)}${suffix}`;
}

/** `path` may end in a query string. */
function requestUrl(baseUrl: string, path: string): string {
  const url = parseServiceBaseUrl(baseUrl);
  const [pathname = "", search = ""] = path.split("?");
  let base = url.pathname;
  while (base.endsWith("/")) base = base.slice(0, -1);
  url.pathname = `${base}${pathname}`;
  url.search = search;
  return url.href;
}

function isSupermemoryCloud(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).origin === new URL(SUPERMEMORY_CLOUD_BASE_URL).origin;
  } catch {
    return false;
  }
}

async function supermemoryRequest(
  config: SupermemoryConnectionConfig,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { body?: unknown; signal?: AbortSignal; readJson?: boolean } = {},
): Promise<MemoryHttpResult> {
  let url: string;
  try {
    url = requestUrl(config.baseUrl, path);
  } catch (error) {
    return { ok: false, read: false, error };
  }
  return memoryHttpRequest({
    url,
    method,
    apiKey: config.apiKey,
    timeoutMs: SUPERMEMORY_TIMEOUT_MS,
    service: "Supermemory",
    ...options,
    fetch: (target, init) =>
      isSupermemoryCloud(config.baseUrl)
        ? (config.fetch ?? fetch)(target, init)
        : fetchLocalService(config, target, init),
  });
}

function boundedRecallLimit(limit: number): number {
  return Math.min(Math.max(1, Math.floor(limit)), MAX_RECALLED_MEMORIES);
}

function unreachableError(error: unknown): string {
  return `Supermemory is unreachable: ${error instanceof Error ? error.message : String(error)}`;
}

/** A refused request or a reply that never arrived; a reply too large to read says so. */
function requestError(result: Extract<MemoryHttpResult, { ok: false }>, action: string): string {
  if (result.status !== undefined) return `Supermemory ${action} failed: ${result.status}`;
  return result.error instanceof ResponseTooLargeError
    ? result.error.message
    : unreachableError(result.error);
}

function parseSearchResults(data: unknown, containerTag: string): SupermemoryResult[] {
  if (!data || typeof data !== "object") return [];
  const results = (data as { results?: unknown }).results;
  if (!Array.isArray(results)) return [];
  const parsed: SupermemoryResult[] = [];
  for (const item of results) {
    if (!item || typeof item !== "object") continue;
    const row = item as {
      id?: unknown;
      memory?: unknown;
      chunk?: unknown;
      similarity?: unknown;
      system?: { updatedAt?: unknown } | null;
    };
    const text =
      typeof row.memory === "string" ? row.memory : typeof row.chunk === "string" ? row.chunk : "";
    const memory = sliceWellFormed(text.trim(), MAX_MEMORY_CONTENT_CHARS);
    if (!memory) continue;
    parsed.push({
      memory,
      similarity: typeof row.similarity === "number" ? row.similarity : 0,
      ...(typeof row.system?.updatedAt === "string" ? { updatedAt: row.system.updatedAt } : {}),
      ...(typeof row.id === "string" && SUPERMEMORY_MEMORY_ID.test(row.id) ? { id: row.id } : {}),
      containerTag,
    });
  }
  return parsed;
}

export async function searchSupermemory(
  query: string,
  containerTag: string,
  config: SupermemoryConnectionConfig,
  limit = MAX_RECALLED_MEMORIES,
  signal?: AbortSignal,
): Promise<SupermemorySearchResponse> {
  const result = await supermemoryRequest(config, "POST", namespacePath(containerTag, "/search"), {
    body: {
      query,
      searchMode: "memories",
      threshold: MIN_RECALL_SIMILARITY,
      limit: boundedRecallLimit(limit),
    },
    signal,
    readJson: true,
  });
  return result.ok
    ? { ok: true, results: parseSearchResults(result.data, containerTag) }
    : { ok: false, error: requestError(result, "search") };
}

export async function searchSupermemoryContainers(
  query: string,
  containerTags: string[],
  config: SupermemoryConnectionConfig,
  limit = MAX_RECALLED_MEMORIES,
  signal?: AbortSignal,
): Promise<SupermemorySearchResponse> {
  const boundedLimit = boundedRecallLimit(limit);
  const responses = await Promise.all(
    containerTags.map((containerTag) =>
      searchSupermemory(query, containerTag, config, boundedLimit, signal),
    ),
  );
  const successful = responses.filter(
    (response): response is Extract<SupermemorySearchResponse, { ok: true }> => response.ok,
  );
  if (successful.length === 0) {
    return {
      ok: false,
      error: responses
        .filter(
          (response): response is Extract<SupermemorySearchResponse, { ok: false }> => !response.ok,
        )
        .map((response) => response.error)
        .join("; "),
    };
  }
  const byMemory = new Map<string, SupermemoryResult>();
  for (const result of successful.flatMap((response) => response.results)) {
    const existing = byMemory.get(result.memory);
    if (!existing) {
      byMemory.set(result.memory, result);
      continue;
    }
    // Rank by the best copy, but keep a copy with an id so the fact can still be forgotten.
    const cited = existing.id || !result.id ? existing : result;
    byMemory.set(result.memory, {
      ...cited,
      similarity: Math.max(existing.similarity, result.similarity),
    });
  }
  return {
    ok: true,
    results: [...byMemory.values()]
      .sort((left, right) => right.similarity - left.similarity)
      .slice(0, boundedLimit),
  };
}

export const SUPERMEMORY_DELETE_FORBIDDEN_ERROR =
  "Supermemory needs an owner or admin API key to delete memory from cleared conversations.";

/**
 * Deletes every memory in a container, e.g. after the conversation they summarize is cleared.
 * A missing container has nothing to delete.
 */
export async function deleteSupermemoryContainer(
  containerTag: string,
  config: SupermemoryConnectionConfig,
  signal?: AbortSignal,
): Promise<SupermemorySaveResponse> {
  const result = await supermemoryRequest(config, "DELETE", namespacePath(containerTag), {
    signal,
  });
  if (result.ok || result.status === 404) return { ok: true };
  if (result.status === 403) return { ok: false, error: SUPERMEMORY_DELETE_FORBIDDEN_ERROR };
  return { ok: false, error: requestError(result, "container delete") };
}

/** A memory in one namespace; `null` when that namespace has no memory with this id. */
export async function getSupermemoryMemory(
  id: string,
  containerTag: string,
  config: SupermemoryConnectionConfig,
  signal?: AbortSignal,
): Promise<
  { ok: true; value: { memory: string; forgotten: boolean } | null } | { ok: false; error: string }
> {
  const result = await supermemoryRequest(
    config,
    "GET",
    namespacePath(containerTag, `/memories/${encodeURIComponent(id)}`),
    { signal, readJson: true },
  );
  if (!result.ok) {
    return result.status === 404
      ? { ok: true, value: null }
      : { ok: false, error: requestError(result, "memory lookup") };
  }
  const row = result.data as { memory?: unknown; isForgotten?: unknown } | null;
  if (typeof row?.memory !== "string") {
    return { ok: false, error: "Supermemory returned an invalid memory." };
  }
  return { ok: true, value: { memory: row.memory, forgotten: row.isForgotten === true } };
}

/** Forgets memories by id. Supermemory only forgets ids inside the namespace in the path. */
export async function forgetSupermemoryMemories(
  ids: string[],
  containerTag: string,
  config: SupermemoryConnectionConfig,
  signal?: AbortSignal,
): Promise<SupermemorySaveResponse> {
  const result = await supermemoryRequest(
    config,
    "DELETE",
    namespacePath(containerTag, "/memories"),
    { body: { ids }, signal, readJson: true },
  );
  if (!result.ok) {
    if (result.status === 403) {
      return { ok: false, error: "Supermemory refused to forget: the API key cannot write here." };
    }
    if (result.status === undefined && result.read) {
      return { ok: false, error: "Supermemory returned an unreadable forget response." };
    }
    return { ok: false, error: requestError(result, "forget") };
  }
  const body = result.data as { errors?: unknown } | null;
  const failed = Array.isArray(body?.errors) ? body.errors.length : 0;
  return failed === 0
    ? { ok: true }
    : { ok: false, error: `Supermemory could not forget ${failed} of ${ids.length} memories.` };
}

export async function saveSupermemoryMemory(
  content: string,
  containerTag: string,
  config: SupermemoryConnectionConfig,
  signal?: AbortSignal,
): Promise<SupermemorySaveResponse> {
  const memory = sliceWellFormed(content.trim(), MAX_MEMORY_CONTENT_CHARS);
  if (!memory) {
    return { ok: false, error: "Supermemory save skipped: memory content is empty." };
  }
  const result = await supermemoryRequest(
    config,
    "POST",
    namespacePath(containerTag, "/document"),
    { body: { content: memory, dreaming: "instant" }, signal },
  );
  return result.ok ? { ok: true } : { ok: false, error: requestError(result, "save") };
}

export async function saveSupermemoryMemoryToContainers(
  content: string,
  containerTags: string[],
  config: SupermemoryConnectionConfig,
  signal?: AbortSignal,
): Promise<SupermemorySaveResponse> {
  const results = await Promise.all(
    containerTags.map(async (containerTag) => ({
      containerTag,
      result: await saveSupermemoryMemory(content, containerTag, config, signal),
    })),
  );
  const failures = results.filter(
    (entry): entry is { containerTag: string; result: { ok: false; error: string } } =>
      !entry.result.ok,
  );
  return failures.length === 0
    ? { ok: true }
    : {
        ok: false,
        error: failures
          .map(({ containerTag, result }) => `${containerTag}: ${result.error}`)
          .join("; "),
      };
}

export async function probeSupermemory(
  config: SupermemoryConnectionConfig,
): Promise<SupermemoryProbeResponse> {
  const result = await supermemoryRequest(config, "GET", "/namespaces?limit=1");
  if (result.ok) return { ok: true };
  return {
    ok: false,
    error:
      result.status === undefined
        ? unreachableError(result.error)
        : `Supermemory rejected the connection: ${result.status}`,
  };
}
