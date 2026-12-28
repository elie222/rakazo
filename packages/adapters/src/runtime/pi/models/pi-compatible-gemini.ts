import type { Api, Model, Provider, StreamOptions } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { ConnectionSetupError, trimTrailingSlashes } from "@rakazo/contracts";
import { applyPiModelCompatibility } from "./pi-model-compat.js";

/** Pi expects the version in the base URL. Keep gateway prefixes and explicit versions. */
export function geminiBaseUrl(baseUrl: string): string {
  return trimTrailingSlashes(baseUrl).replace(/\/v1$/, "/v1beta");
}

let google: Provider | undefined;

/** Reuse Pi's Google streams with the same thinking fixes as the built-in models. */
export function geminiApi(): Provider {
  if (google) return google;
  const models = createModels();
  models.setProvider(googleProvider());
  google = applyPiModelCompatibility(models).getProvider("google");
  if (!google) throw new Error("Missing Pi Google provider");
  return google;
}

export function compatibleGeminiModel(id: string) {
  const name = id.replace(/^models\//, "");
  return geminiApi()
    .getModels()
    .find((model) => model.id === name);
}

export function geminiFetch(
  send: typeof fetch,
  model: Model<Api>,
  onResponse: StreamOptions["onResponse"],
): typeof fetch {
  return async (input, init) => {
    // The SDK embeds an untrusted model id in the URL. Only send credentials on the expected route.
    const id = encodeURI(model.id.replace(/^models\//, ""));
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${model.baseUrl}/models/${id}:streamGenerateContent?alt=sse`)
      throw new ConnectionSetupError("Invalid Gemini model endpoint");
    const response = await send(input, init);
    // Pi reports only failed Google requests to onResponse.
    if (response.ok)
      await onResponse?.(
        {
          status: response.status,
          headers: Object.fromEntries(response.headers),
        },
        model,
      );
    return response;
  };
}

export type GeminiListedModel = {
  name?: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
  supportedInputModalities?: string[];
  thinking?: boolean;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
};

export function geminiModelsPage(
  models: GeminiListedModel[] | undefined,
  containsSecret: (name: string, match: "exact") => boolean,
) {
  if (!Array.isArray(models)) return {};
  const data = models.flatMap((model) => {
    const methods = model?.supportedGenerationMethods;
    if (
      Array.isArray(methods) &&
      !methods.includes("generateContent") &&
      !methods.includes("streamGenerateContent")
    )
      return [];
    const id = typeof model?.name === "string" ? model.name.replace(/^models\//, "").trim() : "";
    // A routing header such as "gemini" can be part of a legitimate id.
    if (!id || containsSecret(id, "exact")) return [];
    return [
      {
        id,
        display_name: model.displayName,
        max_input_tokens: model.inputTokenLimit,
        max_output_tokens: model.outputTokenLimit,
        input_modalities: Array.isArray(model.supportedInputModalities)
          ? model.supportedInputModalities.map((type) =>
              typeof type === "string" ? type.toLowerCase() : type,
            )
          : undefined,
        capabilities: { thinking: { supported: model.thinking } },
      },
    ];
  });
  return { data };
}
