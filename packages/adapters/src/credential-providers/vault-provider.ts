import type { LoginField, ProviderCatalogItem } from "@rakazo/contracts";

/** A provider answer the client could not use. Its message never quotes the answer. */
export class CredentialProviderError extends Error {
  constructor(
    readonly reason:
      | "refused"
      | "unavailable"
      | "invalid"
      | "not_allowed"
      | "too_large"
      | "too_many_items",
  ) {
    super(`Credential provider ${reason}`);
    this.name = "CredentialProviderError";
  }
}

type VaultAccess = { token: string; vaultId: string };

export type VaultProvider = {
  id: string;
  label: string;
  connect(token: string): Promise<{ id: string; title: string }>;
  catalog(
    access: VaultAccess,
    previous: ProviderCatalogItem[],
    signal: AbortSignal,
  ): Promise<ProviderCatalogItem[]>;
  read(
    access: VaultAccess,
    request: { kind: "fill" | "code"; itemId: string; origin: string },
    signal: AbortSignal,
  ): Promise<{ fields: LoginField[] } | { code: string; validUntil: number }>;
};
