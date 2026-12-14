import { i18n } from "@lingui/core";
import { ph, t } from "@lingui/core/macro";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { organizationModelProviders, providerDisplayName } from "@rakazo/contracts";
import { popularModelProvidersFirst } from "@rakazo/core";

export function localizeModelEntry<
  T extends Pick<ModelCatalogEntry, "provider" | "subscriptionName" | "subscriptionNameId">,
>(entry: T): T {
  return entry.subscriptionName
    ? {
        ...entry,
        subscriptionName: /* lingui-extract-ignore */ i18n._({
          id: entry.subscriptionNameId ?? entry.subscriptionName,
          message: entry.subscriptionName,
        }),
      }
    : entry;
}

/** The providers an organization admin can add a shared model for, popular ones first. */
export function organizationProviderChoices(catalog: readonly ModelCatalogEntry[]) {
  return organizationModelProviders(
    popularModelProvidersFirst(
      [
        ...new Map(
          catalog
            .filter((entry) => !entry.cliRuntime && entry.auth !== "cli")
            .map((entry) => [entry.provider, entry]),
        ).values(),
      ].map((entry) => ({
        id: entry.provider,
        name: providerDisplayName(localizeModelEntry(entry)),
      })),
      (entry) => entry.id,
      (entry) => entry.name,
    ),
  );
}

export function modelApiKeyAdvice(): string {
  return i18n._({
    id: "Use a dedicated API key and set a spending limit with your provider if available.",
    message: "Use a dedicated API key and set a spending limit with your provider if available.",
  });
}

export function modelRefreshNotice(affectedNames: string[]) {
  return affectedNames.length
    ? t`Choose another model for ${ph({ names: affectedNames.join(", ") })}.`
    : t`Saved.`;
}

export function cliSelfHostSetupAdvice(): string {
  return i18n._({
    id: "Self-hosting setup: install the CLI on the computer running Rakazo, run this command to sign in, then select Verify.",
    message:
      "Self-hosting setup: install the CLI on the computer running Rakazo, run this command to sign in, then select Verify.",
  });
}
