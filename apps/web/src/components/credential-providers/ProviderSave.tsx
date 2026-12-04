import { Trans, useLingui } from "@lingui/react/macro";
import type { LoginFieldInput, ProviderSaveView, SettingsScope } from "@rakazo/contracts";
import { siteHost } from "@rakazo/core";
import { Button, Field, FieldGroup, FieldLabel, OptionSelect } from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import type { ReactNode } from "react";
import { useId, useState } from "react";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { SettingsPageHeader } from "../settings/SettingsPageHeader";
import {
  useCredentialProviders,
  useProviderCache,
  useProviderSaveStatus,
  useProviderSaves,
  useProviderSaveTargets,
} from "./queries";

/**
 * Saving a new login into a paired provider instead of the vault (Settings → Vault → New → Login).
 * The provider writes it only once its owner approves it on the provider's own machine.
 */

/** Where a new login goes when it isn't the vault: a provider, and which bot may use it. */
export type ProviderSaveTo = { connectionId: string; label: string; bot: string };

const ANY_BOT = "*";
const VAULT = "";

/** The site under a save's title; none when the title is the site's host, as it is without one typed. */
export function saveSiteLine(save: Pick<ProviderSaveView, "site" | "title">): string | undefined {
  const host = siteHost(save.site);
  return host === save.title ? undefined : host;
}

/** New login: Save in, and the bot once a provider is picked. Nothing when no provider saves. */
export function ProviderSaveTarget({
  scope,
  value,
  onChange,
  disabled,
}: {
  scope: SettingsScope;
  value: ProviderSaveTo | null;
  onChange: (next: ProviderSaveTo | null) => void;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const ids = useId();
  const targets = useProviderSaveTargets(scope).data;
  if (!targets?.providers.length) return null;
  return (
    <FieldGroup data-testid="vault-save-in">
      <Field>
        <FieldLabel htmlFor={`${ids}-in`}>
          <Trans>Save in</Trans>
        </FieldLabel>
        <OptionSelect
          id={`${ids}-in`}
          data-testid="vault-save-in-select"
          disabled={disabled}
          value={value?.connectionId ?? VAULT}
          options={[
            { value: VAULT, label: t`Vault` },
            ...targets.providers.map((provider) => ({
              value: provider.connectionId,
              label: provider.label,
            })),
          ]}
          onValueChange={(connectionId) => {
            const provider = targets.providers.find((entry) => entry.connectionId === connectionId);
            onChange(
              provider ? { connectionId, label: provider.label, bot: value?.bot ?? ANY_BOT } : null,
            );
          }}
        />
      </Field>
      {value ? (
        <Field>
          <FieldLabel htmlFor={`${ids}-bot`}>
            <Trans>Bot</Trans>
          </FieldLabel>
          <OptionSelect
            id={`${ids}-bot`}
            data-testid="vault-save-bot"
            disabled={disabled}
            value={value.bot}
            options={[
              { value: ANY_BOT, label: t`Any login bot` },
              ...targets.bots.map((bot) => ({ value: bot.botId, label: bot.name })),
            ]}
            onValueChange={(bot) => onChange({ ...value, bot })}
          />
        </Field>
      ) : null}
    </FieldGroup>
  );
}

/** The line under the editor's button while a provider is picked. */
export function ProviderSaveHint({ label }: { label: string }) {
  const { t } = useLingui();
  return (
    <p className="-mt-2 text-body-sm text-muted-foreground">
      {t`${label} asks you to approve it. Rakazo keeps no copy of the password.`}
    </p>
  );
}

/** A save after it was sent: waiting for approval, then how it ended. */
function ProviderSavePage({
  initial,
  label,
  onClose,
  onOpenLogin,
}: {
  initial: ProviderSaveView;
  label: string;
  onClose: () => void;
  onOpenLogin: (name: string) => void;
}) {
  const { t } = useLingui();
  const save = useProviderSaveStatus(initial.requestId, initial).data;
  const until = save.expiresAt
    ? new Date(save.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : null;
  const code = save.code;
  return (
    <div data-testid="vault-save-page" data-state={save.state} className="flex flex-col gap-4">
      <SettingsPageHeader title={save.title} subtitle={saveSiteLine(save)} onBack={onClose} />
      {save.state === "pending" ? (
        <>
          <p className="flex items-center gap-2 text-body">
            <KeyRound className="size-4 text-muted-foreground" />
            {t`Waiting for approval in ${label}`}
          </p>
          {code ? (
            <p data-testid="vault-save-code" className="text-body-sm text-muted-foreground">
              {t`Request ${code}`}
            </p>
          ) : null}
          {until ? (
            <p className="text-body-sm text-muted-foreground">{t`Expires at ${until}.`}</p>
          ) : null}
        </>
      ) : (
        <p className="text-body">
          {save.state === "saved"
            ? t`Saved to ${label}.`
            : save.state === "rejected"
              ? t`Not saved. It was rejected.`
              : t`Not saved. It wasn't approved in time.`}
        </p>
      )}
      {save.state === "saved" && save.login ? (
        <div className="mt-1 flex justify-end">
          <Button
            type="button"
            data-testid="vault-save-open"
            onClick={() => onOpenLogin(save.login ?? "")}
          >
            <Trans>Open login</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Rows above the vault list for saves still waiting for approval. */
function WaitingSaves({
  scope,
  labelOf,
  onOpen,
}: {
  scope: SettingsScope;
  labelOf: (connectionId: string) => string;
  onOpen: (save: ProviderSaveView) => void;
}) {
  const { t } = useLingui();
  const saves = useProviderSaves(scope).data?.filter((save) => save.state === "pending");
  if (!saves?.length) return null;
  return (
    <ul data-testid="vault-waiting-saves" className="overflow-hidden rounded-xl bg-muted/50">
      {saves.map((save) => {
        const label = labelOf(save.connectionId);
        return (
          <li key={save.requestId} className="border-t border-border first:border-t-0">
            <button
              type="button"
              data-testid="vault-waiting-save"
              className="flex w-full items-center gap-3 px-3.5 py-2.5 text-start hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
              onClick={() => onOpen(save)}
            >
              <KeyRound className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-medium text-foreground">
                  {save.title}
                </span>
                <span className="block truncate text-body-sm text-muted-foreground">
                  {t`Waiting for approval in ${label}`}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** A new login as the editor hands it over for a provider. */
export type ProviderSaveLogin = {
  site: string;
  title?: string;
  fields: LoginFieldInput[];
  otp?: string;
};

/**
 * What Settings → Vault adds for saves into a provider: sending a new login, the page a sent save
 * shows in the list's place, and the rows of saves still waiting.
 */
export function useProviderSave({
  scope,
  withIdentityConfirmation,
  onOpenLogin,
}: {
  scope: SettingsScope;
  withIdentityConfirmation: <T>(action: () => Promise<T>) => Promise<T>;
  /** Opens the saved login in the vault, after the vault is read again. */
  onOpenLogin: (name: string) => void;
}) {
  const rpc = useSpaceRpc();
  const queryClient = useQueryClient();
  const cache = useProviderCache(scope);
  const connections = useCredentialProviders().data?.connections;
  const [shown, setShown] = useState<ProviderSaveView | null>(null);
  const labelOf = (connectionId: string) =>
    connections?.find((entry) => entry.id === connectionId)?.label ?? "";
  const reread = () => queryClient.invalidateQueries({ queryKey: cache.root });

  async function send(to: ProviderSaveTo, login: ProviderSaveLogin) {
    const save = await withIdentityConfirmation(() =>
      rpc.credentialProviders.requestSave({
        scope,
        connectionId: to.connectionId,
        bot: to.bot,
        site: login.site,
        ...(login.title ? { title: login.title } : {}),
        fields: login.fields,
        ...(login.otp ? { otp: login.otp } : {}),
      }),
    );
    void reread();
    setShown(save);
  }

  const close = () => {
    setShown(null);
    void reread();
  };

  const page: ReactNode = shown ? (
    <ProviderSavePage
      key={shown.requestId}
      initial={shown}
      label={labelOf(shown.connectionId)}
      onClose={close}
      onOpenLogin={(name) => {
        close();
        onOpenLogin(name);
      }}
    />
  ) : null;

  return {
    send,
    page,
    rows: <WaitingSaves scope={scope} labelOf={labelOf} onOpen={setShown} />,
  };
}
