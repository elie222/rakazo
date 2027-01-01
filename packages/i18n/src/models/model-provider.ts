import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import type {
  MediaModelsView,
  ModelApiProtocol,
  ModelCatalogEntry,
  ModelRoleView,
  ModelTestResult,
} from "@rakazo/contracts";
import { connectionProviderName, organizationModelProviders } from "@rakazo/contracts";
import { moreModelsSectionState, popularModelProvidersFirst } from "@rakazo/core";

import { modelRefreshMessage } from "../model-refresh.js";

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
        name: connectionProviderName(localizeModelEntry(entry)),
      })),
      (entry) => entry.id,
      (entry) => entry.name,
    ),
  );
}

export function modelTestMessage(result: ModelTestResult) {
  switch (result) {
    case "tool":
      return t`The model returned a valid tool call.`;
    case "reply":
      return t`The model replied without the expected tool call.`;
    case "auth":
      return t`The server denied access. Check the connection credentials.`;
    case "rejected":
      return t`The server returned an error. Check the model, thinking level and protocol or try again later.`;
    case "incomplete":
      return t`The server accepted the request but the reply was incomplete.`;
    case "unreachable":
      return t`Could not reach the model server.`;
    case "timeout":
      return t`The model test timed out.`;
  }
}

export function modelProtocolChoices() {
  return [
    { key: "chat-completions", label: t`Chat Completions` },
    { key: "responses", label: t`Responses` },
    { key: "anthropic-messages", label: t`Anthropic Messages` },
  ] as const;
}

export function modelProtocolOverrides(protocol: ModelApiProtocol = "chat-completions") {
  const choices = modelProtocolChoices();
  const defaultLabel = choices.find(({ key }) => key === protocol)?.label;
  return [
    { key: "" as const, label: defaultLabel ? t`Default (${defaultLabel})` : t`Default` },
    ...choices,
  ];
}

export function modelApiKeyAdvice(): string {
  return i18n._({
    id: "Use a dedicated API key and set a spending limit with your provider if available.",
    message: "Use a dedicated API key and set a spending limit with your provider if available.",
  });
}

export function modelRefreshNotice(affectedNames: string[]) {
  return i18n._(modelRefreshMessage(affectedNames));
}

export function cliSelfHostSetupAdvice(): string {
  return i18n._({
    id: "Self-hosting setup: install the CLI on the computer running Rakazo, run this command to sign in, then select Verify.",
    message:
      "Self-hosting setup: install the CLI on the computer running Rakazo, run this command to sign in, then select Verify.",
  });
}

export function moreModelsSection(
  mainRole: ModelRoleView | null | undefined,
  media: MediaModelsView | null | undefined,
) {
  const { mainSeesImages, roles, hasMoreModels } = moreModelsSectionState({
    mainRole,
    hasImageModels: Boolean(media?.image.options.length || media?.image.customConnections?.length),
    hasVideoModels: Boolean(media?.video.options.length),
  });
  const labels = { computer: t`Computer-use`, image: t`Image`, video: t`Video` };
  return {
    mainSeesImages,
    hasMoreModels,
    moreModelSummary: roles.map((role) => labels[role]).join(", "),
  };
}
