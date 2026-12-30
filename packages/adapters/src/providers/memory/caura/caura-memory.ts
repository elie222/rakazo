import { createHash } from "node:crypto";
import type {
  SemanticMemoryProvider,
  SemanticMemoryResponse,
  SemanticMemoryResult,
} from "@rakazo/adapter-kit";
import { z } from "zod";
import { memoryHttpRequest } from "../../../memory/memory-http.js";
import type { MemoryProviderDefinition } from "../../../memory/memory-provider-descriptor.js";
import { MEMORY_SECRET_MIN_LENGTH } from "../../../memory/memory-provider-descriptor.js";
import type { LocalServiceConnection } from "../../../network/local-service-endpoint.js";
import {
  assertLocalServiceBaseUrlSync,
  classifyLocalServiceSettings,
  fetchLocalService,
  localServiceTrust,
  localServiceTrustSettings,
  pinLocalServiceHost,
  revalidateLocalServiceSettings,
} from "../../../network/local-service-endpoint.js";

type Connection = LocalServiceConnection & { apiKey: string };

function connection(
  settings: Record<string, string>,
  credentials: Record<string, string>,
): Connection {
  const baseUrl = settings.baseUrl?.trim().replace(/\/+$/, "");
  if (!baseUrl) throw new Error("Caura base URL is required.");
  assertLocalServiceBaseUrlSync(baseUrl);
  const apiKey = credentials.apiKey?.trim();
  if (
    !apiKey ||
    apiKey.length < MEMORY_SECRET_MIN_LENGTH ||
    apiKey.length > 4096 ||
    !/^[!-~]+$/.test(apiKey)
  )
    throw new Error("Invalid Caura API key.");
  return { baseUrl, apiKey, trust: localServiceTrust(settings) };
}

const identity = z.object({ agent_id: z.string(), visibility: z.literal("scope_agent") });
const hits = z.object({
  items: z.array(
    z.object({
      agent_id: z.string(),
      visibility: z.string(),
      id: z.string(),
      content: z.string(),
      score: z.number().nullish(),
    }),
  ),
});

async function request(
  config: Connection,
  path: "search" | "memories",
  body: unknown,
  signal: AbortSignal,
): Promise<SemanticMemoryResponse<unknown>> {
  const result = await memoryHttpRequest({
    url: `${config.baseUrl}/api/v1/${path}`,
    method: "POST",
    headers: { "X-API-Key": config.apiKey },
    body,
    signal,
    timeoutMs: path === "search" ? 10000 : 30000,
    readJson: true,
    service: "Caura",
    fetch: (url, init) => fetchLocalService(config, url, init),
  });
  if (result.ok) return { ok: true, value: result.data };
  return {
    ok: false,
    error: result.status
      ? `Caura request failed: ${result.status}`
      : "Caura did not return a readable response.",
    ...([401, 402, 403].includes(result.status ?? 0) ? { accountRefused: true as const } : {}),
  };
}

// Each bot and each shared Space gets a private Caura identity, even on a common tenant.
function agent(spaceId: string, botId?: string) {
  return (
    "rakazo-" +
    createHash("sha256")
      .update(JSON.stringify([spaceId, botId]))
      .digest("hex")
  );
}

async function search(
  config: Connection,
  agentId: string,
  query: string,
  limit: number,
  signal: AbortSignal,
): Promise<SemanticMemoryResponse<SemanticMemoryResult[]>> {
  const response = await request(
    config,
    "search",
    { query, filter_agent_id: agentId, top_k: limit },
    signal,
  );
  if (!response.ok) return response;
  const parsed = hits.safeParse(response.value);
  if (!parsed.success) return { ok: false, error: "Invalid Caura search response." };
  const value = parsed.data.items.flatMap((hit, index) =>
    hit.agent_id === agentId && hit.visibility === "scope_agent" && hit.content.trim()
      ? [
          {
            memory: hit.content,
            score: hit.score ?? 1 / (index + 1),
            id: hit.id,
            provenance: "caura",
            entity: agentId,
          },
        ]
      : [],
  );
  return { ok: true, value };
}

function provider(config: Connection): SemanticMemoryProvider {
  return {
    describe: () => ({
      id: "caura",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { recall: true, save: true, purgeHistory: true, sharedScope: true },
    }),
    async recall(input, ctx) {
      const query = input.query.trim();
      if (!query || input.limit <= 0) return { ok: true, value: [] };
      const agents = [agent(ctx.spaceId, input.botId)];
      if (input.scope === "shared") agents.push(agent(ctx.spaceId));
      const limit = Math.min(200, input.limit);
      const results = await Promise.all(
        agents.map((id) => search(config, id, query, limit, ctx.signal)),
      );
      const best = new Map<string, SemanticMemoryResult>();
      for (const result of results) {
        if (!result.ok) return result;
        for (const hit of result.value) {
          const previous = best.get(hit.memory);
          if (!previous || hit.score > previous.score) best.set(hit.memory, hit);
        }
      }
      return {
        ok: true,
        value: [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit),
      };
    },
    async save(input, ctx) {
      if (input.source.kind === "history") return { ok: true, value: undefined };
      const agentId = agent(ctx.spaceId, input.scope === "shared" ? undefined : input.botId);
      const result = await request(
        config,
        "memories",
        { agent_id: agentId, visibility: "scope_agent", content: input.content },
        ctx.signal,
      );
      if (!result.ok) return result;
      const saved = identity.safeParse(result.value);
      if (!saved.success || saved.data.agent_id !== agentId)
        return { ok: false, error: "Caura did not confirm the memory scope." };
      return { ok: true, value: undefined };
    },
    // Only durable facts are sent to Caura.
    async purgeHistory() {
      return { ok: true, value: undefined };
    },
  };
}

export const cauraMemory: MemoryProviderDefinition = {
  settings: {
    displayName: "Caura",
    fields: [
      {
        key: "baseUrl",
        kind: "url",
        label: "Base URL",
        required: true,
        placeholder: "https://…",
        scopesSecrets: true,
      },
      {
        key: "apiKey",
        kind: "secret",
        label: "API key",
        required: true,
        minLength: MEMORY_SECRET_MIN_LENGTH,
        maxLength: 4096,
      },
    ],
    connectionLabel: (settings) => `Caura (${settings.baseUrl})`,
  },
  credentialTarget: (settings) => settings.baseUrl?.trim().replace(/\/+$/, "") ?? "",
  requiresPrivateEndpoint: (settings) => localServiceTrust(settings) === "private",
  classifySettings: async (settings) => {
    const classified = await classifyLocalServiceSettings({ ...settings, mode: "local" });
    delete classified.mode;
    return classified;
  },
  revalidate: (settings) => revalidateLocalServiceSettings({ ...settings, mode: "local" }),
  async prepare(settings, credentials, options) {
    const config = connection(settings, credentials);
    const signal = AbortSignal.timeout(10000);
    const pin = await pinLocalServiceHost(config.baseUrl, { ...options, signal });
    const probe = await search(
      { ...config, ...pin },
      "rakazo-probe",
      "connection check",
      1,
      signal,
    );
    if (!probe.ok) throw new Error(probe.error);
    return {
      settings: { baseUrl: config.baseUrl, ...localServiceTrustSettings(pin) },
      credentials: { apiKey: config.apiKey },
    };
  },
  create: (settings, credentials) => provider(connection(settings, credentials)),
};
