import { Trans, useLingui } from "@lingui/react/macro";
import {
  isUnlistedCompatibleModel,
  modelMark,
  modelOptionKey,
  parseModelOptionKey,
} from "@rakazo/core";
import {
  Button,
  Disclosure,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@rakazo/ui-web";
import { SparklesIcon } from "lucide-react";
import { useState } from "react";
import { CreditAmountSelect } from "../../components/billing/PlanControls";
import { FoundModelPicker } from "../../components/models/FoundModelPicker";
import { ModelHeadersEditor } from "../../components/models/ModelHeadersEditor";
import { ModelMarkIcon } from "../../components/models/ModelMarkIcon";
import { StarterCreditRecoveryButton } from "../../components/models/StarterCreditRecoveryButton";
import { SubscriptionSignInSteps } from "../../components/models/SubscriptionSignInSteps";
import { Notice } from "../../components/Notice";
import { CompatibleKeyField } from "../model-settings/compatible-key-field";
import { ModelApiKeyAdvice } from "../model-settings/ModelApiKeyAdvice";
import { ChatModelPicker } from "../shell/chat/chat-model-picker";
import type { OnboardingModel } from "./use-onboarding-model";
import { CREDITS_OPTION } from "./use-onboarding-model";

const CUSTOM_MODEL_OPTION = "__rakazo_custom_model__";

export function ModelStep({
  model,
  fieldId,
  onRetryCatalog,
  onSkipModel,
}: {
  model: OnboardingModel;
  fieldId: string;
  /** Set when the provider list failed to load. */
  onRetryCatalog?: () => void;
  onSkipModel?: () => void;
}) {
  const { t } = useLingui();
  const [showMoreProviders, setShowMoreProviders] = useState(false);
  const {
    acceptsKey,
    accountId,
    apiKey,
    cancelOAuthAttempt,
    canSaveModel,
    compatibleKeyRequired,
    chooseProvider,
    credits,
    starterCredits,
    continueWithCredits,
    endpointPreset,
    error,
    funding,
    needsPlan,
    creditAmounts,
    amount,
    setAmount,
    offerCredits,
    gatewayId,
    projectId,
    region,
    isOpenAiCompatible,
    modelId,
    modelChoices,
    needsGateway,
    needsProject,
    needsRouting,
    provider,
    providerItems,
    providerOptions,
    providerValue,
    recommendedModels,
    saveModel,
    selected,
    setAccountId,
    setGatewayId,
    setProjectId,
    setRegion,
    setModelId,
    setThinkingLevel,
    subscriptionSignIn,
    updateApiKey,
  } = model;

  const selectedInRest = Boolean(
    providerValue && providerOptions.rest.some((option) => option.value === providerValue),
  );
  const isAccount = (option: ProviderOption) => option.signIn || option.value === CREDITS_OPTION;
  const signInOptions = providerOptions.main.filter(isAccount);
  const keyOptions = providerOptions.main.filter((option) => !isAccount(option));
  const moreOpen = showMoreProviders || selectedInRest;
  const signIn = provider && subscriptionSignIn ? <SubscriptionSignIn model={model} /> : null;
  const mainSignIn =
    subscriptionSignIn && signInOptions.some((option) => option.value === providerValue);
  const feedback = error ? (
    <div className="mt-3">
      <p role="alert" className="text-body text-destructive">
        {error}
      </p>
      {starterCredits && !credits && provider && !model.oauthPending ? (
        <StarterCreditRecoveryButton onClick={continueWithCredits} />
      ) : null}
    </div>
  ) : null;

  return (
    <div>
      <h1 className="text-display font-medium text-foreground">
        <Trans>Connect a model</Trans>
      </h1>
      {starterCredits ? (
        <p className="mt-3 text-body text-muted-foreground">
          <Trans>
            Use your own AI account or API key. You can also try Rakazo with free starter credits,
            then connect your AI or buy more credits.
          </Trans>
        </p>
      ) : null}
      {onRetryCatalog ? (
        <Notice tone="error" className="mt-8">
          <Trans>Could not load models.</Trans>{" "}
          <Button type="button" variant="text" onClick={onRetryCatalog}>
            <Trans>Try again</Trans>
          </Button>
        </Notice>
      ) : null}
      <div className="mt-8 block text-body font-medium text-foreground">
        {providerOptions.main.length > 0 ? (
          <>
            <ProviderChoices
              options={signInOptions}
              value={providerValue}
              onChoose={chooseProvider}
            />
            {mainSignIn ? (
              <div className="font-normal">
                {signIn}
                {feedback}
              </div>
            ) : null}
            {signInOptions.length && keyOptions.length ? (
              <p className="mt-6 mb-2.5 text-muted-foreground">
                <Trans>Or use an API key</Trans>
              </p>
            ) : null}
            <ProviderChoices options={keyOptions} value={providerValue} onChoose={chooseProvider} />
          </>
        ) : null}
        {providerOptions.rest.length > 0 ? (
          moreOpen ? (
            <div className="mt-5">
              <span>
                <Trans>More providers</Trans>
              </span>
              <Select
                value={providerValue}
                onValueChange={(value) => {
                  if (typeof value !== "string" || !value) return;
                  chooseProvider(value);
                }}
                items={providerItems}
              >
                <SelectTrigger aria-label={t`Provider`} className="mt-2 w-full">
                  <SelectValue placeholder={t`Choose a provider`} />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {providerOptions.main.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                  {providerOptions.main.length && providerOptions.rest.length ? (
                    <SelectSeparator />
                  ) : null}
                  <SelectGroup>
                    {providerOptions.rest.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowMoreProviders(true)}
              className="mt-4 text-body font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <Trans>More providers</Trans>
            </button>
          )
        ) : null}
      </div>
      {provider ? (
        <>
          {isOpenAiCompatible && !endpointPreset ? (
            <CompatibleServerUrl model={model} fieldId={fieldId} />
          ) : null}
          {mainSignIn ? null : signIn}
          {needsRouting && acceptsKey ? (
            <div className="mt-4 grid gap-4">
              <label
                htmlFor={`${fieldId}-account-id`}
                className="block text-body font-medium text-foreground"
              >
                {needsProject ? <Trans>Project ID</Trans> : <Trans>Account ID</Trans>}
                <Input
                  id={`${fieldId}-account-id`}
                  value={needsProject ? projectId : accountId}
                  onChange={(event) =>
                    (needsProject ? setProjectId : setAccountId)(event.target.value)
                  }
                  autoComplete="off"
                  spellCheck={false}
                  className="mt-2"
                />
              </label>
              {needsGateway || needsProject ? (
                <label
                  htmlFor={`${fieldId}-gateway-id`}
                  className="block text-body font-medium text-foreground"
                >
                  {needsProject ? <Trans>Region</Trans> : <Trans>Gateway ID</Trans>}
                  <Input
                    id={`${fieldId}-gateway-id`}
                    value={needsProject ? region : gatewayId}
                    onChange={(event) =>
                      (needsProject ? setRegion : setGatewayId)(event.target.value)
                    }
                    autoComplete="off"
                    spellCheck={false}
                    className="mt-2"
                  />
                </label>
              ) : null}
            </div>
          ) : null}
          {acceptsKey ? (
            isOpenAiCompatible ? (
              <CompatibleKeyField
                className="mt-4 block text-body text-muted-foreground"
                keyRequired={compatibleKeyRequired}
              >
                <Input
                  aria-label={t`API key`}
                  aria-describedby={`${fieldId}-key-advice`}
                  value={apiKey}
                  onChange={(e) => updateApiKey(e.target.value)}
                  required={compatibleKeyRequired}
                  placeholder={compatibleKeyRequired ? undefined : t`Optional`}
                  type="password"
                  autoComplete="new-password"
                  className="mt-2"
                />
              </CompatibleKeyField>
            ) : (
              <label
                htmlFor={`${fieldId}-api-key`}
                className="mt-4 block text-body font-medium text-foreground"
              >
                {subscriptionSignIn ? <Trans>Or paste an API key</Trans> : <Trans>API key</Trans>}
                <Input
                  id={`${fieldId}-api-key`}
                  aria-describedby={`${fieldId}-key-advice`}
                  value={apiKey}
                  onChange={(e) => updateApiKey(e.target.value)}
                  placeholder={selected?.keyPlaceholder ?? "sk-…"}
                  type="password"
                  autoComplete="new-password"
                  className="mt-2"
                />
              </label>
            )
          ) : null}
          {acceptsKey ? (
            <ModelApiKeyAdvice
              id={`${fieldId}-key-advice`}
              show={
                Boolean(apiKey.trim()) ||
                (isOpenAiCompatible ? compatibleKeyRequired : !subscriptionSignIn)
              }
            />
          ) : null}
          {isOpenAiCompatible ? <CompatibleModelSelection model={model} /> : null}
          {!isOpenAiCompatible && acceptsKey && modelChoices.length ? (
            <div className="mt-6 rounded-xl border border-border px-3.5">
              <ChatModelPicker
                choices={modelChoices}
                recommended={recommendedModels}
                value={modelOptionKey(provider, selected?.id ?? modelId)}
                onChange={(key) => {
                  const next = parseModelOptionKey(key)?.modelId;
                  if (!next || next === modelId) return;
                  cancelOAuthAttempt("replaced");
                  setModelId(next);
                  setThinkingLevel(null);
                }}
              />
            </div>
          ) : null}
        </>
      ) : null}
      {credits && needsPlan ? (
        <div className="mt-6 space-y-3">
          <p className="text-body text-muted-foreground">
            <Trans>
              Your plan requires your own AI. Rakazo credits are billed immediately and your current
              plan won’t renew.
            </Trans>
          </p>
          <CreditAmountSelect monthly offered={creditAmounts} value={amount} onChange={setAmount} />
        </div>
      ) : null}
      {mainSignIn ? null : feedback}
      {/* A sign-in moves on by itself once it finishes. */}
      {subscriptionSignIn && !acceptsKey ? null : (
        <Button
          className="mt-6"
          disabled={funding.pending || (credits ? !offerCredits : !canSaveModel)}
          onClick={() => (credits ? continueWithCredits() : saveModel())}
        >
          {credits && needsPlan ? <Trans>Subscribe</Trans> : <Trans>Continue</Trans>}
        </Button>
      )}
      {onSkipModel ? (
        <Button type="button" variant="text" className="mt-6 ms-3" onClick={onSkipModel}>
          <Trans>Continue without a model</Trans>
        </Button>
      ) : null}
    </div>
  );
}

type ProviderOption = OnboardingModel["providerOptions"]["main"][number];

function ProviderChoices({
  options,
  value,
  onChoose,
}: {
  options: ProviderOption[];
  value: string | null;
  onChoose: (value: string) => void;
}) {
  return (
    <div className="grid gap-2.5 sm:grid-cols-2">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChoose(option.value)}
          className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-3 text-left text-body font-medium transition-colors ${
            value === option.value
              ? "border-foreground bg-foreground text-background"
              : "border-border bg-transparent text-foreground hover:bg-muted/60"
          }`}
        >
          {option.value === CREDITS_OPTION ? (
            <SparklesIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
          ) : (
            <ModelMarkIcon
              mark={modelMark({ provider: option.value.split(":")[0] ?? option.value })}
              className="h-4 w-4 shrink-0"
            />
          )}
          <span className="truncate">{option.label}</span>
        </button>
      ))}
    </div>
  );
}

function CompatibleServerUrl({ model, fieldId }: { model: OnboardingModel; fieldId: string }) {
  const { t } = useLingui();
  return (
    <label
      htmlFor={`${fieldId}-base-url`}
      className="mt-4 block text-body font-medium text-foreground"
    >
      <Trans>Server URL</Trans>
      <Input
        id={`${fieldId}-base-url`}
        value={model.baseUrl}
        onChange={(e) => model.updateBaseUrl(e.target.value)}
        aria-label={t`OpenAI-compatible server URL`}
        placeholder="http://127.0.0.1:8000/v1"
        autoComplete="off"
        className="mt-2"
      />
    </label>
  );
}

function CompatibleModelSelection({ model }: { model: OnboardingModel }) {
  const { t } = useLingui();
  const {
    endpointPreset,
    headerRows,
    manualModelId,
    modelId,
    discoverModels,
    probeError,
    probeLabels,
    probeModels,
    probing,
    resetOpenAiCompatibleProbe,
    setHeaderRows,
    setManualModelId,
    setModelId,
  } = model;

  return (
    <div className="mt-4 block text-body text-foreground">
      <div className="mt-4 block">
        <span className="font-medium">
          <Trans>Model</Trans>
        </span>
        {probeModels.length && !manualModelId ? (
          <FoundModelPicker
            models={probeModels}
            labels={probeLabels}
            value={modelId}
            onChange={(next) => {
              setManualModelId(next === CUSTOM_MODEL_OPTION);
              setModelId(next === CUSTOM_MODEL_OPTION ? "" : next);
            }}
            otherValue={CUSTOM_MODEL_OPTION}
          />
        ) : (
          <Input
            value={modelId}
            onChange={(e) => {
              setManualModelId(true);
              setModelId(e.target.value);
            }}
            aria-label={t`Model id`}
            placeholder="exact-model-id"
            className="mt-2"
          />
        )}
        {probeModels.length && manualModelId ? (
          <Button
            variant="link"
            size="xs"
            className="mt-2 px-0 text-muted-foreground"
            onClick={() => {
              setManualModelId(false);
              setModelId("");
            }}
          >
            <Trans>Use a found model</Trans>
          </Button>
        ) : null}
      </div>
      {isUnlistedCompatibleModel(modelId, probeModels) ? (
        <p className="mt-2 text-muted-foreground" role="status">
          <Trans>The server didn’t list this model.</Trans>
        </p>
      ) : null}
      {probing ? (
        <p className="mt-2 text-muted-foreground" role="status">
          <Trans>Finding…</Trans>
        </p>
      ) : null}
      {probeError ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p className="text-destructive" role="status">
            {probeError}
          </p>
          <Button type="button" variant="outline" size="xs" onClick={discoverModels}>
            <Trans>Try again</Trans>
          </Button>
        </div>
      ) : null}
      {endpointPreset ? null : (
        <Disclosure className="mt-4 text-body text-muted-foreground" summary={t`Advanced`}>
          <ModelHeadersEditor
            rows={headerRows}
            onChange={(rows) => {
              setHeaderRows(rows);
              resetOpenAiCompatibleProbe();
            }}
          />
        </Disclosure>
      )}
    </div>
  );
}

/** Signing in with a subscription: the start button, then the code or link to finish. */
function SubscriptionSignIn({ model }: { model: OnboardingModel }) {
  const {
    beginSelectedSubscriptionSignIn,
    cancelOAuthAttempt,
    codeCopied,
    copyOAuthCode,
    reportSignInStep,
    oauth,
    oauthPending,
    pasteCode,
    selected,
    setPasteCode,
    signInLabel,
    submitOAuthCode,
  } = model;

  return (
    <div className="mt-4">
      <SubscriptionSignInSteps
        oauth={oauth}
        setup={selected?.signInSetup}
        startLabel={signInLabel}
        starting={oauthPending}
        onStart={() => beginSelectedSubscriptionSignIn()}
        onRestart={() => {
          cancelOAuthAttempt("replaced");
          beginSelectedSubscriptionSignIn();
        }}
        codeCopied={codeCopied}
        onCopyCode={copyOAuthCode}
        pasteCode={pasteCode}
        onPasteCodeChange={setPasteCode}
        onSubmitCode={() => void submitOAuthCode()}
        onPageOpened={() => reportSignInStep("page_opened")}
      />
    </div>
  );
}
