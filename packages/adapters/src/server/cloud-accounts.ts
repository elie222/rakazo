import { modelProviderDefinition } from "../models/model-provider-registry.js";
import { DIGITALOCEAN_MODEL_PROVIDER_ID } from "../providers/model/digitalocean/digitalocean-model-provider.js";

/** A cloud whose one token runs the server's computers, default model and app integrations. */
export interface CloudAccountProvider {
  id: string;
  computerProvider: string;
  /** The computer provider's settings field the token fills. */
  computerField: string;
  modelProvider: string;
  integrationProvider: string;
  /** The integration provider's credential field the token fills. */
  integrationField: string;
  keyPlaceholder?: string;
}

const PROVIDERS: readonly Omit<CloudAccountProvider, "keyPlaceholder">[] = [
  {
    id: "digitalocean",
    computerProvider: "digitalocean",
    computerField: "token",
    modelProvider: DIGITALOCEAN_MODEL_PROVIDER_ID,
    integrationProvider: "digitalocean",
    integrationField: "token",
  },
];

export function cloudAccountProviders(): CloudAccountProvider[] {
  return PROVIDERS.map((provider) => ({
    ...provider,
    keyPlaceholder: modelProviderDefinition(provider.modelProvider)?.keyPlaceholder,
  }));
}
