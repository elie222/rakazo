import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type { ModelCatalogEntry, ModelCredential } from "@rakazo/contracts";
import { canonicalPiProviderId, OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import type { ConnectionModel } from "@rakazo/core";
import { Checkbox, Disclosure, Label, ListSearchInput, SectionHeading } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { SettingsPageHeader } from "../../components/settings/SettingsPageHeader";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { SettingsListRow } from "./providers-section";

type ProviderModel = ConnectionModel;

/** One connection: its own settings, then the models that have settings of their own. */
export function ProviderPage({
  title,
  connection,
  credential,
  catalog,
  footer,
  models,
  onBack,
  onOpenModel,
}: {
  title: string;
  /** The saved connection, whose catalog models can be left out of model pickers. */
  credential?: ModelCredential;
  catalog: readonly ModelCatalogEntry[];
  /** The connection's sign-in or key controls. */
  connection: ReactNode;
  /** Rename and disconnect, after everything else. */
  footer: ReactNode;
  models: ProviderModel[];
  onBack: () => void;
  onOpenModel: (modelId: string) => void;
}) {
  const { t } = useLingui();
  const {
    query,
    setQuery,
    showSearch,
    visible: matching,
  } = useListSearch(models, {
    text: (model) => `${model.label} ${model.id}`,
    id: (model) => model.id,
  });
  return (
    <div data-testid="model-provider-page">
      <div className="mb-6">
        <SettingsPageHeader title={title} onBack={onBack} />
      </div>
      {connection}
      {credential ? <PickerModelsField credential={credential} catalog={catalog} /> : null}
      {models.length ? (
        <section className="mt-8" data-testid="model-provider-models">
          <SectionHeading className="mb-2.5">
            <Trans>Models</Trans>
          </SectionHeading>
          {showSearch ? (
            <div className="mb-2.5">
              <ListSearchInput
                query={query}
                setQuery={setQuery}
                label={t`Search models`}
                placeholder={t`Search`}
              />
            </div>
          ) : null}
          <ul className="divide-y divide-border rounded-xl border border-border">
            {matching.map((model) => (
              <li key={model.id}>
                <SettingsListRow
                  onClick={() => onOpenModel(model.id)}
                  label={model.label}
                  className="last:rounded-b-xl"
                />
              </li>
            ))}
            {matching.length ? null : (
              <li className="px-3 py-3 text-body text-muted-foreground">
                <Trans>No matching models</Trans>
              </li>
            )}
          </ul>
        </section>
      ) : null}
      {footer}
    </div>
  );
}

/** Which of the connection's catalog models its pickers offer; each change saves at once. */
function PickerModelsField({
  credential,
  catalog,
}: {
  credential: ModelCredential;
  catalog: readonly ModelCatalogEntry[];
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const save = useSave({
    save: (hiddenModelIds: string[], rpc) =>
      rpc.models.saveHiddenModels({ credentialId: credential.id, hiddenModelIds }),
    stale: [queries.models.credentials.key()],
  });
  const provider = canonicalPiProviderId(credential.provider);
  const served =
    provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? []
      : catalog.filter(
          (entry) =>
            canonicalPiProviderId(entry.provider) === provider &&
            !entry.placeholder &&
            !entry.managed &&
            (!entry.credentialIds || entry.credentialIds.includes(credential.id)),
        );
  const hidden = (save.pending ? save.input : undefined) ?? credential.hiddenModelIds ?? [];
  const {
    query,
    setQuery,
    showSearch,
    visible: matching,
  } = useListSearch(served, {
    text: (entry) => `${entry.label} ${entry.id}`,
    id: (entry) => entry.id,
  });
  if (served.length < 2) return null;
  return (
    <Disclosure className="mt-8" summary={t`Enabled models`}>
      <div className="mt-3 grid gap-2" data-testid="connection-picker-models">
        {showSearch ? (
          <ListSearchInput
            query={query}
            setQuery={setQuery}
            label={t`Search models`}
            placeholder={t`Search`}
          />
        ) : null}
        {matching.map((entry) => (
          <Label key={entry.id} className="font-normal text-foreground">
            <Checkbox
              checked={!hidden.includes(entry.id)}
              disabled={save.pending}
              onCheckedChange={(checked) =>
                save.run(checked ? hidden.filter((id) => id !== entry.id) : [...hidden, entry.id])
              }
            />
            <span className="min-w-0 break-all">{entry.label}</span>
          </Label>
        ))}
        {matching.length ? null : (
          <p className="text-body text-muted-foreground">
            <Trans>No matching models</Trans>
          </p>
        )}
        {save.error ? (
          <p role="alert" className="text-body text-destructive">
            {errorText(save.error)}
          </p>
        ) : null}
      </div>
    </Disclosure>
  );
}
