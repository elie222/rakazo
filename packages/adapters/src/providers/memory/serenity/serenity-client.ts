import { sanitizeConnectorError } from "../../../integrations/connector-safety.js";
import type { SerenityConnectionConfig } from "../../../memory/mcp-memory-endpoint.js";
import {
  mcpTextPayload,
  SERENITY_TIMEOUT_MS,
  toolCallIsError,
  withSerenityClient,
} from "../../../memory/mcp-memory-endpoint.js";

export type {
  SerenityConnectionConfig,
  SerenityNetworkDependencies,
} from "../../../memory/mcp-memory-endpoint.js";
export {
  classifySerenityEndpointTrust,
  createSerenityPrivateLanFetch,
  mcpTextPayload,
  normalizeSerenityEndpoint,
  parseSerenityEndpoint,
  serenityEndpointRequiresPrivateEndpoint,
  toolCallIsError,
  withSerenityClient,
} from "../../../memory/mcp-memory-endpoint.js";

import type { SerenityNetworkDependencies } from "../../../memory/mcp-memory-endpoint.js";

export const MAX_SERENITY_FACT_CHARS = 10_000;
/** Hosted Serenity rejects larger facts; self-hosted brains share the same bound. */
export const MAX_SERENITY_FACT_BYTES = 4096;
export const MAX_SERENITY_PROVENANCE_CHARS = 500;
/** The most facts one recall returns. */
const MAX_SERENITY_RECALL_LIMIT = 100;

export type SerenityResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface SerenityRecallFact {
  factId: string;
  fact: string;
  provenance: string;
  kind?: string;
  entitySlug?: string | null;
}

export interface SerenityRememberResult {
  id: string;
  status: string;
  statusText?: string;
}

export interface SerenityForgetResult {
  id: string;
  expired: boolean;
  reason: string | null;
}

function verbErrorMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") return fallback;
  const row = payload as {
    error?: unknown;
    message?: unknown;
    suggestion?: unknown;
    reset_at?: unknown;
  };
  const message = typeof row.message === "string" ? row.message : null;
  const code = typeof row.error === "string" && row.error !== message ? `(${row.error})` : null;
  const parts = [
    message,
    code,
    typeof row.suggestion === "string" ? row.suggestion : null,
    typeof row.reset_at === "string" ? `Resets at ${row.reset_at}.` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : fallback;
}

export async function probeSerenity(
  config: SerenityConnectionConfig,
  signal?: AbortSignal,
  network?: SerenityNetworkDependencies,
  options: { requireWrites?: boolean } = {},
): Promise<SerenityResult<void>> {
  try {
    await withSerenityClient(
      config,
      signal,
      async (client, requestSignal) => {
        const listed = await client.listTools(
          {},
          { signal: requestSignal, timeout: SERENITY_TIMEOUT_MS },
        );
        const names = new Set(listed.tools.map((tool) => tool.name));
        const required =
          options.requireWrites === true
            ? (["recall", "remember", "forget"] as const)
            : (["recall"] as const);
        for (const tool of required) {
          if (!names.has(tool)) {
            throw new Error(`Serenity MCP is missing the "${tool}" tool.`);
          }
        }
      },
      network,
    );
    return { ok: true, value: undefined };
  } catch (error) {
    return {
      ok: false,
      error: `Serenity is unreachable: ${sanitizeConnectorError(error, [config.token])}`,
    };
  }
}

/**
 * Lists an entity's newest facts, up to the server maximum. Recall's `query` only drives a
 * separate page search; facts are filtered by entity and sorted newest first regardless of it,
 * so the query is omitted and callers rank the facts themselves.
 */
export async function recallSerenity(
  config: SerenityConnectionConfig,
  options: {
    entity?: string;
    signal?: AbortSignal;
    network?: SerenityNetworkDependencies;
  } = {},
): Promise<SerenityResult<SerenityRecallFact[]>> {
  try {
    const payload = await withSerenityClient(
      config,
      options.signal,
      async (client, signal) => {
        const result = await client.callTool(
          {
            name: "recall",
            arguments: {
              limit: MAX_SERENITY_RECALL_LIMIT,
              ...(options.entity ? { entity: options.entity } : {}),
            },
          },
          undefined,
          { signal, timeout: SERENITY_TIMEOUT_MS },
        );
        const body = mcpTextPayload(result);
        if (toolCallIsError(result)) {
          throw new Error(verbErrorMessage(body, "Serenity recall failed"));
        }
        return body;
      },
      options.network,
    );
    return { ok: true, value: parseRecallFacts(payload) };
  } catch (error) {
    return {
      ok: false,
      error: `Serenity recall failed: ${sanitizeConnectorError(error, [config.token])}`,
    };
  }
}

export async function rememberSerenity(
  fact: string,
  provenance: string,
  config: SerenityConnectionConfig,
  options: {
    entity?: string;
    /** Serenity replays the same fact for a repeated key instead of writing a duplicate. */
    operationKey?: string;
    signal?: AbortSignal;
    network?: SerenityNetworkDependencies;
  } = {},
): Promise<SerenityResult<SerenityRememberResult>> {
  const trimmedFact = fact.trim();
  const trimmedProvenance = provenance.trim().slice(0, MAX_SERENITY_PROVENANCE_CHARS);
  if (!trimmedFact) return { ok: false, error: "fact is required" };
  if (Buffer.byteLength(trimmedFact, "utf8") > MAX_SERENITY_FACT_BYTES) {
    return {
      ok: false,
      error: `fact exceeds ${MAX_SERENITY_FACT_BYTES} bytes; save a shorter fact`,
    };
  }
  if (!trimmedProvenance) return { ok: false, error: "provenance is required" };
  try {
    const payload = await withSerenityClient(
      config,
      options.signal,
      async (client, signal) => {
        const result = await client.callTool(
          {
            name: "remember",
            arguments: {
              fact: trimmedFact,
              provenance: trimmedProvenance,
              ...(options.entity ? { entity: options.entity } : {}),
              ...(options.operationKey ? { operation_key: options.operationKey } : {}),
            },
          },
          undefined,
          { signal, timeout: SERENITY_TIMEOUT_MS },
        );
        const body = mcpTextPayload(result);
        if (toolCallIsError(result)) {
          throw new Error(verbErrorMessage(body, "Serenity remember failed"));
        }
        return body;
      },
      options.network,
    );
    if (!payload || typeof payload !== "object") {
      return { ok: false, error: "Serenity remember returned an unexpected payload" };
    }
    const row = payload as { id?: unknown; status?: unknown; status_text?: unknown };
    if (typeof row.id !== "string" || typeof row.status !== "string") {
      return { ok: false, error: "Serenity remember returned an unexpected payload" };
    }
    return {
      ok: true,
      value: {
        id: row.id,
        status: row.status,
        ...(typeof row.status_text === "string" ? { statusText: row.status_text } : {}),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: `Serenity remember failed: ${sanitizeConnectorError(error, [config.token])}`,
    };
  }
}

export async function forgetSerenity(
  id: string,
  config: SerenityConnectionConfig,
  options: {
    reason?: string;
    signal?: AbortSignal;
    network?: SerenityNetworkDependencies;
  } = {},
): Promise<SerenityResult<SerenityForgetResult>> {
  const factId = id.trim();
  if (!factId) return { ok: false, error: "id is required" };
  try {
    const payload = await withSerenityClient(
      config,
      options.signal,
      async (client, signal) => {
        const result = await client.callTool(
          {
            name: "forget",
            // MEMORY_VERBS forget accepts only id + optional reason (additionalProperties: false).
            arguments: {
              id: factId,
              ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}),
            },
          },
          undefined,
          { signal, timeout: SERENITY_TIMEOUT_MS },
        );
        const body = mcpTextPayload(result);
        if (toolCallIsError(result)) {
          throw new Error(verbErrorMessage(body, "Serenity forget failed"));
        }
        return body;
      },
      options.network,
    );
    if (!payload || typeof payload !== "object") {
      return { ok: false, error: "Serenity forget returned an unexpected payload" };
    }
    const row = payload as { id?: unknown; expired?: unknown; reason?: unknown };
    if (typeof row.id !== "string" || typeof row.expired !== "boolean") {
      return { ok: false, error: "Serenity forget returned an unexpected payload" };
    }
    return {
      ok: true,
      value: {
        id: row.id,
        expired: row.expired,
        reason: typeof row.reason === "string" ? row.reason : null,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: `Serenity forget failed: ${sanitizeConnectorError(error, [config.token])}`,
    };
  }
}

function parseRecallFacts(payload: unknown): SerenityRecallFact[] {
  if (!payload || typeof payload !== "object") return [];
  const facts = (payload as { facts?: unknown }).facts;
  if (!Array.isArray(facts)) return [];
  const parsed: SerenityRecallFact[] = [];
  for (const item of facts) {
    if (!item || typeof item !== "object") continue;
    const row = item as {
      fact_id?: unknown;
      fact?: unknown;
      provenance?: unknown;
      kind?: unknown;
      entity_slug?: unknown;
    };
    const fact =
      typeof row.fact === "string" ? row.fact.trim().slice(0, MAX_SERENITY_FACT_CHARS) : "";
    const factId = typeof row.fact_id === "string" ? row.fact_id : "";
    const provenance =
      typeof row.provenance === "string"
        ? row.provenance.trim().slice(0, MAX_SERENITY_PROVENANCE_CHARS)
        : "";
    if (!fact || !factId) continue;
    parsed.push({
      factId,
      fact,
      provenance,
      ...(typeof row.kind === "string" ? { kind: row.kind } : {}),
      ...(row.entity_slug === null || typeof row.entity_slug === "string"
        ? { entitySlug: row.entity_slug }
        : {}),
    });
  }
  return parsed;
}
