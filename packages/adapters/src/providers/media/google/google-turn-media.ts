import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelBilling } from "@rakazo/adapter-kit";

export function supportsInlineMedia(
  model: Pick<Model<Api>, "api" | "provider" | "id">,
  billing: ModelBilling | undefined,
) {
  return (
    model.api === "google-generative-ai" &&
    model.provider === "google" &&
    billing === "api_key" &&
    /^gemini-(?:2\.5|3(?:\.\d+)?)-(?:flash|pro)(?:-|$)/.test(model.id)
  );
}
