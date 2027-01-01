import { ph } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { daysUntilSignInExpiry } from "@rakazo/core";
import { cliSelfHostSetupAdvice } from "@rakazo/i18n/model-provider";
import {
  Button,
  Disclosure,
  Field,
  FieldLabel,
  FormActions,
  Input,
  Label,
  OptionSelect,
  Spinner,
  Switch,
} from "@rakazo/ui-web";
import { Check, Copy } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { SubscriptionSignInSteps } from "../../components/models/SubscriptionSignInSteps";
import { Notice } from "../../components/Notice";
import { useCopyText } from "../../lib/copy-text";
import { CompatibleKeyField } from "./compatible-key-field";
import { ModelApiKeyAdvice } from "./ModelApiKeyAdvice";

import type { ModelSettingsState } from "./use-model-settings";

export function ConnectionControls({
  acceptsKey,
  accountId,
  apiKey,
  beginSelectedSubscriptionSignIn,
  busy,
  cancelOAuthAttempt,
  routingReady,
  codeCopied,
  connectKey,
  copyOAuthCode,
  reportSignInStep,
  credential,
  gatewayId,
  projectId,
  region,
  needsRouting,
  needsGateway,
  needsProject,
  modelId,
  modelsForProvider,
  setModelId,
  setThinkingLevel,
  isCli,
  cliModels,
  cliProbing,
  cliProbeError,
  probeCli,
  isOpenAiCompatible,
  oauth,
  oauthPending,
  pasteCode,
  pending,
  selected,
  selectionRevisionRef,
  setAccountId,
  setGatewayId,
  setProjectId,
  setRegion,
  setPasteCode,
  setZeroDataRetention,
  setDaybreak,
  submitOAuthCode,
  submittingCode,
  subscriptionSignIn,
  updateApiKey,
  zeroDataRetention,
  daybreak,
}: Pick<
  ModelSettingsState,
  | "acceptsKey"
  | "accountId"
  | "apiKey"
  | "beginSelectedSubscriptionSignIn"
  | "busy"
  | "cancelOAuthAttempt"
  | "routingReady"
  | "codeCopied"
  | "connectKey"
  | "copyOAuthCode"
  | "reportSignInStep"
  | "credential"
  | "gatewayId"
  | "projectId"
  | "region"
  | "needsRouting"
  | "needsGateway"
  | "needsProject"
  | "modelId"
  | "modelsForProvider"
  | "setModelId"
  | "setThinkingLevel"
  | "isCli"
  | "cliModels"
  | "cliProbing"
  | "cliProbeError"
  | "probeCli"
  | "isOpenAiCompatible"
  | "oauth"
  | "oauthPending"
  | "pasteCode"
  | "pending"
  | "selected"
  | "selectionRevisionRef"
  | "setAccountId"
  | "setGatewayId"
  | "setProjectId"
  | "setRegion"
  | "setPasteCode"
  | "setZeroDataRetention"
  | "setDaybreak"
  | "submitOAuthCode"
  | "submittingCode"
  | "subscriptionSignIn"
  | "updateApiKey"
  | "zeroDataRetention"
  | "daybreak"
>) {
  const { t } = useLingui();
  const adviceId = useId();
  const [commandCopied, copyCommand] = useCopyText();
  // Signed in with a subscription, a key is an alternative, so it stays folded until asked for.
  const [keyShownFor, setKeyShownFor] = useState<string | null>(null);
  const keyFolded =
    subscriptionSignIn &&
    credential?.authKind === "oauth" &&
    keyShownFor !== (selected?.provider ?? null);
  // Opening the fold swaps the summary for the form, so focus moves to the key field.
  useEffect(() => {
    if (keyShownFor) document.getElementById("model-api-key")?.focus();
  }, [keyShownFor]);
  const expiringDays =
    credential?.signInExpiresAt && !credential.reconnectRequired
      ? daysUntilSignInExpiry(credential.signInExpiresAt)
      : null;
  const calmRenew =
    credential?.authKind === "oauth" && !credential.reconnectRequired && expiringDays === null;
  return !isOpenAiCompatible ? (
    <>
      {subscriptionSignIn ? (
        <div className="mt-5 first:mt-0">
          {expiringDays !== null && !oauth ? (
            <Notice tone="warning" className="mb-3">
              {expiringDays <= 0
                ? t`Your sign-in ends today.`
                : expiringDays === 1
                  ? t`Your sign-in ends tomorrow.`
                  : t`Your sign-in ends in ${ph({ days: expiringDays })} days.`}
            </Notice>
          ) : null}
          <SubscriptionSignInSteps
            oauth={oauth}
            setup={
              credential?.authKind === "oauth" && !oauth && !credential.reconnectRequired
                ? undefined
                : selected?.signInSetup
            }
            startLabel={
              credential?.authKind === "oauth" ? (
                <Trans>Sign in again</Trans>
              ) : (
                (selected?.oauthLabel ?? t`Sign in`)
              )
            }
            startVariant={calmRenew ? "secondary" : undefined}
            startSize={calmRenew ? "sm" : undefined}
            starting={oauthPending}
            disabled={busy}
            onStart={() => beginSelectedSubscriptionSignIn()}
            onRestart={() => {
              cancelOAuthAttempt("replaced");
              beginSelectedSubscriptionSignIn();
            }}
            codeCopied={codeCopied}
            onCopyCode={copyOAuthCode}
            pasteCode={pasteCode}
            submittingCode={submittingCode}
            onPasteCodeChange={setPasteCode}
            onSubmitCode={() => void submitOAuthCode()}
            onPageOpened={() => reportSignInStep("page_opened")}
            endAligned
          />
        </div>
      ) : null}

      {credential?.authKind === "oauth" && (credential.daybreakControl || credential.daybreak) ? (
        <div className="mt-5 first:mt-0 flex items-center justify-between gap-3">
          <Label htmlFor="model-daybreak" className="text-body font-normal">
            <Trans>Daybreak</Trans>
          </Label>
          <Switch
            id="model-daybreak"
            checked={daybreak}
            disabled={busy}
            onCheckedChange={setDaybreak}
          />
        </div>
      ) : null}

      {acceptsKey && keyFolded ? (
        // Only the summary shows here; opening it swaps in the key form below.
        <Disclosure
          className="mt-5 text-body-sm leading-[1.5] text-muted-foreground"
          open={false}
          onOpenChange={() => setKeyShownFor(selected?.provider ?? null)}
          summary={<Trans>Or paste an API key</Trans>}
        >
          {null}
        </Disclosure>
      ) : acceptsKey ? (
        <div className="mt-5 first:mt-0">
          {needsRouting ? (
            <>
              <Field>
                <FieldLabel
                  htmlFor="model-account-id"
                  className="font-normal text-muted-foreground"
                >
                  {needsProject ? <Trans>Project ID</Trans> : <Trans>Account ID</Trans>}
                </FieldLabel>
                <Input
                  id="model-account-id"
                  value={needsProject ? projectId : accountId}
                  onChange={(event) =>
                    (needsProject ? setProjectId : setAccountId)(event.target.value)
                  }
                  autoComplete="off"
                  spellCheck={false}
                  size="lg"
                />
              </Field>
              {needsGateway || needsProject ? (
                <Field className="mt-4">
                  <FieldLabel
                    htmlFor="model-gateway-id"
                    className="font-normal text-muted-foreground"
                  >
                    {needsProject ? <Trans>Region</Trans> : <Trans>Gateway ID</Trans>}
                  </FieldLabel>
                  <Input
                    id="model-gateway-id"
                    value={needsProject ? region : gatewayId}
                    onChange={(event) =>
                      (needsProject ? setRegion : setGatewayId)(event.target.value)
                    }
                    autoComplete="off"
                    spellCheck={false}
                    size="lg"
                  />
                </Field>
              ) : null}
            </>
          ) : null}
          {acceptsKey ? (
            <Field className={needsRouting ? "mt-4" : undefined}>
              <FieldLabel htmlFor="model-api-key" className="font-normal text-muted-foreground">
                {credential?.hasKey ? (
                  <Trans>Replace API key</Trans>
                ) : subscriptionSignIn ? (
                  <Trans>Or paste an API key</Trans>
                ) : (
                  <Trans>API key</Trans>
                )}
              </FieldLabel>
              <Input
                id="model-api-key"
                aria-describedby={adviceId}
                value={apiKey}
                onChange={(event) => updateApiKey(event.target.value)}
                placeholder={
                  credential?.hasKey
                    ? t`Paste a replacement key`
                    : (selected?.keyPlaceholder ?? "sk-…")
                }
                type="password"
                autoComplete="new-password"
                size="lg"
              />
              <ModelApiKeyAdvice
                id={adviceId}
                show={!subscriptionSignIn || Boolean(apiKey.trim())}
              />
            </Field>
          ) : null}
          {!credential && acceptsKey && modelsForProvider.length ? (
            <Field className="mt-4">
              <FieldLabel htmlFor="connection-model" className="font-normal text-muted-foreground">
                <Trans>Model</Trans>
              </FieldLabel>
              <OptionSelect
                id="connection-model"
                aria-label={t`Model`}
                options={modelsForProvider.map((entry) => ({
                  value: entry.id,
                  label: entry.label,
                }))}
                value={modelId}
                onValueChange={(value) => {
                  selectionRevisionRef.current += 1;
                  setModelId(value);
                  setThinkingLevel(null);
                }}
                disabled={busy}
                size="lg"
              />
            </Field>
          ) : null}
          {selected?.dataRetentionControl ? (
            <div className="mt-4 flex items-center justify-between gap-3">
              <Label htmlFor="model-zero-data-retention" className="text-body font-normal">
                <Trans>Zero data retention</Trans>
              </Label>
              <Switch
                id="model-zero-data-retention"
                checked={zeroDataRetention}
                disabled={busy}
                onCheckedChange={setZeroDataRetention}
              />
            </div>
          ) : null}
          <FormActions className="mt-3">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy || !routingReady || apiKey.trim().length < 8}
              onClick={() => void connectKey()}
            >
              {pending === "connect" ? (
                <Trans>Saving…</Trans>
              ) : credential?.hasKey ? (
                <Trans>Replace API key</Trans>
              ) : (
                <Trans>Connect API key</Trans>
              )}
            </Button>
          </FormActions>
        </div>
      ) : null}

      {isCli ? (
        <div className="mt-5 first:mt-0 space-y-4">
          {cliProbeError ? <Notice tone="error">{cliProbeError}</Notice> : null}
          {cliProbeError && selected?.cliSetup?.signInCommand ? (
            <div className="space-y-2">
              <p className="text-body-sm text-muted-foreground">{cliSelfHostSetupAdvice()}</p>
              <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                <code className="min-w-0 flex-1 overflow-x-auto text-body-sm text-foreground">
                  {selected.cliSetup.signInCommand}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t`Copy command`}
                  onClick={() => void copyCommand(selected.cliSetup!.signInCommand)}
                >
                  {commandCopied ? <Check className="size-4" /> : <Copy className="size-4" />}
                </Button>
              </div>
            </div>
          ) : null}
          {cliProbing && cliModels.length === 0 ? (
            <div className="flex items-center gap-2 text-body-sm text-muted-foreground">
              <Spinner />
              <Trans>Checking local CLI…</Trans>
            </div>
          ) : null}
          {!credential && cliModels.length > 0 ? (
            <Field>
              <FieldLabel htmlFor="connection-model" className="font-normal text-muted-foreground">
                <Trans>Model</Trans>
              </FieldLabel>
              <OptionSelect
                id="connection-model"
                aria-label={t`Model`}
                options={cliModels.map((entry) => ({
                  value: entry.id,
                  label: entry.label,
                }))}
                value={modelId}
                onValueChange={(value) => {
                  selectionRevisionRef.current += 1;
                  setModelId(value);
                  setThinkingLevel(null);
                }}
                disabled={busy || cliProbing}
                size="lg"
              />
            </Field>
          ) : null}
          {cliModels.length > 0 ? (
            <FormActions>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy || cliProbing}
                onClick={() => void probeCli()}
              >
                {cliProbing ? <Trans>Checking…</Trans> : <Trans>Refresh models</Trans>}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy || cliProbing || !modelId}
                onClick={() => void connectKey()}
              >
                {pending === "connect" ? (
                  <Trans>Saving…</Trans>
                ) : credential ? (
                  <Trans>Save</Trans>
                ) : (
                  <Trans>Connect</Trans>
                )}
              </Button>
            </FormActions>
          ) : !cliProbing ? (
            <FormActions>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void probeCli()}
              >
                <Trans>Verify</Trans>
              </Button>
            </FormActions>
          ) : null}
        </div>
      ) : null}

      {selected?.auth === "oauth" && !subscriptionSignIn ? (
        <p className="mt-5 text-body-sm leading-[1.5] text-muted-foreground first:mt-0">
          <Trans>
            This subscription sign-in is not available in Rakazo yet. Use a deployment credential or
            choose another provider.
          </Trans>
        </p>
      ) : null}
    </>
  ) : null;
}

export function CompatibleKeyInput({
  apiKey,
  credential,
  compatibleKeyRequired,
  updateApiKey,
}: Pick<ModelSettingsState, "apiKey" | "credential" | "compatibleKeyRequired" | "updateApiKey">) {
  const { t } = useLingui();
  const adviceId = useId();
  return (
    <div className="mt-5">
      <CompatibleKeyField
        keyRequired={compatibleKeyRequired}
        className="block text-body text-muted-foreground"
      >
        <Input
          aria-label={t`API key`}
          aria-describedby={adviceId}
          value={apiKey}
          onChange={(event) => updateApiKey(event.target.value)}
          required={compatibleKeyRequired}
          placeholder={
            credential?.hasKey
              ? t`Paste a replacement key`
              : compatibleKeyRequired
                ? undefined
                : t`Optional`
          }
          type="password"
          autoComplete="new-password"
          size="lg"
          className="mt-2 text-foreground"
        />
      </CompatibleKeyField>
      <ModelApiKeyAdvice id={adviceId} show={compatibleKeyRequired || Boolean(apiKey.trim())} />
    </div>
  );
}
