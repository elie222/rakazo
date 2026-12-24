import { Trans, useLingui } from "@lingui/react/macro";
import type { SettingsScope, SpaceMemoryConfig } from "@rakazo/contracts";
import {
  Button,
  Field,
  FieldLabel,
  FormActions,
  OptionSelect,
  SectionHeading,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import type { ProviderSettingsDraft } from "../../components/models/ProviderSettingsForm";
import { ProviderSettingsForm } from "../../components/models/ProviderSettingsForm";
import { Notice } from "../../components/Notice";
import { SETTINGS_CONTENT_WIDTH } from "../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorCode, errorText } from "../../lib/query/user-error";
import { SharedNotesSettings, SpaceSharedNotesPage } from "./SharedNotesSettings";

type MemoryScope = "isolated" | "shared";

type Change =
  | { kind: "connect"; provider: string; draft: ProviderSettingsDraft; scope: MemoryScope }
  | { kind: "update"; draft: ProviderSettingsDraft }
  | { kind: "scope"; scope: MemoryScope }
  | { kind: "resend"; token: string }
  | { kind: "disconnect" };

function ScopePicker({
  value,
  disabled,
  onChange,
}: {
  value: MemoryScope;
  disabled: boolean;
  onChange: (scope: MemoryScope) => void;
}) {
  const labelId = useId();
  return (
    <Field aria-labelledby={labelId}>
      <FieldLabel id={labelId}>
        <Trans>Default scope</Trans>
      </FieldLabel>
      <ToggleGroup
        variant="segmented"
        spacing={1}
        className="grid w-full grid-cols-2"
        value={[value]}
        disabled={disabled}
        onValueChange={(next) => {
          const picked = next[0];
          if (picked === "isolated" || picked === "shared") onChange(picked);
        }}
      >
        <ToggleGroupItem value="isolated">
          <Trans>Isolated</Trans>
        </ToggleGroupItem>
        <ToggleGroupItem value="shared">
          <Trans>Shared</Trans>
        </ToggleGroupItem>
      </ToggleGroup>
    </Field>
  );
}

/** Settings › Memory: each Space's shared notes, then the optional external memory provider. */
export function MemorySettingsOverlay({
  onBusyChange,
}: {
  onBusyChange?: (busy: boolean) => void;
}) {
  const [openSpace, setOpenSpace] = useState<{ id: string; name: string } | null>(null);
  const [providerBusy, setProviderBusy] = useState(false);
  const [notesBusy, setNotesBusy] = useState(false);

  useEffect(() => {
    onBusyChange?.(providerBusy || notesBusy);
    return () => onBusyChange?.(false);
  }, [providerBusy, notesBusy, onBusyChange]);

  return (
    <div data-testid="memory-settings" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="rk-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6 pt-6 sm:px-8 sm:pb-8">
        <div className={`space-y-8 ${SETTINGS_CONTENT_WIDTH}`}>
          {openSpace ? (
            <SpaceSharedNotesPage
              space={openSpace}
              onBack={() => setOpenSpace(null)}
              onBusyChange={setNotesBusy}
            />
          ) : (
            <SharedNotesSettings onOpenSpace={setOpenSpace} />
          )}
          {/* Keep the provider panel mounted while viewing shared memory so drafts and in-flight saves persist. */}
          <div className={openSpace ? "hidden" : undefined}>
            <MemoryProviderSettings scope="account" onBusyChange={setProviderBusy} />
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * One copy of the memory provider: the account's, or a Space's own, shown inside that Space's
 * override row, which already names it and offers going back to the account's.
 */
export function MemoryProviderSettings({
  scope,
  onBusyChange,
}: {
  scope: SettingsScope;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const providerSelectId = useId();
  const configQuery = useQuery(queries.memory.providerConfig.queryOptions({ input: { scope } }));
  const config: SpaceMemoryConfig | null | undefined = configQuery.data;
  const inSpace = scope === "space";
  const providersQuery = useQuery(queries.memory.providers.queryOptions());
  // A server from before this call has no providers to describe: nothing can be connected or
  // edited. Any other failure is a load to retry, not an empty list.
  const olderServer = errorCode(providersQuery.error) === "NOT_FOUND";
  const providers = providersQuery.data ?? (olderServer ? [] : undefined);
  const [selectedProvider, setSelectedProvider] = useState(config?.provider);
  const [defaultScope, setDefaultScope] = useState<MemoryScope>(
    config?.defaultMemoryScope ?? "isolated",
  );
  // A Space's row opens only to customize it, so its form starts open.
  const [addingProvider, setAddingProvider] = useState(inSpace);
  const [editingProvider, setEditingProvider] = useState(false);
  const [resend, setResend] = useState<SpaceMemoryConfig["missedTurns"]>();
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const change = useSave({
    save: async (input: Change, rpc): Promise<SpaceMemoryConfig | null> => {
      if (input.kind === "connect") {
        return rpc.memory.connectProvider({
          scope,
          provider: input.provider,
          ...input.draft,
          defaultMemoryScope: input.scope,
        });
      }
      if (input.kind === "resend") {
        await rpc.memory.resendMissedTurns({ scope, token: input.token });
        return config ?? null;
      }
      if (input.kind === "update") return rpc.memory.updateProvider({ scope, ...input.draft });
      if (input.kind === "scope") {
        return rpc.memory.setDefaultScope({ scope, defaultMemoryScope: input.scope });
      }
      await rpc.memory.disconnectProvider({ scope });
      return null;
    },
    // What is remembered and how much room it has are read through the connected provider, and
    // a read without a scope follows whichever copy applies.
    stale: [
      queries.memory.providerConfig.key(),
      queries.memory.list.key(),
      queries.memory.budget.key(),
    ],
    onSaved: (_, input) => {
      setResend(undefined);
      setConfirmingDisconnect(false);
      if (input.kind === "disconnect") setAddingProvider(false);
      if (input.kind === "disconnect" || input.kind === "update") setEditingProvider(false);
    },
    onFailed: () => {
      setConfirmingDisconnect(false);
      setResend(undefined);
    },
  });
  const busy = change.pending;

  useEffect(() => {
    if (!config) return;
    setSelectedProvider(config.provider);
    setDefaultScope(config.defaultMemoryScope);
  }, [config]);

  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  const descriptor =
    providers?.find((entry) => entry.id === (config?.provider ?? selectedProvider)) ??
    (config ? undefined : providers?.[0]);
  const nameOf = (id: string | undefined) =>
    providers?.find((entry) => entry.id === id)?.displayName ?? id;
  const failed = change.error ? change.input : undefined;
  const error = !failed
    ? null
    : failed.kind === "connect"
      ? errorText(change.error, t`Could not connect ${nameOf(failed.provider)}`)
      : failed.kind === "update"
        ? errorText(change.error, t`Could not save ${nameOf(config?.provider)}`)
        : failed.kind === "scope"
          ? errorText(change.error, t`Could not update the default memory scope`)
          : failed.kind === "resend"
            ? errorText(change.error, t`Could not resend missed turns`)
            : errorText(change.error, t`Could not disconnect memory provider`);

  return (
    <>
      {(providers === undefined && providersQuery.isError) || configQuery.isError ? (
        <Notice tone="error">
          {errorText(configQuery.error ?? providersQuery.error)}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (providersQuery.isError) void providersQuery.refetch();
              if (configQuery.isError) void configQuery.refetch();
            }}
          >
            {t`Retry`}
          </Button>
        </Notice>
      ) : config === undefined || providers === undefined ? (
        <p className="text-body-sm text-muted-foreground">
          <Spinner aria-label={t`Loading memory settings…`} />
        </p>
      ) : (
        <section className="space-y-3">
          {inSpace ? null : (
            <div className="flex items-center justify-between gap-3">
              <SectionHeading variant="heading">
                <Trans>Memory provider</Trans>
              </SectionHeading>
              {config ? (
                <span className="text-body-sm text-success">
                  <Trans>Connected</Trans>
                </span>
              ) : !addingProvider ? (
                <Button variant="secondary" type="button" onClick={() => setAddingProvider(true)}>
                  <Plus data-icon="inline-start" />
                  <Trans>Connect</Trans>
                </Button>
              ) : null}
            </div>
          )}
          {/* Every save on this page acts on the provider, so its failures show here. */}
          {error ? <Notice tone="error">{error}</Notice> : null}
          {config ? (
            <div className="rounded-xl bg-muted/50 p-4">
              <p className="text-body font-medium text-foreground">{nameOf(config.provider)}</p>
              <p className="mt-1 text-body-sm text-muted-foreground">
                {config.connectionLabel ?? config.provider}
              </p>
              <div className="mt-4">
                <ScopePicker
                  value={defaultScope}
                  disabled={busy}
                  onChange={(scope) => {
                    if (scope !== defaultScope) change.run({ kind: "scope", scope });
                  }}
                />
              </div>
              {config.missedTurns && !editingProvider ? (
                <div className="mt-4 space-y-2">
                  <Notice tone="warning">
                    <Trans>
                      The provider refused some chat turns. Check your key or quota before
                      resending.
                    </Trans>
                  </Notice>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => setResend(config.missedTurns)}
                  >
                    <Trans>Resend missed turns</Trans>
                  </Button>
                </div>
              ) : null}
              {editingProvider && descriptor ? (
                <ProviderSettingsForm
                  fields={descriptor.fields}
                  busy={busy}
                  saved={config.settings}
                  onSubmit={(draft) => change.run({ kind: "update", draft })}
                  advancedSettings={null}
                  onCancel={() => {
                    setEditingProvider(false);
                    change.reset();
                  }}
                />
              ) : (
                <FormActions
                  className="mt-5"
                  destructive={
                    /* A Space disconnects its own by going back to the account's. */
                    inSpace ? null : (
                      <Button
                        variant="secondary"
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmingDisconnect(true)}
                      >
                        {busy && change.input?.kind === "disconnect" ? (
                          <Trans>Disconnecting…</Trans>
                        ) : (
                          <Trans>Disconnect</Trans>
                        )}
                      </Button>
                    )
                  }
                >
                  {descriptor ? (
                    <Button
                      variant="secondary"
                      type="button"
                      disabled={busy}
                      onClick={() => setEditingProvider(true)}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                  ) : null}
                </FormActions>
              )}
            </div>
          ) : !addingProvider ? null : descriptor ? (
            <div className="rounded-xl bg-muted/50 p-4">
              <SectionHeading id={providerSelectId} variant="label">
                <Trans>Provider</Trans>
              </SectionHeading>
              {providers.length > 1 ? (
                <div className="mt-3">
                  <OptionSelect
                    aria-labelledby={providerSelectId}
                    value={descriptor.id}
                    disabled={busy}
                    options={providers.map((entry) => ({
                      value: entry.id,
                      label: entry.displayName,
                    }))}
                    onValueChange={setSelectedProvider}
                  />
                </div>
              ) : (
                <p className="mt-3 text-body text-foreground">{descriptor.displayName}</p>
              )}

              <p className="mt-3 text-body-sm text-muted-foreground">
                <Trans>
                  An external memory service for storing and recalling context across chats.
                </Trans>
              </p>
              <ProviderSettingsForm
                key={descriptor.id}
                fields={descriptor.fields}
                busy={busy}
                onSubmit={(draft) =>
                  change.run({
                    kind: "connect",
                    provider: descriptor.id,
                    draft,
                    scope: defaultScope,
                  })
                }
                advancedSettings={
                  <div className="mt-4">
                    <ScopePicker value={defaultScope} disabled={busy} onChange={setDefaultScope} />
                  </div>
                }
                onCancel={
                  inSpace
                    ? undefined
                    : () => {
                        setAddingProvider(false);
                        setSelectedProvider(undefined);
                        setDefaultScope("isolated");
                        change.reset();
                      }
                }
              />
            </div>
          ) : (
            <Notice tone="error">
              <Trans>The selected memory provider is not available in this build.</Trans>
            </Notice>
          )}
        </section>
      )}
      {resend ? (
        <ConfirmDialog
          title={t`Resend missed turns?`}
          description={t`Send this batch of ${resend.count} from this Space to the current connection, even if its key changed. It may include group messages and replies.`}
          busy={busy}
          variant="default"
          onCancel={() => setResend(undefined)}
          onConfirm={() => change.run({ kind: "resend", token: resend.token })}
          confirmLabel={t`Resend`}
        />
      ) : null}
      {confirmingDisconnect ? (
        <ConfirmDialog
          onCancel={() => setConfirmingDisconnect(false)}
          title={t`Disconnect your memory provider?`}
          description={t`Bots in every Space without their own provider stop using it.`}
          busy={busy}
          onConfirm={() => change.run({ kind: "disconnect" })}
          confirmLabel={t`Disconnect`}
        />
      ) : null}
    </>
  );
}
