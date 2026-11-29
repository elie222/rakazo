import { Trans, useLingui } from "@lingui/react/macro";
import type { BotSecretMetadata, ProviderLogin, SettingsScope } from "@rakazo/contracts";
import { isIdentityConfirmationRequired } from "@rakazo/contracts";
import { siteHost } from "@rakazo/core";
import { Button, DropdownMenuItem, Input, Label, OptionSelect, Switch } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useId, useState } from "react";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useIdentityConfirmation } from "../account/ConfirmIdentityDialog";
import { SettingsPageHeader } from "../settings/SettingsPageHeader";
import { useVaultKindLabels, VaultTile } from "../vault/kinds";
import {
  httpsSites,
  neverAnswered,
  useCredentialProviders,
  useProviderCache,
  useProviderLogins,
} from "./queries";

/** The provider a login fills from, by the name the person gave it, while it is connected. */
function useProviderLabel() {
  const connections = useCredentialProviders().data?.connections;
  return (connectionId: string) =>
    connections?.find((connection) => connection.id === connectionId)?.label;
}

/** Vault → New: a login from each paired provider, after the typed Login. */
export function ProviderLoginMenuItems({ onPick }: { onPick: (connectionId: string) => void }) {
  const { t } = useLingui();
  const status = useCredentialProviders().data;
  if (!status?.available) return null;
  return status.connections
    .filter((connection) => connection.allowed && connection.paired)
    .map((connection) => {
      const label = connection.label;
      return (
        <DropdownMenuItem
          key={connection.id}
          data-testid="vault-new-provider-login"
          data-connection={connection.id}
          onClick={() => onPick(connection.id)}
        >
          <VaultTile kind="login" title="" className="size-5 rounded-none bg-transparent" />
          {t`Login from ${label}`}
        </DropdownMenuItem>
      );
    });
}

/** The line under a provider login in the vault list that says where it fills from. */
export function ProviderLoginSource({ scope, name }: { scope: SettingsScope; name: string }) {
  const { t } = useLingui();
  const login = useProviderLogins(scope).data?.find((entry) => entry.name === name);
  const providerLabel = useProviderLabel();
  if (!login) return null;
  const label = providerLabel(login.connectionId);
  if (!label) return null;
  return (
    <span
      data-testid="vault-provider-source"
      className="block truncate text-body-sm text-muted-foreground"
    >
      {t`Login from ${label}`}
    </span>
  );
}

type ProviderLoginPageProps = {
  scope: SettingsScope;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onRemove: () => Promise<boolean>;
  /** The vault list shows the title, so a change reads it again. */
  onSaved: () => Promise<unknown>;
};

/**
 * Settings → Vault's pages for provider logins, shown in the list's place: the opened item when
 * it is a provider login (no Reveal, no values to edit), or a new login from a provider. Null
 * leaves the vault's own page.
 */
export function useProviderLoginPages({
  scope,
  opened,
  adding,
  busy,
  error,
  onClose,
  onRemove,
  onAdded,
  onSaved,
}: {
  scope: SettingsScope;
  /** The opened vault item. */
  opened: BotSecretMetadata | null | undefined;
  /** The provider a new login is being picked from. */
  adding: string | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onRemove: (name: string) => Promise<boolean>;
  onAdded: () => void;
  onSaved: () => Promise<unknown>;
}): ReactNode {
  const status = useCredentialProviders();
  const logins = useProviderLogins(scope);
  if (adding)
    return (
      <ProviderLoginNewPage
        scope={scope}
        connectionId={adding}
        onBack={onAdded}
        onSaved={onSaved}
      />
    );
  if (opened?.auth?.type !== "login") return null;
  // Where providers are available, a login must not offer Show or Edit until it is known not
  // to be a provider login.
  const available = status.data?.available === true;
  if (status.isPending || (available && (logins.isPending || logins.isError)))
    return (
      <ProviderLoginPending
        title={opened.title}
        failed={logins.isError}
        onClose={onClose}
        onRetry={() => void logins.refetch()}
      />
    );
  const login = available ? logins.data?.find((entry) => entry.name === opened.name) : undefined;
  return login ? (
    <ProviderLoginPage
      key={login.name}
      scope={scope}
      login={login}
      busy={busy}
      error={error}
      onClose={onClose}
      onRemove={() => onRemove(login.name)}
      onSaved={onSaved}
    />
  ) : null;
}

/** An opened login while the provider logins are read, or after reading them failed. */
function ProviderLoginPending({
  title,
  failed,
  onClose,
  onRetry,
}: {
  title: string;
  failed: boolean;
  onClose: () => void;
  onRetry: () => void;
}) {
  return (
    <div data-testid="vault-provider-pending" className="flex flex-col gap-4">
      <SettingsPageHeader title={title} onBack={onClose} />
      {failed ? (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-body-sm text-destructive">
            <Trans>Could not load credentials.</Trans>
          </p>
          <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
            <Trans>Try again</Trans>
          </Button>
        </div>
      ) : (
        <p className="text-body-sm text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      )}
    </div>
  );
}

function Row({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-11 items-center gap-3 border-t border-border py-2 first:border-t-0"
    >
      <span className="w-28 shrink-0 text-body-sm text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 whitespace-pre-line break-words text-body">{children}</span>
    </div>
  );
}

function ProviderLoginPage({
  scope,
  login,
  busy,
  error,
  onClose,
  onRemove,
  onSaved,
}: ProviderLoginPageProps & { login: ProviderLogin }) {
  const { t } = useLingui();
  const ids = useId();
  const rpc = useSpaceRpc();
  const cache = useProviderCache(scope);
  const label = useProviderLabel()(login.connectionId);
  const { one } = useVaultKindLabels();
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(login.title);
  const [note, setNote] = useState(login.note);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const locked = busy || saving;

  async function save(change: { title?: string; note?: string; fillWithoutAsking?: boolean }) {
    if (saving) return false;
    setSaving(true);
    setSaveError(null);
    try {
      const request = () =>
        rpc.credentialProviders.saveLogin({ scope, name: login.name, ...change });
      const saved = await (change.fillWithoutAsking
        ? withIdentityConfirmation(request)
        : request());
      await cache.login(saved);
      if (change.title !== undefined) await onSaved();
      return true;
    } catch (err) {
      if (!isIdentityConfirmationRequired(err))
        setSaveError(errorText(err, t`Could not save the credential`));
      return false;
    } finally {
      setSaving(false);
    }
  }

  const secretName = login.title;
  const shownError = saveError ?? error;
  return (
    <div data-testid="vault-provider-login" className="flex flex-col gap-4">
      <SettingsPageHeader
        title={login.title}
        leading={<VaultTile kind="login" title={login.title} />}
        subtitle={label ? t`Login from ${label}` : one.login}
        onBack={() => !locked && onClose()}
      />
      {editing ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save({ title: title.trim(), note: note.trim() }).then(
              (done) => done && setEditing(false),
            );
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor={`${ids}-title`}
              className="text-body-sm font-normal text-muted-foreground"
            >
              <Trans>Name</Trans>
            </Label>
            <Input
              id={`${ids}-title`}
              maxLength={120}
              disabled={locked}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor={`${ids}-note`}
              className="text-body-sm font-normal text-muted-foreground"
            >
              <Trans>When to use</Trans>
            </Label>
            <Input
              id={`${ids}-note`}
              maxLength={200}
              disabled={locked}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={locked}
              onClick={() => {
                setTitle(login.title);
                setNote(login.note);
                setEditing(false);
              }}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              type="submit"
              data-testid="vault-provider-login-save"
              disabled={locked || !title.trim()}
            >
              {saving ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
            </Button>
          </div>
        </form>
      ) : (
        <div>
          <Row label={t`Site`}>{siteHost(login.site)}</Row>
          {login.fields.map((field) => (
            <Row key={field.label} label={field.label} testId="vault-provider-field">
              <span className="text-muted-foreground">
                {field.hidden ? (
                  <Trans>Hidden from the bot</Trans>
                ) : (
                  <Trans>Visible to the bot</Trans>
                )}
              </span>
            </Row>
          ))}
          {login.note ? <Row label={t`When to use`}>{login.note}</Row> : null}
        </div>
      )}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Label htmlFor={`${ids}-ask`} className="text-body font-normal text-foreground">
            <Trans>Fill without asking</Trans>
          </Label>
          <p className="text-body-sm text-muted-foreground">
            <Trans>Login bots only, no approval card</Trans>
          </p>
        </div>
        <Switch
          id={`${ids}-ask`}
          data-testid="vault-provider-fill-without-asking"
          checked={login.fillWithoutAsking}
          disabled={locked}
          onCheckedChange={(checked) => void save({ fillWithoutAsking: checked })}
        />
      </div>
      {shownError ? (
        <p role="alert" className="text-body-sm text-destructive">
          {shownError}
        </p>
      ) : null}
      {confirmingRemove ? (
        <div className="flex flex-col gap-2">
          <p className="text-body-sm text-foreground">
            <Trans>Remove {secretName}? Bots will no longer be able to use it.</Trans>
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="destructive"
              data-testid="vault-item-remove-confirm"
              disabled={locked}
              onClick={() =>
                void onRemove().then(async (done) => {
                  if (done) await cache.reload();
                })
              }
            >
              <Trans>Remove</Trans>
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={locked}
              onClick={() => setConfirmingRemove(false)}
            >
              <Trans>Cancel</Trans>
            </Button>
          </div>
        </div>
      ) : editing ? null : (
        <div className="flex gap-2">
          <Button
            type="button"
            variant="secondary"
            data-testid="vault-item-edit"
            disabled={locked}
            onClick={() => setEditing(true)}
          >
            <Trans>Edit</Trans>
          </Button>
          <span className="flex-1" />
          <Button
            type="button"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            data-testid="vault-item-remove"
            disabled={locked}
            onClick={() => setConfirmingRemove(true)}
          >
            <Trans>Remove</Trans>
          </Button>
        </div>
      )}
      {identityDialog}
    </div>
  );
}

/** Vault → New → Login from a provider: one of its items and one of that item's HTTPS sites. */
function ProviderLoginNewPage({
  scope,
  connectionId,
  onBack,
  onSaved,
}: {
  scope: SettingsScope;
  connectionId: string;
  onBack: () => void;
  /** Reads the vault list again once the login is saved. */
  onSaved: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const ids = useId();
  const rpc = useSpaceRpc();
  const cache = useProviderCache(scope);
  const connection = useCredentialProviders().data?.connections.find(
    (entry) => entry.id === connectionId,
  );
  const items = (connection?.items ?? []).filter((item) => httpsSites(item.urls).length > 0);
  const [itemId, setItemId] = useState("");
  const item = items.find((entry) => entry.id === itemId) ?? items[0];
  const sites = item ? httpsSites(item.urls) : [];
  const [site, setSite] = useState("");
  const chosenSite = sites.includes(site) ? site : sites[0];
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [noteShown, setNoteShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = connection?.label ?? "";

  async function run(action: () => Promise<void>, fallback?: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    run(async () => {
      if (!item || !chosenSite) return;
      const saved = await rpc.credentialProviders.saveLogin({
        scope,
        connectionId,
        itemId: item.id,
        site: chosenSite,
        // An empty name saves the item's own title, as the field shows.
        title: title.trim() || item.title.slice(0, 120),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      await cache.login(saved);
      await onSaved();
      onBack();
    }, t`Could not save the credential`);

  const refresh = () =>
    run(async () => {
      try {
        await cache.connection(await rpc.credentialProviders.sync({ connectionId }));
      } catch (err) {
        if (connection && neverAnswered(connection, err))
          throw new Error(
            t`Your provider hasn't paired yet. Run the pairing command, then try again.`,
          );
        throw err;
      }
    });

  return (
    <form
      data-testid="vault-provider-login-new"
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <SettingsPageHeader
        title={t`New login`}
        subtitle={label ? t`Login from ${label}` : undefined}
        onBack={() => !busy && onBack()}
      />
      {item ? (
        <>
          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor={`${ids}-item`}
              className="text-body-sm font-normal text-muted-foreground"
            >
              <Trans>Item</Trans>
            </Label>
            <OptionSelect
              id={`${ids}-item`}
              data-testid="vault-provider-item"
              disabled={busy}
              value={item.id}
              options={items.map((entry) => ({ value: entry.id, label: entry.title }))}
              onValueChange={setItemId}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor={`${ids}-site`}
              className="text-body-sm font-normal text-muted-foreground"
            >
              <Trans>Site</Trans>
            </Label>
            <OptionSelect
              id={`${ids}-site`}
              data-testid="vault-provider-site"
              disabled={busy || sites.length < 2}
              value={chosenSite ?? null}
              options={sites.map((entry) => ({ value: entry, label: entry }))}
              onValueChange={setSite}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor={`${ids}-title`}
              className="text-body-sm font-normal text-muted-foreground"
            >
              <Trans>Name</Trans>
            </Label>
            <Input
              id={`${ids}-title`}
              data-testid="vault-provider-title"
              maxLength={120}
              autoComplete="off"
              disabled={busy}
              placeholder={item.title}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          {noteShown ? (
            <div className="flex flex-col gap-1.5">
              <Label
                htmlFor={`${ids}-note`}
                className="text-body-sm font-normal text-muted-foreground"
              >
                <Trans>When to use</Trans>
              </Label>
              <Input
                id={`${ids}-note`}
                maxLength={200}
                disabled={busy}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          ) : (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="self-start px-0 text-muted-foreground"
              onClick={() => setNoteShown(true)}
            >
              <Trans>Add a note</Trans>
            </Button>
          )}
        </>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <p className="text-body-sm text-muted-foreground">
            <Trans>No items yet.</Trans>
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="vault-provider-refresh"
            disabled={busy || !connection}
            onClick={() => void refresh()}
          >
            <Trans>Refresh items</Trans>
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="mt-1 flex justify-end">
        <Button
          type="submit"
          data-testid="vault-provider-login-create"
          disabled={!item || !chosenSite || busy}
        >
          {busy ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
        </Button>
      </div>
    </form>
  );
}
