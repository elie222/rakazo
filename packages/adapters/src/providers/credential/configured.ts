import type { VaultProvider } from "../../credential-providers/vault-provider.js";
import { onePasswordProvider } from "./1password/provider.js";

const providers = [onePasswordProvider()];

export function vaultProvider(id: string): VaultProvider | undefined {
  return providers.find((provider) => provider.id === id);
}
