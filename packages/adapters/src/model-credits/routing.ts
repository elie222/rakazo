import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { ThinkingLevel } from "@rakazo/contracts";
import { ClientError, readBoundedJsonResponse } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ListedModelPricing } from "../models/endpoints/listed-model-details.js";
import { listedModelPricing } from "../models/endpoints/listed-model-details.js";
import {
  assertAllowedOpenAiCompatibleUrl,
  assertHttpsForKeyedOpenAiCompatibleUrl,
  compatibleEndpointPreset,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "../models/endpoints/openai-compatible-url.js";
import { readModelCredential } from "../models/model-credential-read.js";
import { modelProviderDefinition } from "../models/model-provider-registry.js";
import { parseModelSecret, secretValuesToRedact } from "../models/model-secret.js";
import { connectionModelSettings, responseTimeoutMsForMinutes } from "../models/model-settings.js";
import { modelAcceptsImageInput } from "../models/model-vision.js";
import type { CatalogReads } from "../runtime/pi/models/pi-live-catalog.js";
import { liveCatalogEntry, readOnce } from "../runtime/pi/models/pi-live-catalog.js";
import type { PiCatalogEntry } from "../runtime/pi/models/pi-models.js";
import { catalogModelLabel, listPiCatalog } from "../runtime/pi/models/pi-models.js";
import { openAiCompatibleModel } from "../runtime/pi/models/pi-openai-compatible-provider.js";
import type { ModelCreditOffering } from "./offerings.js";
import { approvedModelCreditOffering, modelCreditOfferings } from "./offerings.js";

export class ModelCreditConnectionUnavailableError extends ClientError {
  constructor(message = "Approved model connection is unavailable") {
    super("BAD_REQUEST", message, "MODEL_CREDIT_CONNECTION_UNAVAILABLE");
  }
}

const COMPATIBLE_PRICING_TTL_MS = 15 * 60_000;
const COMPATIBLE_PRICING_MAX_BYTES = 8 * 1024 * 1024;
const compatiblePricingCache = new Map<
  string,
  { expiresAt: number; prices: Map<string, ListedModelPricing> }
>();

/** Read and cache per-1M-token pricing from a compatible provider's `/models` catalog. */
async function compatibleModelPricing(
  baseUrl: string,
  modelId: string,
  apiKey?: string,
  headers?: Record<string, string>,
): Promise<ListedModelPricing | undefined> {
  const normalized = normalizeOpenAiCompatibleBaseUrl(baseUrl).replace(/\/+$/, "");
  const cached = compatiblePricingCache.get(normalized);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.prices.get(modelId);
  try {
    const requestHeaders: Record<string, string> = { ...headers };
    if (apiKey?.trim()) requestHeaders.Authorization = `Bearer ${apiKey.trim()}`;
    const response = await fetch(`${normalized}/models`, {
      headers: requestHeaders,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return cached?.prices.get(modelId);
    const payload = (await readBoundedJsonResponse(response, COMPATIBLE_PRICING_MAX_BYTES)) as {
      data?: unknown[];
    };
    const prices = new Map<string, ListedModelPricing>();
    for (const item of Array.isArray(payload?.data) ? payload.data : []) {
      if (!item || typeof item !== "object") continue;
      const entry = item as { id?: unknown; slug?: unknown };
      const id =
        typeof entry.id === "string"
          ? entry.id.trim()
          : typeof entry.slug === "string"
            ? entry.slug.trim()
            : "";
      if (!id) continue;
      const pricing = listedModelPricing(item);
      if (pricing) prices.set(id, pricing);
      const providers = (item as { providers?: unknown }).providers;
      if (providers && typeof providers === "object" && !Array.isArray(providers)) {
        for (const slug of Object.keys(providers)) {
          const providerPricing = listedModelPricing(item, slug);
          if (providerPricing) prices.set(`${slug}/${id}`, providerPricing);
        }
      }
    }
    compatiblePricingCache.set(normalized, { expiresAt: now + COMPATIBLE_PRICING_TTL_MS, prices });
    return prices.get(modelId);
  } catch {
    return cached?.prices.get(modelId);
  }
}

async function loadCreditConnection(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  offering: ModelCreditOffering,
  reads?: CatalogReads,
) {
  return readOnce(
    reads,
    `credit-connection:${JSON.stringify([offering.provider, offering.connectionId])}`,
    async () => {
      if (!modelProviderDefinition(offering.provider))
        throw new ModelCreditConnectionUnavailableError("Unknown approved model provider");
      return runAsSystem("load approved model credit connection", async () => {
        const connection = await prisma.userModelCredential.findUnique({
          where: { id: offering.connectionId },
        });
        if (!connection || connection.provider !== offering.provider)
          throw new ModelCreditConnectionUnavailableError();
        const stored = await prisma.secret.findFirst({
          where: { id: connection.secretId, userId: connection.userId, spaceId: null },
        });
        if (!stored) throw new ModelCreditConnectionUnavailableError();
        let plaintext: string;
        try {
          plaintext = await readModelCredential(secrets, stored.ciphertext, stored.id, "credits");
        } catch (error) {
          getLogger().warn("approved model credit connection secret is unavailable", {
            offeringId: offering.id,
            provider: offering.provider,
          });
          if (error instanceof SecretStoreUnavailableError) throw error;
          throw new ModelCreditConnectionUnavailableError();
        }
        let secret: ReturnType<typeof parseModelSecret>;
        try {
          secret = parseModelSecret(plaintext);
        } catch {
          // Parser diagnostics can contain credential values; identify the offering only.
          getLogger().warn("approved model credit connection has an invalid stored secret", {
            offeringId: offering.id,
            provider: offering.provider,
          });
          throw new ModelCreditConnectionUnavailableError();
        }
        if (offering.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
          if (secret.kind !== "openai_compatible" || !secret.apiKey?.trim())
            throw new ModelCreditConnectionUnavailableError(
              "Approved model connection requires an API key",
            );
          try {
            const url = assertAllowedOpenAiCompatibleUrl(secret.baseUrl, { allowPrivate: false });
            assertHttpsForKeyedOpenAiCompatibleUrl(
              url,
              secret.apiKey,
              Boolean(secret.headers && Object.keys(secret.headers).length > 0),
            );
          } catch {
            throw new ModelCreditConnectionUnavailableError(
              "Approved OpenAI-compatible connection requires an allowed HTTPS endpoint",
            );
          }
          return { connection, secret };
        }
        if (secret.kind !== "api_key" || !secret.key.trim())
          throw new ModelCreditConnectionUnavailableError(
            "Approved model connection requires an API key",
          );
        return { connection, secret };
      });
    },
  );
}

/** Ready approved entries only; shared connections are read once per catalog request. */
export async function availableModelCreditOfferings(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  options: { offeringId?: string; providers?: ReadonlySet<string>; reads?: CatalogReads } = {},
) {
  const entries = (modelCreditOfferings()?.offerings ?? []).filter(
    (entry) =>
      (!options.offeringId || entry.id === options.offeringId) &&
      (!options.providers || options.providers.has(entry.provider)),
  );
  const reads = options.reads ?? new Map();
  const result = await Promise.all(
    entries.map(async (entry) => {
      try {
        await loadCreditConnection(prisma, secrets, entry, reads);
        return [entry];
      } catch (error) {
        if (
          error instanceof ModelCreditConnectionUnavailableError ||
          error instanceof SecretStoreUnavailableError
        )
          return [];
        throw error;
      }
    }),
  );
  return result.flat();
}

/** Recovery uses the reservation's original connection, including after an offering is withdrawn. */
export async function modelCreditUsageLookup(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  offering: ModelCreditOffering,
) {
  const create = modelProviderDefinition(offering.provider)?.usageLookup;
  if (!create) return undefined;
  const { secret } = await loadCreditConnection(prisma, secrets, offering);
  if (secret.kind !== "api_key") return undefined;
  const lookup = create(secret.key);
  return {
    provider: lookup.provider,
    async lookupUsage(requestId: string) {
      try {
        return await lookup.lookupUsage(requestId);
      } catch {
        // Provider diagnostics may echo the stored key. The reconciler reports this safe error.
        throw new Error("Approved model usage lookup unavailable");
      }
    },
  };
}

/** Describe an approved live model using the same adapter fallback and settings as execution. */
export async function approvedModelCreditCatalogEntry(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  provider: string,
  modelId: string,
  reads?: CatalogReads,
): Promise<PiCatalogEntry | undefined> {
  const offering = approvedModelCreditOffering(provider, modelId);
  if (!offering) return undefined;
  const { connection, secret } = await loadCreditConnection(prisma, secrets, offering, reads);
  const settings = connectionModelSettings(secret, provider, modelId, connection);
  if (secret.kind === "openai_compatible") {
    const base = listPiCatalog().find((item) => item.provider === provider);
    if (!base) return undefined;
    const model = openAiCompatibleModel(
      modelId,
      secret.baseUrl,
      Boolean(settings.reasoning),
      Boolean(settings.images),
      settings.maxTokens,
      settings.contextWindow,
      settings.apiProtocol,
      secret.listedModels?.[modelId]?.thinkingLevels,
    );
    return {
      ...base,
      id: modelId,
      providerName: compatibleEndpointPreset(secret.baseUrl)?.name ?? base.providerName,
      label: catalogModelLabel(modelId),
      live: true,
      reasoning: model.reasoning,
      thinkingLevels: (model.reasoning
        ? getSupportedThinkingLevels(model)
        : ["off"]) as ThinkingLevel[],
      images: model.input.includes("image"),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    };
  }
  const entry = liveCatalogEntry(provider, modelId, settings);
  return entry
    ? {
        ...entry,
        ...(settings.contextWindow !== undefined ? { contextWindow: settings.contextWindow } : {}),
        ...(settings.maxTokens !== undefined ? { maxTokens: settings.maxTokens } : {}),
      }
    : undefined;
}

/** Only an operator allowlist may select a deployment-owned stored connection. */
export async function approvedModelCreditMaterial(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  provider: string,
  modelId: string,
  reads?: CatalogReads,
) {
  if (!modelCreditOfferings()) return undefined;
  const offering = approvedModelCreditOffering(provider, modelId);
  if (!offering)
    throw new ModelCreditConnectionUnavailableError("This model requires a personal connection");
  const { connection, secret } = await loadCreditConnection(prisma, secrets, offering, reads);
  const settings = connectionModelSettings(secret, provider, modelId, connection);
  const cost =
    secret.kind === "openai_compatible" && !offering.price
      ? await compatibleModelPricing(secret.baseUrl, modelId, secret.apiKey, secret.headers)
      : undefined;
  return {
    apiKey: secret.kind === "openai_compatible" ? secret.apiKey : secret.key,
    ...(secret.kind === "openai_compatible"
      ? {
          baseUrl: secret.baseUrl,
          apiProtocol: settings.apiProtocol,
          thinkingLevels: secret.listedModels?.[modelId]?.thinkingLevels,
          headers: secret.headers,
        }
      : {
          accountId: secret.accountId,
          gatewayId: secret.gatewayId,
          projectId: secret.projectId,
          region: secret.region,
          zeroDataRetention: secret.zeroDataRetention,
        }),
    cost,
    contextWindow: settings.contextWindow,
    maxTokens: settings.maxTokens,
    responseTimeoutMs: responseTimeoutMsForMinutes(settings.responseTimeoutMinutes),
    reasoning: settings.reasoning,
    thinkingLevel: settings.thinkingLevel,
    acceptsImages: settings.images,
    maxImagesPerPrompt: settings.maxImagesPerPrompt,
    cacheCapabilities: secret.cacheCapabilities,
    redact: secretValuesToRedact(secret),
  };
}

/** Describe the connection used by a credit-funded run without returning its key to callers. */
export async function approvedModelCreditSeesImages(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  provider: string,
  modelId: string,
  reads?: CatalogReads,
): Promise<boolean> {
  if (!modelCreditOfferings()) return false;
  const offering = approvedModelCreditOffering(provider, modelId);
  if (!offering) return false;
  const { connection, secret } = await loadCreditConnection(prisma, secrets, offering, reads);
  const settings = connectionModelSettings(secret, provider, modelId, connection);
  return modelAcceptsImageInput(provider, modelId, settings.images);
}
