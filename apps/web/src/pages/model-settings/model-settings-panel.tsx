import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelCredential, ModelSettings, ModelTestResult } from "@rakazo/contracts";
import {
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_MODEL_MAX_TOKENS,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import type { ModelSettingsFields as Fields } from "@rakazo/core";
import {
  modelCapabilitiesConfigurable,
  modelHasOwnSettings,
  modelSettingsDefaults,
  modelSettingsForm,
} from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { modelProtocolOverrides, modelTestMessage } from "@rakazo/i18n/model-provider";
import { responseTimeoutLabel } from "@rakazo/i18n/models/response-timeout";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import {
  Button,
  Field,
  FieldLabel,
  FormActions,
  ModelSettingsFields,
  OptionSelect,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Notice } from "../../components/Notice";
import type { ModelCatalogEntry } from "../../lib/models/model-auth";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { ResponseTimeoutSelect } from "./response-timeout-select";

/** One model's own settings on the connection that runs it. */
export function ModelSettingsPanel({
  credential,
  modelId,
  entry,
  accountResponseTimeoutMinutes,
}: {
  credential: ModelCredential;
  modelId: string;
  entry: ModelCatalogEntry | undefined;
  /** The account's timeout; the model inherits the connection's first, then this. */
  accountResponseTimeoutMinutes: number | null;
}) {
  const { t } = useLingui();
  const responseTimeoutId = useId();
  const provider = credential.provider;
  const protocolId = useId();
  // Unedited fields follow what is saved, including after a save or reset.
  const [edited, setEdited] = useState<Partial<Fields>>();
  const { fields, thinkingLevels, request, dirty } = modelSettingsForm(
    credential,
    entry,
    modelId,
    edited,
  );
  const [error, setError] = useState<string | null>(null);
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const persist = useSave({
    failed: t`Could not save model settings`,
    save: async (settings: ModelSettings, rpc) => {
      await rpc.models.saveModelSettings({ credentialId: credential.id, modelId, settings });
      // Shown as saved even if reading the connections again fails.
      await writeSaved(queryClient, queries.models.credentials.queryKey(), (current = []) =>
        current.map((entry) =>
          entry.id === credential.id
            ? { ...entry, modelSettings: { ...entry.modelSettings, [modelId]: settings } }
            : entry,
        ),
      );
    },
    stale: [queries.models.credentials.key(), queries.models.list.key()],
    onSaved: () => {
      setEdited(undefined);
      toast.success(t`Saved`);
    },
  });
  // Rotating a key or a header value can leave the public credential unchanged.
  const { dataUpdatedAt: readAt } = useQuery({
    ...queries.models.credentials.queryOptions(),
    enabled: false,
  });
  const [confirmTest, setConfirmTest] = useState<number>();
  const [tested, setTested] = useState<{ readAt: number; result: ModelTestResult }>();
  const result = tested?.readAt === readAt ? tested.result : undefined;
  const check = useSave({
    save: (_, rpc) => rpc.models.testCompatibleModel({ credentialId: credential.id, modelId }),
    onSaved: (result) => setTested({ readAt, result }),
    failed: t`Could not test model`,
  });
  const pending = persist.pending || check.pending;
  const canTest = provider === OPENAI_COMPATIBLE_PROVIDER_ID && !dirty;
  const runs = credential.modelDefaults?.[modelId];
  const defaults = modelSettingsDefaults(provider, entry, runs);
  const capabilities = modelCapabilitiesConfigurable(provider, entry);
  const customized = modelHasOwnSettings(credential, modelId);

  const update = (patch: Partial<Fields>) => {
    setTested(undefined);
    setEdited((current) => ({ ...current, ...patch }));
    setError(null);
    persist.reset();
  };

  function run(settings: ModelSettings) {
    if (pending) return;
    setTested(undefined);
    setError(null);
    persist.run(settings);
  }

  function save() {
    if (request.status === "invalid") {
      persist.reset();
      setError(
        request.field === "contextWindow"
          ? t`Enter a whole number from 1 to ${MAX_MODEL_CONTEXT_WINDOW} for the context limit.`
          : request.field === "maxTokens"
            ? t`Enter a whole number from 1 to ${MAX_MODEL_MAX_TOKENS} for maximum output tokens.`
            : request.field === "outputRoom"
              ? t`Maximum output tokens must be below the context limit.`
              : t`Enter a whole number from 1 to 1000 for the image limit.`,
      );
      return;
    }
    run(request.settings);
  }

  return (
    <>
      {error ? (
        <Notice tone="error" className="mb-4">
          {error}
        </Notice>
      ) : null}
      <ModelSettingsFields
        disabled={pending}
        contextWindow={fields.contextWindow}
        onContextWindowChange={(contextWindow) => update({ contextWindow })}
        contextWindowLabel={t`Context limit`}
        contextWindowPlaceholder={defaults.contextWindow?.toString()}
        maxTokens={fields.maxTokens}
        onMaxTokensChange={(maxTokens) => update({ maxTokens })}
        maxTokensLabel={t`Maximum output tokens`}
        maxTokensPlaceholder={defaults.maxTokens?.toString()}
        responseTimeout={
          <Field orientation="horizontal" className="mt-3">
            <FieldLabel htmlFor={responseTimeoutId}>{responseTimeoutLabel()}</FieldLabel>
            <ResponseTimeoutSelect
              id={responseTimeoutId}
              value={fields.responseTimeoutMinutes ? Number(fields.responseTimeoutMinutes) : null}
              inherited={credential.responseTimeoutMinutes ?? accountResponseTimeoutMinutes}
              onChange={(minutes) => update({ responseTimeoutMinutes: minutes?.toString() ?? "" })}
              disabled={pending}
            />
          </Field>
        }
        capabilities={capabilities}
        images={fields.images}
        onImagesChange={(images) => update({ images })}
        imagesLabel={t`Supports images`}
        maxImagesPerPrompt={fields.maxImagesPerPrompt}
        onMaxImagesPerPromptChange={(maxImagesPerPrompt) => update({ maxImagesPerPrompt })}
        maxImagesLabel={t`Maximum images per request`}
        thinkingLevel={fields.thinkingLevel}
        thinkingLevels={thinkingLevels.map((level) => ({
          value: level,
          label: thinkingLevelLabel(level),
        }))}
        onThinkingLevelChange={(thinkingLevel) => update({ thinkingLevel })}
        thinkingLabel={t`Thinking`}
      />
      {provider === OPENAI_COMPATIBLE_PROVIDER_ID ? (
        <Field orientation="horizontal" className="mt-3 flex-wrap text-body text-muted-foreground">
          <FieldLabel htmlFor={protocolId}>
            <Trans>Protocol</Trans>
          </FieldLabel>
          <OptionSelect
            id={protocolId}
            className="w-64 max-w-full text-foreground"
            disabled={pending}
            value={fields.apiProtocol ?? ""}
            options={modelProtocolOverrides(credential.apiProtocol).map(({ key, label }) => ({
              value: key,
              label,
            }))}
            onValueChange={(value) => update({ apiProtocol: value || undefined })}
          />
        </Field>
      ) : null}
      {canTest && result ? (
        <Notice tone={result === "tool" ? "success" : "warning"} className="mt-4">
          {modelTestMessage(result)}
        </Notice>
      ) : null}
      {dirty || customized || canTest ? (
        <FormActions
          className="mt-4"
          destructive={
            customized ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                disabled={pending}
                onClick={() => run({})}
              >
                <Trans>Reset to defaults</Trans>
              </Button>
            ) : null
          }
        >
          {canTest ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => setConfirmTest(readAt)}
            >
              {check.pending ? <Trans>Testing…</Trans> : <Trans>Test model</Trans>}
            </Button>
          ) : null}
          {dirty ? (
            <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={save}>
              {persist.pending ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
            </Button>
          ) : null}
        </FormActions>
      ) : null}
      {confirmTest === readAt ? (
        <ConfirmDialog
          variant="default"
          title={t`Test model?`}
          description={t`Send a sample request to the saved model. Your provider may charge for it. No tools will run.`}
          confirmLabel={t`Test model`}
          confirmDisabled={pending || !canTest}
          onCancel={() => setConfirmTest(undefined)}
          onConfirm={() => {
            setConfirmTest(undefined);
            setTested(undefined);
            check.run();
          }}
        />
      ) : null}
    </>
  );
}
