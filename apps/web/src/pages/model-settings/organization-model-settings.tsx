import { useLingui } from "@lingui/react/macro";
import type { OrganizationModelConnectInput } from "@rakazo/contracts";
import {
  OPENAI_COMPATIBLE_PROVIDER_ID,
  ORGANIZATION_MODEL_API_KEY_MIN_LENGTH,
  organizationModelProviders,
} from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  SectionHeading,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import type { ConnectableProvider } from "./role-model-picker";

type Change =
  | { kind: "select"; id: string | null }
  | { kind: "remove"; id: string }
  | { kind: "create"; input: OrganizationModelConnectInput };

export function OrganizationModelSettings({ providers }: { providers: ConnectableProvider[] }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const procedures = queries.models.organizationConnections;
  const read = useQuery(procedures.available.queryOptions());
  const field = useId();
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [provider, setProvider] = useState<string | null>(null);
  const save = useSave({
    save: async (change: Change, rpc) => {
      const actions = rpc.models.organizationConnections;
      if (change.kind === "select") await actions.select({ id: change.id });
      else if (change.kind === "remove") await actions.remove({ id: change.id });
      else await actions.create(change.input);
    },
    stale: [procedures.available.key(), queries.me.key()],
    onSaved: (_, change) => {
      if (change.kind === "create") setAdding(false);
      if (change.kind === "remove") setRemoving(null);
    },
  });
  const view = read.data;
  if (!view || (!view.connections.length && !view.selectedId && !view.canManage)) return null;
  const options = [
    { value: "", label: t`Use saved main model` },
    ...view.connections.map((entry) => ({ value: entry.id, label: entry.label })),
  ];
  if (view.selectedId && !options.some((option) => option.value === view.selectedId))
    options.push({ value: view.selectedId, label: t`Unavailable organization model` });
  return (
    <section className="mb-8" data-testid="organization-models">
      <SectionHeading className="mb-2.5">{t`Organization models`}</SectionHeading>
      {view.connections.length || view.selectedId ? (
        <Field className="mb-3">
          <FieldLabel htmlFor={field}>{t`Organization override for this Space`}</FieldLabel>
          <OptionSelect
            id={field}
            options={options}
            value={view.selectedId ?? ""}
            disabled={save.pending}
            onValueChange={(id) => save.run({ kind: "select", id: id || null })}
          />
        </Field>
      ) : null}
      {view.canManage && (view.connections.length || !adding) ? (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {view.connections.map((entry) => (
            <li key={entry.id} className="flex min-h-[52px] items-center gap-2.5 py-2 ps-3 pe-2">
              <span className="min-w-0 flex-1 truncate text-body-lg text-foreground">
                {entry.label}
              </span>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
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
                disabled={save.pending}
                onClick={() => setAdding(true)}
                className="flex w-full items-center gap-2 rounded-xl px-3 py-3 text-start text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Plus className="size-4" aria-hidden />
                {t`Add model`}
              </button>
            </li>
          )}
        </ul>
      ) : null}
      {view.canManage && adding ? (
        <form
          className="mt-3 rounded-xl border border-border p-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!provider) return;
            const data = new FormData(event.currentTarget);
            save.run({
              kind: "create",
              input: {
                provider,
                modelId: String(data.get("modelId")),
                label: String(data.get("label")),
                apiKey: String(data.get("apiKey")),
                baseUrl: String(data.get("baseUrl") ?? "") || undefined,
              },
            });
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={`${field}-provider`}>{t`Provider`}</FieldLabel>
              <OptionSelect
                id={`${field}-provider`}
                value={provider}
                onValueChange={setProvider}
                options={organizationModelProviders(providers).map((item) => ({
                  value: item.id,
                  label: item.name,
                }))}
              />
            </Field>
            {provider === OPENAI_COMPATIBLE_PROVIDER_ID ? (
              <Field>
                <FieldLabel htmlFor={`${field}-url`}>{t`Base URL`}</FieldLabel>
                <Input id={`${field}-url`} name="baseUrl" type="url" required />
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor={`${field}-model`}>{t`Model ID`}</FieldLabel>
              <Input id={`${field}-model`} name="modelId" required />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${field}-name`}>{t`Connection name`}</FieldLabel>
              <Input id={`${field}-name`} name="label" required />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${field}-key`}>{t`API key`}</FieldLabel>
              <Input
                id={`${field}-key`}
                name="apiKey"
                type="password"
                minLength={ORGANIZATION_MODEL_API_KEY_MIN_LENGTH}
                required
              />
            </Field>
            <div className="flex gap-2">
              <Button
                type="submit"
                disabled={save.pending || !provider}
              >{t`Add organization model`}</Button>
              <Button
                type="button"
                variant="ghost"
                disabled={save.pending}
                onClick={() => {
                  save.reset();
                  setAdding(false);
                }}
              >{t`Cancel`}</Button>
            </div>
          </FieldGroup>
        </form>
      ) : null}
      {removing && view.canManage ? (
        <ConfirmDialog
          title={t`Remove ${removing.label} for everyone in the organization?`}
          confirmLabel={t`Remove`}
          busy={save.pending}
          onCancel={() => setRemoving(null)}
          onConfirm={() => save.run({ kind: "remove", id: removing.id })}
        />
      ) : null}
      {save.error ? (
        <p role="alert" className="mt-3 text-body-sm text-destructive">
          {errorText(save.error, t`Could not save organization model`)}
        </p>
      ) : null}
    </section>
  );
}
