import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerProviderSettings as Settings } from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";
import { Unplug } from "lucide-react";
import type { FormEvent } from "react";
import { useEffect, useId, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { rpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { SuccessPop } from "../ai/primitives";
import { SettingsRow } from "../settings/SettingsRows";

type Draft = { provider: string; values: Record<string, string> };

// The RPC client hands out a new object on every property read, so pick by scope, never hold it.
function settingsApi(client: RpcClient, scope: "deployment" | "account") {
  return scope === "account" ? client.computerProvider.account : client.computerProvider;
}

// Field labels come from the server in English; translate the ones the registry uses.
function useFieldLabel() {
  const { t } = useLingui();
  const labels: Record<string, string> = {
    accessKeyId: t`Access key ID`,
    accessKeySecret: t`Access key secret`,
    apiKey: t`API key`,
    apiToken: t`API token`,
    apiUrl: t`API URL`,
    baseUrl: t`API URL`,
    desktopId: t`Desktop ID`,
    endUserId: t`End user ID`,
    environmentId: t`Environment ID`,
    mcpToken: t`Gateway token`,
    mcpUrl: t`Gateway URL`,
    org: t`Organization`,
    region: t`Region`,
    regionId: t`Region`,
    rootfs: t`Root filesystem`,
    shape: t`Shape`,
    target: t`Target`,
    template: t`Template`,
  };
  return (field: { key: string; label: string }) => labels[field.key] ?? field.label;
}

function draftFrom(settings: Settings): Draft {
  return { provider: settings.provider, values: settings.values };
}

export function ComputerProviderSettings({ scope }: { scope: "deployment" | "account" }) {
  const { t } = useLingui();
  const fieldLabel = useFieldLabel();
  const selectId = useId();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const queries = useSpaceQueries();
  const save = useSave({
    save: (next: Draft, client) => settingsApi(client, scope).update(next),
    // The deployment's provider is part of the account read.
    stale: scope === "deployment" ? [queries.me.key()] : [],
    onSaved: (next) => {
      setSettings(next);
      setDraft(draftFrom(next));
      setSaved(true);
    },
  });
  const signIn = useSave({
    save: (provider: string, client) => client.computerProvider.account.signIn.begin({ provider }),
    // The provider sends the browser back to the callback page, which finishes the connection.
    onSaved: ({ url }) => window.location.assign(url),
    closesScreen: true,
  });
  const pending = save.pending || signIn.pending;

  useEffect(() => {
    let alive = true;
    settingsApi(rpc, scope)
      .get()
      .then((next) => {
        if (!alive) return;
        setSettings(next);
        setDraft(draftFrom(next));
      })
      .catch((caught: unknown) => {
        if (alive) setLoadError(errorText(caught, t`Could not load computer settings`));
      });
    return () => {
      alive = false;
    };
  }, [scope, t]);

  if (!draft || !settings) {
    if (!loadError) return null;
    const alert = (
      <p role="alert" className="text-body-sm text-destructive">
        {loadError}
      </p>
    );
    // An account's error is a row of its group, so the group shows it like any other row.
    return scope === "account" ? (
      <SettingsRow label={<Trans>Provider</Trans>} description={alert} />
    ) : (
      <div className="mt-3">{alert}</div>
    );
  }

  const set = (patch: Partial<Draft>) => {
    setSaved(false);
    setDraft({ ...draft, ...patch });
  };
  const descriptor = settings.providers.find((provider) => provider.id === draft.provider);
  if (settings.providers.length === 0) return null;
  // A provider the account signs in to takes no keys here; signing in saves it.
  const signsIn = scope === "account" && descriptor?.capabilities.signIn;
  const signedIn = draft.provider === settings.provider ? settings.signedIn : null;
  const options = [
    { value: "default", label: scope === "account" ? t`Built-in` : t`Default` },
    ...settings.providers.map((provider) => ({ value: provider.id, label: provider.displayName })),
  ];
  const choose = (provider: string) =>
    set({ provider, values: provider === settings.provider ? settings.values : {} });
  const fields = signsIn
    ? null
    : descriptor?.fields.map((field) => {
        const saved =
          draft.provider === settings.provider &&
          settings.savedSecrets[field.key] &&
          !descriptor.fields.some(
            (candidate) =>
              candidate.kind === "url" &&
              draft.values[candidate.key] !== settings.values[candidate.key],
          );
        const change = (value: string) => set({ values: { ...draft.values, [field.key]: value } });
        return field.kind === "select" ? (
          <Field key={field.key}>
            <FieldLabel htmlFor={`${selectId}-${field.key}`}>{fieldLabel(field)}</FieldLabel>
            <OptionSelect
              id={`${selectId}-${field.key}`}
              value={draft.values[field.key] || (field.required ? null : "")}
              onValueChange={change}
              required={field.required}
              className="w-fit"
              options={[
                ...(field.required ? [] : [{ value: "", label: t`Default` }]),
                ...(field.options ?? []),
              ]}
            />
          </Field>
        ) : (
          <TextField
            key={field.key}
            label={fieldLabel(field)}
            value={draft.values[field.key] ?? ""}
            onChange={change}
            required={field.required && !saved}
            secret={field.kind === "secret"}
            type={field.kind === "url" ? "url" : "text"}
            placeholder={saved ? t`Saved` : undefined}
          />
        );
      });
  const errors = (
    <>
      {save.error ? (
        <p role="alert" className="text-body-sm text-destructive">
          {errorText(save.error, t`Could not save computer settings`)}
        </p>
      ) : null}
      {signIn.error ? (
        <p role="alert" className="text-body-sm text-destructive">
          {errorText(signIn.error, t`Could not start signing in`)}
        </p>
      ) : null}
    </>
  );
  // An account that keeps what it has has nothing to save.
  const showSave =
    scope === "deployment" || draft.provider !== settings.provider || Boolean(fields?.length);
  const actions =
    signsIn && descriptor ? (
      signedIn === "active" ? (
        // Ending the sign-in sends the account's computers back to the deployment.
        <Button
          type="button"
          size="sm"
          variant="destructive-secondary"
          disabled={pending}
          onClick={() => save.run({ provider: "default", values: {} })}
        >
          <Unplug data-icon="inline-start" />
          <Trans>Disconnect</Trans>
        </Button>
      ) : (
        <Button
          type="button"
          size="sm"
          disabled={pending}
          onClick={() => signIn.run(descriptor.id)}
        >
          {signedIn === "expired" ? (
            <Trans>Sign in to {descriptor.displayName} again</Trans>
          ) : (
            <Trans>Sign in to {descriptor.displayName}</Trans>
          )}
        </Button>
      )
    ) : showSave ? (
      <Button type="submit" size="sm" disabled={pending}>
        <Trans>Save</Trans>
      </Button>
    ) : null;
  const footer =
    actions || saved ? (
      <div className="flex items-center gap-3">
        {actions}
        {saved ? <SuccessPop label={t`Saved`} /> : null}
      </div>
    ) : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.run(draft);
  };

  if (scope === "account") {
    const labelId = `${selectId}-label`;
    const connected = signsIn && signedIn === "active";
    const detail = fields?.length || save.error || signIn.error || footer;
    // The parent's group holds this row beside the computer's other settings.
    return (
      <form data-testid="computer-provider-settings" onSubmit={submit}>
        <SettingsRow
          label={
            <span id={labelId}>
              <Trans>Provider</Trans>
            </span>
          }
          description={
            connected && descriptor ? (
              <Trans>Runs on your {descriptor.displayName} account.</Trans>
            ) : undefined
          }
          control={
            <OptionSelect
              aria-labelledby={labelId}
              className="w-56"
              disabled={pending}
              value={draft.provider}
              onValueChange={choose}
              options={options}
            />
          }
        >
          {detail ? (
            <div className="mt-3 grid gap-3">
              {/* Edits made while a save is in flight would be replaced by what it saved. */}
              <fieldset className="contents" disabled={pending}>
                {fields}
              </fieldset>
              {errors}
              {footer}
            </div>
          ) : null}
        </SettingsRow>
      </form>
    );
  }

  return (
    <form className="mt-4 grid gap-3" data-testid="computer-provider-settings" onSubmit={submit}>
      {/* Edits made while a save is in flight would be replaced by what it saved. */}
      <fieldset className="contents" disabled={pending}>
        <Field>
          <FieldLabel htmlFor={selectId}>
            <Trans>Everyone's computers run on</Trans>
          </FieldLabel>
          <OptionSelect
            id={selectId}
            value={draft.provider}
            onValueChange={choose}
            options={options}
          />
        </Field>
        {fields}
      </fieldset>
      {errors}
      {footer}
    </form>
  );
}

function TextField({
  label,
  value,
  onChange,
  placeholder,
  required,
  secret,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  required?: boolean;
  secret?: boolean;
  type?: "text" | "url";
}) {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        type={secret ? "password" : type}
        autoComplete={secret ? "off" : undefined}
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        required={required}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}
