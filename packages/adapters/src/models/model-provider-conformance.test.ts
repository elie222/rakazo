import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { ConnectionSetupError } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "../providers/agent-cli/antigravity/provider-id.js";
import { OPENCODE_CLI_PROVIDER_ID } from "../providers/agent-cli/opencode/provider-id.js";
import { CLAUDE_CODE_PROVIDER_ID } from "../providers/cli-model/claude-code/provider-id.js";
import { LOCAL_PROVIDER_ID } from "../runtime/pi/models/pi-local-provider-id.js";
import {
  catalogModelServesAgents,
  isRecommendedCatalogModel,
  listPiCatalog,
  verifyCatalogProviderApiKey,
} from "../runtime/pi/models/pi-models.js";
import { loadProviderOAuth } from "../runtime/pi/models/pi-oauth.js";
import { resolveDeploymentModel } from "./deployment-model.js";
import type { ModelProviderDefinition } from "./model-provider-registry.js";
import { modelProviders } from "./model-provider-registry.js";

type ProviderId = keyof typeof modelProviders;
type KeyCheckedProvider = {
  [K in ProviderId]: (typeof modelProviders)[K] extends { keyCheck: object } ? K : never;
}[ProviderId];

/** Providers the model registry does not list, because Rakazo runs them itself. */
const outsideCatalog: readonly string[] = [
  CLAUDE_CODE_PROVIDER_ID,
  OPENCODE_CLI_PROVIDER_ID,
  ANTIGRAVITY_CLI_PROVIDER_ID,
  LOCAL_PROVIDER_ID,
];

/** How each provider answers a key it rejects, offline. */
const rejections = {
  openrouter: () => new Response("{}", { status: 401 }),
  deepseek: () => new Response("{}", { status: 403 }),
  google: () =>
    new Response(JSON.stringify({ error: { details: [{ reason: "API_KEY_INVALID" }] } }), {
      status: 400,
    }),
} satisfies Record<KeyCheckedProvider, () => Response>;

const entries = Object.entries(modelProviders) as [ProviderId, ModelProviderDefinition][];
const catalog = listPiCatalog();

function catalogFor(provider: string) {
  if (provider !== ANTIGRAVITY_CLI_PROVIDER_ID) return catalog;
  const previous = process.env.RAKAZO_ANTIGRAVITY_CLI;
  process.env.RAKAZO_ANTIGRAVITY_CLI = "true";
  try {
    return listPiCatalog();
  } finally {
    if (previous === undefined) delete process.env.RAKAZO_ANTIGRAVITY_CLI;
    else process.env.RAKAZO_ANTIGRAVITY_CLI = previous;
  }
}

function catalogIds(provider: string) {
  return catalogFor(provider)
    .filter((entry) => entry.provider === provider)
    .map((entry) => entry.id);
}

/** Hosts the bundled model registry sends this provider's requests to, read apart from Rakazo's own entry. */
function catalogHosts(provider: string) {
  const models = builtinModels()
    .getProviders()
    .find((entry) => entry.id === provider)
    ?.getModels();
  return new Set(
    (models ?? []).flatMap((model) => (model.baseUrl ? [new URL(model.baseUrl).host] : [])),
  );
}

describe.each(entries)("%s model provider", (id, definition) => {
  it("is a provider the model registry lists, or one Rakazo runs itself", () => {
    expect(catalogIds(id).length > 0 || outsideCatalog.includes(id)).toBe(true);
  });

  if (definition.displayName) {
    it("keeps its display name in the catalog", () => {
      const names = new Set(
        catalogFor(id)
          .filter((entry) => entry.provider === id)
          .map((entry) => entry.providerName),
      );
      expect([...names]).toEqual([definition.displayName]);
    });
  }

  if (definition.recommendedModel) {
    const recommended = definition.recommendedModel;
    it("recommends one catalog model agents can run", () => {
      expect(catalogIds(id)).toContain(recommended);
      expect(catalogModelServesAgents({ provider: id, id: recommended })).toBe(true);
      expect(
        catalogFor(id)
          .filter((entry) => entry.provider === id && entry.recommended)
          .map((e) => e.id),
      ).toEqual([recommended]);
      expect(isRecommendedCatalogModel(id, recommended)).toBe(true);
    });
  }

  if (definition.unservedModels) {
    const unserved = definition.unservedModels;
    it("keeps the models it refuses out of agent runs", () => {
      for (const model of unserved) {
        expect(catalogModelServesAgents({ provider: id, id: model })).toBe(false);
      }
    });
  }

  if (definition.deployment) {
    const { keyEnv, defaultModel } = definition.deployment;
    it("runs a catalog model agents can run as the deployment default", () => {
      expect(catalogIds(id)).toContain(defaultModel);
      expect(catalogModelServesAgents({ provider: id, id: defaultModel })).toBe(true);
    });

    it("runs the deployment default from its own key alone", () => {
      const model = resolveDeploymentModel({ PI_DEFAULT_PROVIDER: id, [keyEnv]: "test-key" });
      expect(model).toMatchObject({ provider: id, model: defaultModel, key: "test-key" });
      expect(model.configured).toBe(true);
      expect(resolveDeploymentModel({ PI_DEFAULT_PROVIDER: id }).configured).toBe(false);
    });
  }

  if (definition.signIn) {
    it("offers sign-in only where the model registry has it", () => {
      expect(loadProviderOAuth(id)).toBeDefined();
    });
  }

  if (definition.keyCheck) {
    const check = definition.keyCheck;
    const rejection = rejections[id as KeyCheckedProvider];
    const verify = (answer: () => Promise<Response>) => {
      const sent: Request[] = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        sent.push(new Request(url, init));
        return answer();
      }) as typeof fetch;
      return {
        sent,
        result: verifyCatalogProviderApiKey({ provider: id, apiKey: " test-key " }, fetchImpl),
      };
    };

    it("checks keys on a host the catalog sends this provider's requests to", () => {
      expect(new URL(check.url).protocol).toBe("https:");
      expect([...catalogHosts(id)]).toContain(new URL(check.url).host);
    });

    it("refuses a key the provider rejects, sending it only to its own endpoint", async () => {
      const { sent, result } = verify(async () => rejection());
      await expect(result).rejects.toBeInstanceOf(ConnectionSetupError);
      expect(sent.map((request) => request.url)).toEqual([check.url]);
      expect([...sent[0]!.headers.values()].some((value) => value.includes("test-key"))).toBe(true);
    });

    it("accepts a key the provider answers for, and one it cannot reach", async () => {
      await expect(verify(async () => new Response("{}")).result).resolves.toBeUndefined();
      await expect(
        verify(async () => new Response("{}", { status: 500 })).result,
      ).resolves.toBeUndefined();
      await expect(
        verify(async () => {
          throw new TypeError("network down");
        }).result,
      ).resolves.toBeUndefined();
    });
  }
});

describe("single-account providers", () => {
  it("keeps Antigravity to one Google account per server", async () => {
    const { isSingleAccountModelProvider } = await import("./model-provider-registry.js");
    expect(isSingleAccountModelProvider("antigravity-cli")).toBe(true);
    expect(isSingleAccountModelProvider("openai-codex")).toBe(false);
    expect(isSingleAccountModelProvider("anthropic")).toBe(false);
  });
});
