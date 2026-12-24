import { Trans, useLingui } from "@lingui/react/macro";
import type { DeploymentModelSettings as Settings } from "@rakazo/contracts";
import { sameCompatibleModelEndpoint } from "@rakazo/core";
import {
  Button,
  Field,
  FieldGroup,
  FieldLabel,
  FormActions,
  Input,
  OptionSelect,
  SectionHeading,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Notice } from "../../components/Notice";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ModelApiKeyAdvice } from "./ModelApiKeyAdvice";

type Draft = { baseUrl: string; provider: string; modelId: string; apiKey: string };

function draftFrom(settings: Settings): Draft {
  return {
    baseUrl: settings.baseUrl ?? "",
    provider: settings.provider ?? "",
    modelId: settings.modelId ?? "",
    apiKey: "",
  };
}

/**
 * An admin's choice of the model members without their own run on, and the key that pays for
 * it. "Default" goes back to the server's own. The key never comes back from the server.
 */
export function DeploymentModelSettings() {
  const { t } = useLingui();
  const providerId = useId();
  const urlId = useId();
  const keyId = useId();
  const modelId = useId();
  const queries = useSpaceQueries();
  const read = useQuery(queries.models.deployment.get.queryOptions());
  const settings = read.data;
  // Null until edited, so what the server holds shows until then.
  const [edited, setEdited] = useState<Draft | null>(null);
  const save = useSave({
    sensitive: true,
    failed: t`Could not save model settings`,
    save: (next: Draft, client) =>
      client.models.deployment.update(
        next.provider
          ? {
              provider: next.provider,
              ...(next.baseUrl ? { baseUrl: next.baseUrl } : {}),
              modelId: next.modelId,
              ...(next.apiKey.trim() ? { apiKey: next.apiKey.trim() } : {}),
            }
          : { provider: null },
      ),
    // What members run without their own model is part of every model read and of the account.
    stale: [queries.models.key(), queries.me.key(), queries.cloudAccounts.key()],
    onSaved: () => {
      setEdited(null);
      toast.success(t`Saved`);
    },
  });

  if (!settings) {
    return read.error ? (
      <Notice tone="error" className="mb-8">
        {errorText(read.error, t`Could not load model settings`)}
      </Notice>
    ) : null;
  }
  // A key saved before the block stopped applying stays removable.
  if (settings.providers.length === 0 && !settings.keySaved) return null;
  const draft = edited ?? draftFrom(settings);
  const set = (patch: Partial<Draft>) => {
    setEdited({ ...draft, ...patch });
  };
  const provider = settings.providers.find((entry) => entry.id === draft.provider);
  const keySaved =
    settings.keySaved &&
    draft.provider === settings.provider &&
    sameCompatibleModelEndpoint(draft.baseUrl, settings.baseUrl ?? "");
  // A key whose model no longer runs shows as Default, and saving that removes the key.
  const setAside = settings.keySaved && !settings.provider;
  return (
    <section className="mb-8" data-testid="deployment-model-settings">
      <SectionHeading className="mb-2.5">
        <Trans>Default model</Trans>
      </SectionHeading>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          save.run(draft);
        }}
      >
        {/* Edits made while a save is in flight would be replaced by what it saved. */}
        <fieldset className="contents" disabled={save.pending}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={providerId}>
                <Trans>Provider</Trans>
              </FieldLabel>
              <OptionSelect
                id={providerId}
                value={draft.provider}
                onValueChange={(next) =>
                  set({
                    provider: next,
                    baseUrl: next === settings.provider ? (settings.baseUrl ?? "") : "",
                    modelId:
                      next === settings.provider
                        ? (settings.modelId ?? "")
                        : (settings.providers.find((entry) => entry.id === next)?.models[0]?.id ??
                          ""),
                    apiKey: "",
                  })
                }
                options={[
                  { value: "", label: t`Default` },
                  ...settings.providers.map((entry) => ({ value: entry.id, label: entry.name })),
                ]}
              />
            </Field>
            {provider ? (
              <>
                {provider.customEndpoint && (
                  <Field>
                    <FieldLabel htmlFor={urlId}>
                      <Trans>Server URL</Trans>
                    </FieldLabel>
                    <Input
                      id={urlId}
                      type="url"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="https://gateway.example.com/v1"
                      required
                      value={draft.baseUrl}
                      onChange={(event) => set({ baseUrl: event.target.value, apiKey: "" })}
                    />
                  </Field>
                )}
                <Field>
                  <FieldLabel htmlFor={keyId}>
                    <Trans>API key</Trans>
                  </FieldLabel>
                  <Input
                    id={keyId}
                    aria-describedby={`${keyId}-advice`}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={draft.apiKey}
                    placeholder={
                      keySaved ? t`Saved` : provider.customEndpoint ? t`Optional` : undefined
                    }
                    required={!provider.customEndpoint && !keySaved}
                    onChange={(event) => set({ apiKey: event.target.value })}
                  />
                  <ModelApiKeyAdvice
                    id={`${keyId}-advice`}
                    show={(!provider.customEndpoint && !keySaved) || Boolean(draft.apiKey.trim())}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={modelId}>
                    {provider.customEndpoint ? <Trans>Model ID</Trans> : <Trans>Model</Trans>}
                  </FieldLabel>
                  {provider.customEndpoint ? (
                    <Input
                      id={modelId}
                      required
                      value={draft.modelId}
                      onChange={(event) => set({ modelId: event.target.value })}
                    />
                  ) : (
                    <OptionSelect
                      id={modelId}
                      value={draft.modelId || null}
                      required
                      onValueChange={(next) => set({ modelId: next })}
                      options={provider.models.map((model) => ({
                        value: model.id,
                        label: model.label,
                      }))}
                    />
                  )}
                </Field>
              </>
            ) : null}
          </FieldGroup>
        </fieldset>
        <FormActions>
          <Button type="submit" size="sm" disabled={save.pending || (!edited && !setAside)}>
            <Trans>Save</Trans>
          </Button>
        </FormActions>
      </form>
    </section>
  );
}
