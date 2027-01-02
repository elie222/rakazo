import { useLingui } from "@lingui/react/macro";
import type { BillingStatus, HeldCreditAmount } from "@rakazo/contracts";
import {
  DEFAULT_MONTHLY_CREDIT_AMOUNT,
  ModelCreditAmountSchema,
  ModelHeaderRowsSchema,
  modelHeadersInput,
  modelRoutingInput,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  OPENAI_COMPATIBLE_PROVIDER_NAME,
  offeredCreditAmounts,
  openAiCompatibleConnectReady,
  providerDisplayName,
} from "@rakazo/contracts";
import type { ModelProviderAuth } from "@rakazo/core";
import {
  connectionFormFields,
  MAIN_MODEL_PROVIDER_OPTIONS,
  modelOptionKey,
  pickCatalogModelId,
  popularModelProvidersFirst,
  recommendedModelIds,
} from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useMemo, useState } from "react";
import { useBilling } from "../../components/billing/SubscriptionGate";
import { useCopyText } from "../../lib/copy-text";
import type { ModelCatalogEntry } from "../../lib/models/model-auth";
import { useModelOAuthSignIn } from "../../lib/models/use-model-oauth-signin";
import { analyticsSurface } from "../../lib/platform/desktop";
import { useSave } from "../../lib/query/query";
import { rpc } from "../../lib/query/rpc";
import { useModelConnectionForm } from "../model-settings/use-model-connection-form";

/** The included-AI plan sits among the providers as the one choice that needs no account of its own. */
export const CREDITS_OPTION = "__rakazo_credits__";
/** Select value for a hosted compatible service; the rest of the value is its base URL. */
const ENDPOINT_PRESET_OPTION = "endpoint-preset:";

function needsCreditPlan(status: BillingStatus | null) {
  return status != null && !status.monthlyAmountCents && (status.balanceUsd ?? 0) <= 0;
}

function providerOptionValue(provider: string, auth?: ModelProviderAuth): string {
  return auth ? `${provider}:${auth}` : provider;
}

export type OnboardingModel = ReturnType<typeof useOnboardingModel>;

/**
 * The model step's connection form, sign-in, and provider choices. The page holds it for its
 * whole life because the bot step and signing out share its error.
 */
export function useOnboardingModel({
  catalog,
  billingEnabled,
  starterCredits,
  onConnected,
}: {
  catalog: ModelCatalogEntry[];
  billingEnabled: boolean;
  starterCredits: boolean;
  onConnected: () => void;
}) {
  const { t } = useLingui();
  const { status, spaceId } = useBilling();
  const [refreshed, setRefreshed] = useState<{
    previous: BillingStatus | null;
    current: BillingStatus;
  }>();
  const billing = refreshed?.previous === status ? refreshed.current : status;
  const [amount, setAmount] = useState<HeldCreditAmount>(DEFAULT_MONTHLY_CREDIT_AMOUNT);
  const needsPlan = !starterCredits && needsCreditPlan(billing);
  const offerCredits =
    starterCredits ||
    (billingEnabled &&
      (!billing ||
        (billing.canManage &&
          (needsPlan ? billing.creditPurchasesEnabled : (billing.balanceUsd ?? 0) > 0))));
  const [providerAuth, setProviderAuth] = useState<ModelProviderAuth | undefined>();
  const [credits, setCredits] = useState(false);
  const [manualModelId, setManualModelId] = useState(false);
  const form = useModelConnectionForm({
    rpc,
    catalog,
    // Stay in manual entry across re-probes so a typed id that matches a
    // discovered model cannot yank the freeform field back to the Select.
    onModelsFound: (models, typedModelId) =>
      setManualModelId(
        (wasManual) => wasManual || (Boolean(typedModelId) && !models.includes(typedModelId)),
      ),
  });
  const {
    accountId,
    apiKey,
    apiProtocol,
    baseUrl,
    connectionErrorText,
    compatibleKeyRequired,
    endpointPreset,
    routingReady,
    gatewayId,
    projectId,
    region,
    headerRows,
    isOpenAiCompatible,
    modelId,
    modelsForProvider,
    openConnection,
    provider,
    selected,
    setError,
    setProvider,
  } = form;
  const [codeCopied, copyText] = useCopyText();

  const signIn = useModelOAuthSignIn({
    onClearError: () => setError(null),
    onError: setError,
    onFinished: async () => {
      onConnected();
    },
  });
  const { oauthPending, cancelOAuthAttempt, startSubscriptionSignIn } = signIn;
  const copyOAuthCode = (code: string) => {
    const loginId = signIn.oauth?.loginId;
    void copyText(code).then((copied) => {
      if (copied) signIn.reportSignInStep("code_copied", loginId);
    });
  };

  const providers = useMemo(() => {
    const seen = new Map<string, ModelCatalogEntry>();
    for (const entry of catalog) {
      if (entry.auth === "cli") continue;
      if (!seen.has(entry.provider)) seen.set(entry.provider, entry);
    }
    return popularModelProvidersFirst(
      [...seen.values()],
      (entry) => entry.provider,
      (entry) =>
        entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID
          ? OPENAI_COMPATIBLE_PROVIDER_NAME
          : (entry.providerName ?? entry.provider),
    );
  }, [catalog]);

  const subscriptionSignIn = selected?.signIn !== undefined && providerAuth !== "key";
  const acceptsKey = selected?.auth !== "oauth" && providerAuth !== "sign-in";

  const signInLabel =
    selected?.signIn !== "auth-url" && (providerAuth === "sign-in" || provider === "openai-codex")
      ? selected?.signInSetup
        ? t`Get code`
        : t`Try again`
      : (selected?.oauthLabel ?? t`Sign in`);
  const openAiCompatibleReady = openAiCompatibleConnectReady({
    apiKey,
    baseUrl,
    modelId:
      headerRows !== null && !ModelHeaderRowsSchema.safeParse(headerRows).success ? "" : modelId,
    keyRequired: compatibleKeyRequired,
  });
  const connect = useSave({
    save: async (_input: undefined, client) => {
      if (isOpenAiCompatible) {
        await client.models.connect({
          provider,
          baseUrl: baseUrl.trim(),
          apiProtocol,
          headers: modelHeadersInput(headerRows),
          modelId: modelId.trim(),
          apiKey: apiKey.trim() || undefined,
          label: OPENAI_COMPATIBLE_PROVIDER_NAME,
          surface: analyticsSurface(),
        });
      } else if (apiKey) {
        await client.models.connect({
          provider,
          apiKey,
          ...modelRoutingInput(selected?.routingFields, {
            accountId,
            gatewayId,
            projectId,
            region,
          }),
          modelId,
          label: selected?.providerName ?? provider,
          surface: analyticsSurface(),
        });
      }
    },
    onSaved: onConnected,
    onFailed: (err) => setError(connectionErrorText(err, t`Could not save model`)),
    closesScreen: true,
  });
  const canSaveModel = Boolean(
    selected &&
      modelId.trim() &&
      !oauthPending &&
      !connect.pending &&
      routingReady &&
      (isOpenAiCompatible ? openAiCompatibleReady : acceptsKey && apiKey.trim()),
  );
  // Subscriptions and the common API providers first; every other provider follows by name.
  const providerOptions = useMemo(() => {
    const byId = new Map(providers.map((entry) => [entry.provider, entry]));
    const main = [
      ...MAIN_MODEL_PROVIDER_OPTIONS.filter((option) => byId.has(option.provider)).map((option) => {
        const entry = byId.get(option.provider);
        const signIn = option.auth !== "key" && entry?.signIn !== undefined;
        return {
          value: providerOptionValue(option.provider, option.auth),
          signIn,
          label:
            option.apiLabel ??
            (signIn && entry.signIn !== "auth-url" ? entry.oauthLabel : undefined) ??
            providerDisplayName(
              localizeModelEntry(entry ?? { provider: option.provider }),
              option.auth,
            ),
        };
      }),
      ...(offerCredits
        ? [
            {
              value: CREDITS_OPTION,
              signIn: false,
              label: t`Rakazo credits`,
            },
          ]
        : []),
    ];
    const rest = popularModelProvidersFirst(
      providers
        .filter(
          (entry) =>
            !MAIN_MODEL_PROVIDER_OPTIONS.some((option) => option.provider === entry.provider),
        )
        .flatMap((entry) => {
          const item = {
            value: entry.provider,
            label:
              entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID
                ? OPENAI_COMPATIBLE_PROVIDER_NAME
                : (entry.providerName ?? entry.provider),
          };
          return [
            item,
            ...(entry.endpointPresets ?? []).map((preset) => ({
              value: `${ENDPOINT_PRESET_OPTION}${preset.baseUrl}`,
              label: preset.name,
            })),
          ];
        }),
      (option) => option.value,
      (option) => option.label,
    );
    return { main, rest };
  }, [offerCredits, providers, t]);
  // Base UI Select.Value only resolves labels when Root gets `items`.
  const providerItems = useMemo(
    () => [...providerOptions.main, ...providerOptions.rest],
    [providerOptions],
  );
  const modelChoices = useMemo(
    () =>
      modelsForProvider.map((entry) => ({
        key: modelOptionKey(entry.provider, entry.id),
        label: entry.label,
        modelLabel: entry.label,
        provider: entry.provider,
        providerLabel: entry.providerName ?? entry.provider,
        modelId: entry.id,
        images: entry.images,
      })),
    [modelsForProvider],
  );
  const recommendedModels = useMemo(
    () => recommendedModelIds(catalog, provider).map((id) => modelOptionKey(provider, id)),
    [catalog, provider],
  );

  const providerValue = credits
    ? CREDITS_OPTION
    : endpointPreset
      ? `${ENDPOINT_PRESET_OPTION}${endpointPreset.baseUrl}`
      : provider
        ? providerOptionValue(provider, providerAuth)
        : null;

  function chooseProvider(value: string) {
    if (value === providerValue) return;
    if (value === CREDITS_OPTION) {
      cancelOAuthAttempt("replaced");
      setProvider("");
      setProviderAuth(undefined);
      setCredits(true);
      setError(null);
      return;
    }
    setCredits(false);
    if (value.startsWith(ENDPOINT_PRESET_OPTION))
      selectProvider(OPENAI_COMPATIBLE_PROVIDER_ID, value.slice(ENDPOINT_PRESET_OPTION.length));
    else selectProvider(value);
    // Let people compare subscriptions before starting a browser sign-in.
    const [id, auth] = value.split(":");
    const entry = catalog.find(
      (item) => item.provider === id && item.id === pickCatalogModelId(catalog, item.provider),
    );
    if (
      entry?.auth !== "cli" &&
      entry?.signIn === "device-code" &&
      auth === "sign-in" &&
      !entry.signInSetup
    )
      void startSubscriptionSignIn({
        provider: entry.provider,
        modelId: entry.id,
        label: entry.providerName ?? entry.provider,
      });
  }

  function selectProvider(option: string, presetBaseUrl?: string) {
    if (option === providerOptionValue(provider, providerAuth) && !presetBaseUrl && !endpointPreset)
      return;
    const [nextProvider = option, auth] = option.split(":") as [string, ModelProviderAuth?];
    cancelOAuthAttempt("replaced");
    setProviderAuth(auth);
    setManualModelId(false);
    const nextModelId =
      nextProvider === OPENAI_COMPATIBLE_PROVIDER_ID
        ? ""
        : pickCatalogModelId(catalog, nextProvider);
    openConnection(
      nextProvider,
      nextModelId,
      connectionFormFields({
        catalog,
        provider: nextProvider,
        modelId: nextModelId,
        presetBaseUrl,
      }),
      presetBaseUrl,
    );
  }

  function saveModel() {
    if (!canSaveModel) return;
    setError(null);
    connect.run(undefined);
  }

  const funding = useSave({
    spaceId,
    save: async (_input: undefined, scopedClient) => {
      const api = scopedClient.billing;
      await api.selectFunding({ funding: "credits", surface: analyticsSurface() });
      // Grants can arrive or expire while the picker is open. Only Subscribe may open checkout.
      const current = await api.status();
      if (needsPlan && needsCreditPlan(current) && current.creditPurchasesEnabled) {
        return api.purchaseCredits({
          amountCents: ModelCreditAmountSchema.parse(amount),
          monthly: true,
        });
      }
      return current;
    },
    onSaved: (result) => {
      if ("url" in result) window.location.assign(result.url);
      else if (result.funding === "credits" && (result.balanceUsd ?? 0) > 0)
        window.location.assign("/onboarding");
      else setRefreshed({ previous: status, current: result });
    },
    onFailed: () => setError(t`Could not open billing`),
  });

  function beginSelectedSubscriptionSignIn() {
    if (!selected?.id) return;
    void startSubscriptionSignIn({
      provider: selected.provider,
      modelId: selected.id,
      label: selected.providerName ?? selected.provider,
    });
  }

  return {
    ...form,
    ...signIn,
    codeCopied,
    copyOAuthCode,
    credits,
    manualModelId,
    setManualModelId,
    subscriptionSignIn,
    acceptsKey,
    signInLabel,
    endpointPreset,
    canSaveModel,
    providerOptions,
    providerItems,
    modelChoices,
    recommendedModels,
    providerValue,
    chooseProvider,
    saveModel,
    funding,
    needsPlan,
    creditAmounts: offeredCreditAmounts(billing),
    amount,
    setAmount,
    offerCredits,
    starterCredits,
    continueWithCredits: starterCredits ? onConnected : () => funding.run(undefined),
    beginSelectedSubscriptionSignIn,
  };
}
