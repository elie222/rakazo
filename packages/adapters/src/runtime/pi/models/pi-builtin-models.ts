import type { MutableModels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { registerDigitalOceanModelProvider } from "../../../providers/model/digitalocean/digitalocean-model-provider.js";

/** Pi's bundled providers plus the hosted providers Rakazo adds to them. */
export function piBuiltinModels(options?: Parameters<typeof builtinModels>[0]): MutableModels {
  return registerDigitalOceanModelProvider(builtinModels(options));
}
