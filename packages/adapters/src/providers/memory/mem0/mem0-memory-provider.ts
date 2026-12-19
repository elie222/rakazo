import { createHash } from "node:crypto";
import type {
  AdapterContext,
  DurableMemoryScope,
  SemanticMemoryForgetRequest,
  SemanticMemoryProvider,
  SemanticMemoryRecallRequest,
  SemanticMemoryResponse,
  SemanticMemoryResult,
  SemanticMemorySaveRequest,
} from "@rakazo/adapter-kit";
import { z } from "zod";
import { memoryHttpRequest } from "../../../memory/memory-http.js";
import {
  MEMORY_SECRET_MIN_LENGTH,
  memoryConnectionIdentity,
} from "../../../memory/memory-provider-descriptor.js";
import type { LocalServiceConnection } from "../../../network/local-service-endpoint.js";
import {
  assertLocalServiceBaseUrlSync,
  fetchLocalService,
  localServiceTrust,
  localServiceTrustSettings,
  pinLocalServiceHost,
} from "../../../network/local-service-endpoint.js";

const SERVICE = "Mem0 OSS";
const TIMEOUT_MS = 10_000;
const missingMemory = {
  ok: false,
  error: "No memory with that ID was found in this bot's memory.",
} as const;
const done = { ok: true, value: undefined } as const;
const item = z.object({
  id: z.uuid(),
  memory: z.string(),
  user_id: z.string(),
  agent_id: z.string(),
});
const recalled = item.extend({ score: z.number(), updated_at: z.string().nullish() });
const searchResponse = z.object({ results: z.array(recalled) });
const listResponse = z.object({ results: z.array(z.unknown()) });

interface Mem0Connection extends LocalServiceConnection {
  apiKey: string;
}

function parseConnection(
  settings: Record<string, string>,
  credentials: Record<string, string>,
): Mem0Connection {
  const baseUrl = settings.baseUrl?.trim().replace(/\/+$/, "");
  if (!baseUrl) throw new Error("baseUrl is required");
  assertLocalServiceBaseUrlSync(baseUrl);
  const apiKey = credentials.apiKey?.trim() ?? "";
  if (apiKey && (apiKey.length < MEMORY_SECRET_MIN_LENGTH || apiKey.length > 4096)) {
    throw new Error("apiKey must contain 8–4096 characters");
  }
  return { baseUrl, apiKey, trust: localServiceTrust(settings) };
}

export async function prepareMem0Connection(
  settings: Record<string, string>,
  credentials: Record<string, string>,
  options?: { allowPrivateEndpoint?: boolean },
) {
  const connection = parseConnection(settings, credentials);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const pin = await pinLocalServiceHost(connection.baseUrl, { ...options, signal });
  if (pin.trust === "public" && !connection.apiKey) {
    throw new Error("An API key is required for a public Mem0 OSS server.");
  }
  const probe = await request(
    { ...connection, ...pin },
    "/memories?user_id=rakazo-connection-check&top_k=1",
    "GET",
    signal,
  );
  if (!probe.ok) throw new Error(probe.error);
  if (!listResponse.safeParse(probe.value).success) {
    throw new Error("Mem0 OSS returned an invalid memory listing.");
  }
  return {
    settings: { baseUrl: connection.baseUrl, ...localServiceTrustSettings(pin) },
    credentials: { apiKey: connection.apiKey },
  };
}

async function request(
  connection: Mem0Connection,
  path: string,
  method: "GET" | "POST" | "DELETE",
  signal: AbortSignal,
  body?: unknown,
): Promise<SemanticMemoryResponse<unknown>> {
  const result = await memoryHttpRequest({
    url: `${connection.baseUrl}${path}`,
    method,
    body,
    signal,
    headers: connection.apiKey ? { "X-API-Key": connection.apiKey } : {},
    readJson: method !== "DELETE",
    timeoutMs: TIMEOUT_MS,
    service: SERVICE,
    fetch: (url, init) => fetchLocalService(connection, url, init),
  });
  if (result.ok) return { ok: true, value: result.data };
  return {
    ok: false,
    error: result.status
      ? `Mem0 OSS request failed: ${result.status}`
      : "Mem0 OSS is unreachable or returned an unreadable response.",
    ...([401, 403].includes(result.status ?? 0) ? { accountRefused: true } : {}),
  };
}

function namespace(...parts: string[]): string {
  return `rakazo-${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
}

function scopes(spaceId: string, botId: string) {
  const agent_id = namespace("agent", spaceId, botId);
  return {
    own: { user_id: namespace("bot", spaceId, botId), agent_id },
    shared: { user_id: namespace("shared", spaceId), agent_id },
  };
}

function recallFilters(spaceId: string, botId: string, scope: DurableMemoryScope) {
  const { own, shared } = scopes(spaceId, botId);
  return scope === "shared" ? [own, { user_id: shared.user_id }] : [own];
}

function matches(
  fact: z.infer<typeof item>,
  filter: { user_id: string; agent_id?: string },
): boolean {
  return fact.user_id === filter.user_id && (!filter.agent_id || fact.agent_id === filter.agent_id);
}

export function createMem0Provider(
  settings: Record<string, string>,
  credentials: Record<string, string>,
  connectionVersion?: string,
): SemanticMemoryProvider {
  const connection = parseConnection(settings, credentials);
  return {
    connectionIdentity: memoryConnectionIdentity(connectionVersion, connection.baseUrl),
    describe: () => ({
      id: "mem0",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        recall: true,
        save: true,
        purgeHistory: true,
        sharedScope: true,
        recallOnRequestOnly: true,
      },
    }),
    async recall(input: SemanticMemoryRecallRequest, context: AdapterContext) {
      const filters = recallFilters(context.spaceId, input.botId, input.scope);
      const results = await Promise.all(
        filters.map(async (filter) => ({
          filter,
          result: await request(connection, "/search", "POST", context.signal, {
            query: input.query,
            filters: filter,
            top_k: input.limit,
          }),
        })),
      );
      const memories: SemanticMemoryResult[] = [];
      for (const { filter, result } of results) {
        if (!result.ok) return result;
        const parsed = searchResponse.safeParse(result.value);
        if (!parsed.success)
          return { ok: false, error: "Mem0 OSS returned invalid search results." };
        for (const fact of parsed.data.results) {
          if (matches(fact, filter)) {
            memories.push({
              memory: fact.memory,
              id: fact.id,
              score: fact.score,
              entity: fact.user_id,
              ...(fact.updated_at && { updatedAt: fact.updated_at }),
            });
          }
        }
      }
      memories.sort((a, b) => b.score - a.score);
      return { ok: true, value: memories.slice(0, input.limit) };
    },
    async save(input: SemanticMemorySaveRequest, context: AdapterContext) {
      // Compacted conversation summaries stay in Rakazo.
      if (input.source.kind === "history") return done;
      const content = input.content.trim();
      if (!content) return { ok: false, error: "Memory content is empty." };
      const { own, shared } = scopes(context.spaceId, input.botId);
      const result = await request(connection, "/memories", "POST", context.signal, {
        ...(input.scope === "shared" ? shared : own),
        messages: [{ role: "user", content }],
        infer: false,
      });
      if (!result.ok) return result;
      return listResponse.safeParse(result.value).data?.results.length
        ? done
        : { ok: false, error: "Mem0 OSS did not confirm the save." };
    },
    async forget(input: SemanticMemoryForgetRequest, context: AdapterContext) {
      if (!z.uuid().safeParse(input.id).success) return missingMemory;
      const path = `/memories/${input.id}`;
      const result = await request(connection, path, "GET", context.signal);
      if (!result.ok) return result;
      const parsed = item.safeParse(result.value);
      if (
        !parsed.success ||
        parsed.data.id !== input.id ||
        (input.entity && input.entity !== parsed.data.user_id) ||
        !recallFilters(context.spaceId, input.botId, input.scope).some((filter) =>
          matches(parsed.data, filter),
        )
      ) {
        return missingMemory;
      }
      const removed = await request(connection, path, "DELETE", context.signal);
      return removed.ok
        ? { ok: true, value: { id: input.id, expired: true, reason: input.reason ?? null } }
        : removed;
    },
    async purgeHistory() {
      // This provider has no remote copy of a conversation summary to delete.
      return done;
    },
  };
}
