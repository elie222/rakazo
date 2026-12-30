import { useLingui } from "@lingui/react/macro";
import { useOrganizationModelDraft } from "@rakazo/chat-ui/organization-model";
import type { ModelApiProtocol, OrganizationModelConnectInput } from "@rakazo/contracts";
import {
  MAX_MODEL_CONNECTION_LABEL,
  MODEL_API_PROTOCOLS,
  ORGANIZATION_MODEL_API_KEY_MIN_LENGTH,
} from "@rakazo/contracts";
import { organizationProviderChoices } from "@rakazo/i18n/model-provider";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FormActions,
  Input,
  OptionSelect,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { FoundModelPicker } from "../../components/models/FoundModelPicker";
import { ModelHeadersEditor } from "../../components/models/ModelHeadersEditor";
import { Notice } from "../../components/Notice";
import { SettingsPageHeader } from "../../components/settings/SettingsPageHeader";
import { SettingsCard, SettingsGroup } from "../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { ModelApiKeyAdvice } from "../model-settings/ModelApiKeyAdvice";

type Change =
  | { kind: "remove"; id: string }
  | { kind: "create"; input: OrganizationModelConnectInput };

/** The organization's shared model keys, which its members can pick as a Space's main model. */
export function OrganizationModelsSettings({ onBack }: { onBack: () => void }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const procedures = queries.models.organizationConnections;
  const read = useQuery(procedures.available.queryOptions());
  const catalog = useQuery(queries.models.list.queryOptions());
  const field = useId();
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const rpc = useSpaceRpc();
  const {
    draft,
    compatible,
    input,
    shortKey,
    headerError,
    update,
    reset,
    probeModels,
    probeLabels,
    probing,
    probeError,
    discoverModels,
    showPicker,
    pickModel,
  } = useOrganizationModelDraft(
    (input) => rpc.models.probeOpenAiCompatible(input),
    (error) => errorText(error, t`Could not list models. Enter a model ID manually.`),
  );
  const { provider, apiProtocol, headerRows } = draft;
  const save = useSave({
    sensitive: true,
    save: async (change: Change, rpc) => {
      const actions = rpc.models.organizationConnections;
      if (change.kind === "remove") await actions.remove({ id: change.id });
      else await actions.create(change.input);
    },
    stale: [procedures.available.key(), queries.me.key()],
    onSaved: (_, change) => {
      if (change.kind === "create") {
        reset();
        setAdding(false);
      }
      if (change.kind === "remove") setRemoving(null);
    },
    failed: t`Could not save organization model`,
  });
  const providers = organizationProviderChoices(catalog.data ?? []);
  const connections = read.data?.connections ?? [];
  return (
    <div className="space-y-4" data-testid="organization-models">
      <SettingsPageHeader title={t`Models`} onBack={onBack} />
      {read.error || catalog.error ? (
        <Notice tone="error">
          {errorText(read.error ?? catalog.error)}
          <Button
            variant="ghost"
            onClick={() => void Promise.all([read.refetch(), catalog.refetch()])}
          >
            {t`Retry`}
          </Button>
        </Notice>
      ) : null}
      {connections.length || !adding ? (
        <SettingsGroup as="ul">
          {connections.map((entry) => (
            <li key={entry.id} className="flex min-h-[52px] items-center gap-2.5 py-2 ps-3 pe-2">
              <span className="min-w-0 flex-1 truncate text-body-lg text-foreground">
                {entry.label}
              </span>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      className="shrink-0 text-muted-foreground"
                      aria-label={t`${entry.label} options`}
                      disabled={save.pending}
                    />
                  }
                >
                  <MoreHorizontal />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem variant="destructive" onClick={() => setRemoving(entry)}>
                    {t`Remove`}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          ))}
          {adding ? null : (
            <li>
              <button
                type="button"
                disabled={save.pending || !read.data || !catalog.data}
                onClick={() => {
                  save.reset();
                  setAdding(true);
                }}
                className="flex w-full items-center gap-2 rounded-xl px-3 py-3 text-start text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Plus className="size-4" aria-hidden />
                {t`Add model`}
              </button>
            </li>
          )}
        </SettingsGroup>
      ) : null}
      {adding ? (
        <SettingsCard>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (input) save.run({ kind: "create", input });
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor={`${field}-provider`}>{t`Provider`}</FieldLabel>
                <OptionSelect
                  id={`${field}-provider`}
                  value={provider || null}
                  disabled={save.pending}
                  onValueChange={(provider) => update({ provider })}
                  options={providers.map((item) => ({ value: item.id, label: item.name }))}
                />
              </Field>
              {compatible ? (
                <>
                  <Field>
                    <FieldLabel htmlFor={`${field}-protocol`}>{t`Protocol`}</FieldLabel>
                    <OptionSelect<ModelApiProtocol>
                      id={`${field}-protocol`}
                      value={apiProtocol}
                      disabled={save.pending}
                      onValueChange={(apiProtocol) => update({ apiProtocol })}
                      options={MODEL_API_PROTOCOLS.map(({ key, title }) => ({
                        value: key,
                        label: title,
                      }))}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`${field}-url`}>{t`Base URL`}</FieldLabel>
                    <Input
                      id={`${field}-url`}
                      name="baseUrl"
                      value={draft.baseUrl}
                      disabled={save.pending}
                      onChange={(event) => update({ baseUrl: event.target.value })}
                      type="url"
                      required
                    />
                  </Field>
                </>
              ) : null}
              <Field>
                <FieldLabel htmlFor={`${field}-key`}>{t`API key`}</FieldLabel>
                <Input
                  key={`${provider}:${apiProtocol}:${draft.baseUrl}`}
                  id={`${field}-key`}
                  name="apiKey"
                  autoComplete="new-password"
                  value={draft.apiKey}
                  disabled={save.pending}
                  onChange={(event) => update({ apiKey: event.target.value })}
                  aria-invalid={shortKey}
                  aria-describedby={shortKey ? `${field}-key-error` : `${field}-key-advice`}
                  type="password"
                  required
                />
                {shortKey ? (
                  <FieldError id={`${field}-key-error`}>
                    {t`API keys must contain at least ${ORGANIZATION_MODEL_API_KEY_MIN_LENGTH} characters.`}
                  </FieldError>
                ) : null}
                <ModelApiKeyAdvice id={`${field}-key-advice`} />
              </Field>
              {compatible ? (
                <ModelHeadersEditor
                  rows={headerRows}
                  disabled={save.pending}
                  onChange={(headerRows) => update({ headerRows })}
                />
              ) : null}
              {headerError ? (
                <FieldError>
                  {t`Check for duplicate or reserved header names and invalid characters.`}
                </FieldError>
              ) : null}
              {showPicker ? (
                <Field className="gap-0">
                  <FieldLabel htmlFor={`${field}-model`}>{t`Model`}</FieldLabel>
                  <FoundModelPicker
                    id={`${field}-model`}
                    models={probeModels}
                    labels={probeLabels}
                    value={draft.modelId}
                    disabled={save.pending}
                    otherValue=""
                    onChange={pickModel}
                  />
                </Field>
              ) : (
                <Field>
                  <FieldLabel htmlFor={`${field}-model`}>{t`Model ID`}</FieldLabel>
                  <Input
                    id={`${field}-model`}
                    name="modelId"
                    maxLength={512}
                    value={draft.modelId}
                    disabled={save.pending}
                    onChange={(event) => update({ modelId: event.target.value, manual: true })}
                    required
                  />
                  {probeModels.length ? (
                    <Button
                      type="button"
                      variant="text"
                      className="w-fit justify-start"
                      disabled={save.pending}
                      onClick={() => update({ modelId: "", manual: false })}
                    >
                      {t`Use a found model`}
                    </Button>
                  ) : null}
                  {probing ? <p role="status">{t`Finding…`}</p> : null}
                  {probeError ? (
                    <FieldError className="flex flex-wrap items-center gap-2">
                      {probeError}
                      <Button
                        type="button"
                        variant="text"
                        disabled={save.pending}
                        onClick={discoverModels}
                      >
                        {t`Try again`}
                      </Button>
                    </FieldError>
                  ) : null}
                </Field>
              )}
              <Field>
                <FieldLabel htmlFor={`${field}-name`}>{t`Name`}</FieldLabel>
                <Input
                  id={`${field}-name`}
                  name="label"
                  maxLength={MAX_MODEL_CONNECTION_LABEL}
                  value={draft.label}
                  disabled={save.pending}
                  onChange={(event) => update({ label: event.target.value })}
                  required
                />
              </Field>
              <FormActions>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={save.pending}
                  onClick={() => {
                    save.reset();
                    reset();
                    setAdding(false);
                  }}
                >{t`Cancel`}</Button>
                <Button type="submit" disabled={save.pending || !input}>{t`Add model`}</Button>
              </FormActions>
            </FieldGroup>
          </form>
        </SettingsCard>
      ) : null}
      {removing ? (
        <ConfirmDialog
          title={t`Remove ${removing.label} for everyone in the organization?`}
          confirmLabel={t`Remove`}
          busy={save.pending}
          onCancel={() => setRemoving(null)}
          onConfirm={() => save.run({ kind: "remove", id: removing.id })}
        />
      ) : null}
    </div>
  );
}
