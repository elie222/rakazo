import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelCredential, ModelSettings } from "@rakazo/contracts";
import { MAX_MODEL_CONTEXT_WINDOW, MAX_MODEL_MAX_TOKENS } from "@rakazo/contracts";
import type { ModelSettingsFields as Fields } from "@rakazo/core";
import {
  credentialModelSettings,
  modelCapabilitiesConfigurable,
  modelDefaultThinkingLevel,
  modelHasOwnSettings,
  modelSettingsDefaults,
  modelSettingsFields,
  modelSettingsRequest,
  modelSettingsThinkingLevels,
} from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { responseTimeoutLabel } from "@rakazo/i18n/models/response-timeout";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import { Button, Field, FieldLabel, FormActions, ModelSettingsFields, toast } from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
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
  const thinkingLevels = modelSettingsThinkingLevels(credential, entry, modelId);
  const own = credentialModelSettings(credential, modelId);
  const saved = modelSettingsFields(own, entry, {
    level: modelDefaultThinkingLevel(credential, modelId),
    levels: thinkingLevels,
  });
  // Unedited fields follow what is saved, including after a save or reset.
  const [edited, setEdited] = useState<Fields | null>(null);
  const fields = edited ?? saved;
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
      setEdited(null);
      toast.success(t`Saved`);
    },
  });
  const pending = persist.pending;
  const runs = credential.modelDefaults?.[modelId];
  const defaults = modelSettingsDefaults(provider, entry, runs);
  const capabilities = modelCapabilitiesConfigurable(provider, entry);
  const dirty = (Object.keys(fields) as (keyof Fields)[]).some((key) => fields[key] !== saved[key]);

  const customized = modelHasOwnSettings(credential, modelId);

  const update = (patch: Partial<Fields>) => {
    setEdited({ ...fields, ...patch });
    setError(null);
    persist.reset();
  };

  function run(settings: ModelSettings) {
    if (pending) return;
    setError(null);
    persist.run(settings);
  }

  function save() {
    const request = modelSettingsRequest({
      fields,
      provider,
      entry,
      runs,
      followedThinkingLevel: own.thinkingLevel ? undefined : saved.thinkingLevel,
    });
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
      {dirty || customized ? (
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
          {dirty ? (
            <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={save}>
              {pending ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
            </Button>
          ) : null}
        </FormActions>
      ) : null}
    </>
  );
}
