import { Trans, useLingui } from "@lingui/react/macro";
import type {
  CredentialProviderConnection,
  CredentialProvidersStatus,
  SettingsScope,
} from "@rakazo/contracts";
import { CREDENTIAL_PROVIDER_LIMIT, isIdentityConfirmationRequired } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  OptionSelect,
  SectionHeading,
  Switch,
} from "@rakazo/ui-web";
import { Check, Copy, MoreHorizontal, Plus } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useCopyText } from "../../lib/copy-text";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useIdentityConfirmation } from "../account/ConfirmIdentityDialog";
import { ConfirmDialog } from "../ConfirmDialog";
import { neverAnswered, useCredentialProviders, useProviderCache } from "./queries";

/**
 * Vault → Credential providers: password managers the person runs themselves, which bots may
 * fill saved logins from. Shown only where the deployment names a provider for this person.
 */
export function CredentialProvidersSection({ scope }: { scope: SettingsScope }) {
  const status = useCredentialProviders().data;
  // Connections belong to the person, not a Space, so they are managed in the account's vault.
  if (scope !== "account" || !status?.available) return null;
  return <Providers status={status} />;
}

function Providers({ status }: { status: CredentialProvidersStatus }) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const cache = useProviderCache();
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Shown once, never cached or stored; it goes when the section does.
  const [pairing, setPairing] = useState<{ connectionId: string; text: string } | null>(null);
  const [disconnecting, setDisconnecting] = useState<CredentialProviderConnection | null>(null);

  async function act(action: () => Promise<unknown>) {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (err) {
      // Closing the confirmation is a choice, not a failure.
      if (!isIdentityConfirmationRequired(err)) setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const pair = (connection: CredentialProviderConnection) =>
    void act(async () => {
      const { pairing: text } = await withIdentityConfirmation(() =>
        rpc.credentialProviders.createPairing({ connectionId: connection.id }),
      );
      setPairing({ connectionId: connection.id, text });
      await cache.reload();
    });

  const refreshItems = (connection: CredentialProviderConnection) =>
    void act(async () => {
      try {
        await cache.connection(await rpc.credentialProviders.sync({ connectionId: connection.id }));
      } catch (err) {
        if (neverAnswered(connection, err))
          throw new Error(
            t`Your provider hasn't paired yet. Run the pairing command, then try again.`,
          );
        throw err;
      }
    });

  const setStrict = (connection: CredentialProviderConnection, strict: boolean) =>
    void act(async () => {
      const change = () =>
        rpc.credentialProviders.setStrict({ connectionId: connection.id, strict });
      await cache.connection(await (strict ? change() : withIdentityConfirmation(change)));
    });

  async function disconnect(connection: CredentialProviderConnection) {
    const done = await act(async () => {
      await rpc.credentialProviders.disconnect({ connectionId: connection.id });
      if (pairing?.connectionId === connection.id) setPairing(null);
      await cache.reload();
    });
    if (done) setDisconnecting(null);
  }

  const name = disconnecting?.label ?? "";
  return (
    <section data-testid="credential-providers" className="space-y-2 pt-2">
      <div className="flex items-center justify-between gap-2">
        <SectionHeading variant="label">
          <Trans>Credential providers</Trans>
        </SectionHeading>
        {status.connections.length < CREDENTIAL_PROVIDER_LIMIT && !adding ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="credential-provider-add"
            className="text-muted-foreground"
            disabled={busy}
            onClick={() => {
              setError(null);
              setAdding(true);
            }}
          >
            <Plus />
            <Trans>Connect</Trans>
          </Button>
        ) : null}
      </div>
      {adding ? (
        <ConnectForm
          origins={status.origins}
          busy={busy}
          onCancel={() => setAdding(false)}
          onConnect={(label, origin) =>
            void act(async () => {
              await cache.connection(await rpc.credentialProviders.connect({ label, origin }));
              setAdding(false);
            })
          }
        />
      ) : null}
      {status.connections.map((connection) => (
        <ConnectionCard
          key={connection.id}
          connection={connection}
          busy={busy}
          pairing={pairing?.connectionId === connection.id ? pairing.text : null}
          onPair={() => pair(connection)}
          onPairingDone={() => setPairing(null)}
          onRefresh={() => refreshItems(connection)}
          onStrict={(strict) => setStrict(connection, strict)}
          onDisconnect={() => {
            setError(null);
            setDisconnecting(connection);
          }}
        />
      ))}
      {error && !disconnecting ? (
        <p role="alert" className="text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
      {disconnecting ? (
        <ConfirmDialog
          onCancel={() => {
            setDisconnecting(null);
            setError(null);
          }}
          title={t`Disconnect ${name}?`}
          description={t`Its logins stop filling. Also run your provider's unpair command.`}
          busy={busy}
          error={error}
          onConfirm={() => void disconnect(disconnecting)}
          confirmLabel={<Trans>Disconnect</Trans>}
        />
      ) : null}
      {identityDialog}
    </section>
  );
}

function ConnectForm({
  origins,
  busy,
  onCancel,
  onConnect,
}: {
  origins: string[];
  busy: boolean;
  onCancel: () => void;
  onConnect: (label: string, origin: string) => void;
}) {
  const { t } = useLingui();
  const ids = useId();
  const [label, setLabel] = useState("");
  const [origin, setOrigin] = useState(origins[0] ?? "");
  const ready = label.trim().length > 0 && origin.length > 0;
  return (
    <form
      data-testid="credential-provider-connect"
      className="flex flex-col gap-3 rounded-xl bg-muted/50 p-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) onConnect(label.trim(), origin);
      }}
    >
      <Input
        id={`${ids}-label`}
        aria-label={t`Name`}
        placeholder={t`Name`}
        autoFocus
        maxLength={64}
        autoComplete="off"
        disabled={busy}
        value={label}
        onChange={(event) => setLabel(event.target.value)}
      />
      {origins.length > 1 ? (
        <OptionSelect
          aria-label={t`Address`}
          disabled={busy}
          value={origin}
          options={origins.map((entry) => ({ value: entry, label: entry }))}
          onValueChange={setOrigin}
        />
      ) : (
        <p className="break-all font-mono text-label text-muted-foreground">{origin}</p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          type="submit"
          size="sm"
          data-testid="credential-provider-connect-save"
          disabled={!ready || busy}
        >
          <Trans>Connect</Trans>
        </Button>
      </div>
    </form>
  );
}

function ConnectionCard({
  connection,
  busy,
  pairing,
  onPair,
  onPairingDone,
  onRefresh,
  onStrict,
  onDisconnect,
}: {
  connection: CredentialProviderConnection;
  busy: boolean;
  pairing: string | null;
  onPair: () => void;
  onPairingDone: () => void;
  onRefresh: () => void;
  onStrict: (strict: boolean) => void;
  onDisconnect: () => void;
}) {
  const { t } = useLingui();
  const ids = useId();
  const synced = connection.syncedAt ? formatRelativeTime(connection.syncedAt) : null;
  const state = !connection.allowed
    ? t`Not available here`
    : connection.paired
      ? synced
        ? t`Connected · Last synced ${synced}`
        : // Paired here, but the provider has not answered yet (it may not have the string).
          t`Waiting for your provider`
      : t`Not connected`;
  return (
    <div
      data-testid="credential-provider"
      data-connection={connection.id}
      className="overflow-hidden rounded-xl bg-muted/50"
    >
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body font-medium text-foreground">
            {connection.label}
          </span>
          <span
            data-testid="credential-provider-state"
            className={`block truncate text-body-sm ${connection.allowed ? "text-muted-foreground" : "text-destructive"}`}
          >
            {state}
          </span>
        </span>
        {connection.allowed && !connection.paired ? (
          <Button
            type="button"
            size="sm"
            data-testid="credential-provider-pair"
            disabled={busy}
            onClick={onPair}
          >
            <Trans>Pair</Trans>
          </Button>
        ) : null}
        {connection.allowed && connection.paired ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="credential-provider-refresh"
            disabled={busy}
            onClick={onRefresh}
          >
            <Trans>Refresh items</Trans>
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t`More`}
            data-testid="credential-provider-more"
            disabled={busy}
            render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground" />}
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto min-w-44">
            {connection.allowed && connection.paired ? (
              <DropdownMenuItem data-testid="credential-provider-pair-again" onClick={onPair}>
                <Trans>Pair</Trans>
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              data-testid="credential-provider-disconnect"
              className="text-destructive"
              onClick={onDisconnect}
            >
              <Trans>Disconnect</Trans>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {pairing ? <PairingString text={pairing} onDone={onPairingDone} /> : null}
      <div className="flex min-h-11 items-center justify-between gap-3 border-t border-border px-3.5 py-2">
        <label htmlFor={`${ids}-strict`} className="text-body text-foreground">
          <Trans>Only fill on login bots</Trans>
        </label>
        <Switch
          id={`${ids}-strict`}
          data-testid="credential-provider-strict"
          size="sm"
          checked={connection.strict}
          disabled={busy}
          onCheckedChange={onStrict}
        />
      </div>
    </div>
  );
}

/**
 * The pairing string, shown this once with a copy button; it can't be shown again. A copy made
 * here is cleared from the clipboard on Done or when the string goes away.
 */
function PairingString({ text, onDone }: { text: string; onDone: () => void }) {
  const { t } = useLingui();
  const [copied, copy] = useCopyText();
  const wrote = useRef(false);
  const [copiedOnce, setCopiedOnce] = useState(false);
  useEffect(
    () => () => {
      if (wrote.current) void navigator.clipboard?.writeText?.("").catch(() => undefined);
    },
    [],
  );
  return (
    <div
      data-testid="credential-provider-pairing"
      className="flex flex-col gap-2 border-t border-border px-3.5 py-2.5"
    >
      <p className="text-body-sm text-muted-foreground">
        <Trans>Paste this into your provider's pairing command. It won't be shown again.</Trans>
      </p>
      <div className="flex items-start gap-2">
        <code
          data-testid="credential-provider-pairing-text"
          className="min-w-0 flex-1 break-all rounded-md bg-background px-2 py-1.5 font-mono text-label text-foreground"
        >
          {text}
        </code>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={copied ? t`Copied` : t`Copy`}
          className="shrink-0 text-muted-foreground"
          onClick={() => {
            wrote.current = true;
            setCopiedOnce(true);
            void copy(text);
          }}
        >
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
        </Button>
      </div>
      {copiedOnce ? (
        <p className="text-body-sm text-muted-foreground">
          <Trans>Done clears what you copied from the clipboard.</Trans>
        </p>
      ) : null}
      <Button type="button" variant="secondary" size="sm" className="self-end" onClick={onDone}>
        <Trans>Done</Trans>
      </Button>
    </div>
  );
}
