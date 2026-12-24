import { Trans, useLingui } from "@lingui/react/macro";
import { useProviderConnectDraft, useProviderGrant } from "@rakazo/chat-ui/settings";
import type {
  CredentialProviderConnection,
  CredentialProvidersStatus,
  ProviderConnectInput,
  ProviderGrant,
  ProviderSharing,
  SettingsScope,
} from "@rakazo/contracts";
import {
  CREDENTIAL_PROVIDER_LIMIT,
  isIdentityConfirmationRequired,
  neverAnswered,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  FormActions,
  Input,
  OptionSelect,
  SectionHeading,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, MoreHorizontal, Plus, RefreshCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useCopyText } from "../../lib/copy-text";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { useIdentityConfirmation } from "../account/ConfirmIdentityDialog";
import { ConfirmDialog } from "../ConfirmDialog";
import { AgentAccessControl } from "../integrations/agent-access";
import { passwordManagerIgnore } from "../vault/password-manager-ignore";
import { useCredentialProviders, useProviderCache } from "./queries";

/**
 * Vault → Credential providers: password managers the person connects, which bots may
 * fill saved logins from. Shown only where the deployment names a provider for this person.
 */
export function CredentialProvidersSection({ scope }: { scope: SettingsScope }) {
  const status = useCredentialProviders().data;
  // Connections belong to the person, not a Space, so they are managed in the account's vault.
  if (scope !== "account" || !status?.available) return null;
  return <Providers status={status} />;
}

type Action =
  | { kind: "share"; connection: CredentialProviderConnection; grant: ProviderGrant }
  | { kind: "pair" | "refresh" | "disconnect"; connection: CredentialProviderConnection };

function Providers({ status }: { status: CredentialProvidersStatus }) {
  const { t } = useLingui();
  const cache = useProviderCache();
  const vaultList = useSpaceQueries().vault.list.key();
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  const [adding, setAdding] = useState(false);
  // Shown once, never cached or stored; it goes when the section does.
  const [pairing, setPairing] = useState<{ connectionId: string; text: string } | null>(null);
  const [disconnecting, setDisconnecting] = useState<CredentialProviderConnection | null>(null);
  const connect = useSave({
    sensitive: true,
    save: (input: ProviderConnectInput, rpc) =>
      withIdentityConfirmation(() => rpc.credentialProviders.connect(input)),
    stale: (input) => ("token" in input ? [cache.root, vaultList] : []),
    onSaved: async (connection) => {
      if (!connection.tokenAuth) await cache.connection(connection);
      setAdding(false);
    },
  });
  const action = useSave({
    save: async (
      input: Action,
      rpc,
    ): Promise<{ connection?: CredentialProviderConnection; pairing?: string }> => {
      const { credentialProviders } = rpc;
      const connectionId = input.connection.id;
      if (input.kind === "share")
        return {
          connection: await withIdentityConfirmation(() =>
            credentialProviders.sync({ connectionId, grant: input.grant }),
          ),
        };
      if (input.kind === "refresh")
        return { connection: await credentialProviders.sync({ connectionId }) };
      if (input.kind === "disconnect") {
        await credentialProviders.disconnect({ connectionId });
        return {};
      }
      const created = await withIdentityConfirmation(() =>
        credentialProviders.createPairing({ connectionId }),
      );
      return { pairing: created.pairing };
    },
    stale: (input) => (input.kind === "pair" ? [cache.root] : [cache.root, vaultList]),
    onSaved: async (saved, input) => {
      if (saved.connection) await cache.connection(saved.connection);
      if (input.kind === "pair" && saved.pairing)
        setPairing({ connectionId: input.connection.id, text: saved.pairing });
      if (input.kind === "disconnect") {
        if (pairing?.connectionId === input.connection.id) setPairing(null);
        setDisconnecting(null);
      }
    },
  });
  const busy = action.pending || connect.pending;
  const failed = action.error ?? (adding && !disconnecting && connect.error);
  // Closing the confirmation is a choice, not a failure.
  const error =
    !failed || isIdentityConfirmationRequired(failed)
      ? null
      : action.input?.kind === "refresh" && neverAnswered(action.input.connection, failed)
        ? t`Your provider hasn't paired yet. Run the pairing command, then try again.`
        : errorText(failed);

  const name = disconnecting?.label ?? "";
  return (
    <section data-testid="credential-providers" className="space-y-3 border-t border-border pt-6">
      <div className="flex items-center justify-between gap-3">
        <SectionHeading variant="heading">
          <Trans>Credential providers</Trans>
        </SectionHeading>
        {(status.origins.length > 0 || status.tokenProviders?.length) &&
        status.connections.length < CREDENTIAL_PROVIDER_LIMIT &&
        !adding ? (
          <Button
            type="button"
            variant="secondary"
            data-testid="credential-provider-add"
            disabled={busy}
            onClick={() => {
              action.reset();
              connect.reset();
              setAdding(true);
            }}
          >
            <Plus data-icon="inline-start" />
            <Trans>Connect</Trans>
          </Button>
        ) : null}
      </div>
      {adding ? (
        <ConnectForm
          status={status}
          busy={busy}
          onCancel={() => setAdding(false)}
          onConnect={(input) => {
            action.reset();
            connect.run(input);
          }}
        />
      ) : null}
      {status.connections.map((connection) => (
        <ConnectionCard
          key={connection.id}
          connection={connection}
          busy={busy}
          pairing={pairing?.connectionId === connection.id ? pairing.text : null}
          onPair={() => action.run({ kind: "pair", connection })}
          onPairingDone={() => setPairing(null)}
          onRefresh={() => action.run({ kind: "refresh", connection })}
          onShare={(grant) => action.run({ kind: "share", connection, grant })}
          onDisconnect={() => {
            action.reset();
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
            action.reset();
          }}
          title={t`Disconnect ${name}?`}
          description={
            disconnecting.tokenAuth
              ? t`Bots will no longer be able to use logins from this vault. Remember to revoke the token in your password manager.`
              : t`Its logins stop filling. Also run your provider's unpair command.`
          }
          busy={busy}
          error={error}
          onConfirm={() => action.run({ kind: "disconnect", connection: disconnecting })}
          confirmLabel={<Trans>Disconnect</Trans>}
        />
      ) : null}
      {identityDialog}
    </section>
  );
}

function ConnectForm({
  status,
  busy,
  onCancel,
  onConnect,
}: {
  status: CredentialProvidersStatus;
  busy: boolean;
  onCancel: () => void;
  onConnect: (input: ProviderConnectInput) => void;
}) {
  const { t } = useLingui();
  const ids = useId();
  const { options, choice, pick, tokenAuth, text, setText, input } =
    useProviderConnectDraft(status);
  const label = tokenAuth ? t`Service account token` : t`Name`;
  return (
    <form
      data-testid="credential-provider-connect"
      className="flex flex-col gap-3 rounded-xl bg-muted/50 p-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (input && !busy) onConnect(input);
      }}
    >
      {options.length > 1 ? (
        <OptionSelect
          aria-label={status.tokenProviders?.length ? t`Provider` : t`Address`}
          disabled={busy}
          value={choice?.value ?? ""}
          options={options}
          onValueChange={pick}
        />
      ) : (
        <p className="break-all text-body-sm font-medium">{choice?.label}</p>
      )}
      <Input
        key={tokenAuth ? "token" : "label"}
        id={`${ids}-label`}
        aria-label={label}
        placeholder={label}
        type={tokenAuth ? "password" : "text"}
        {...passwordManagerIgnore}
        autoFocus
        maxLength={tokenAuth ? 8192 : 64}
        autoComplete="off"
        disabled={busy}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      {tokenAuth ? (
        <p className="text-body-sm text-muted-foreground">
          <Trans>
            Paste a read-only token scoped to a single vault. Bots can sign in with any login in
            that vault.
          </Trans>
        </p>
      ) : null}
      <FormActions>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          type="submit"
          size="sm"
          data-testid="credential-provider-connect-save"
          disabled={!input || busy}
        >
          <Trans>Connect</Trans>
        </Button>
      </FormActions>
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
  onShare,
  onDisconnect,
}: {
  connection: CredentialProviderConnection;
  busy: boolean;
  pairing: string | null;
  onPair: () => void;
  onPairingDone: () => void;
  onRefresh: () => void;
  onShare: (grant: ProviderGrant) => void;
  onDisconnect: () => void;
}) {
  const { t } = useLingui();
  const synced = connection.syncedAt ? formatRelativeTime(connection.syncedAt) : null;
  const state = !connection.allowed
    ? t`Not available here`
    : connection.initialSyncFailed
      ? t`Sync failed`
      : connection.paired
        ? synced
          ? t`Last synced ${synced}`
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
          <span
            className="line-clamp-2 break-words text-body font-medium text-foreground"
            title={connection.label}
          >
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
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={t`Refresh`}
            title={t`Refresh`}
            data-testid="credential-provider-refresh"
            disabled={busy}
            onClick={onRefresh}
          >
            <RefreshCw />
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
            {connection.allowed &&
            connection.paired &&
            !connection.tokenAuth &&
            !(connection.sharing && "selected" in connection.sharing) ? (
              <DropdownMenuItem data-testid="credential-provider-pair-again" onClick={onPair}>
                <Trans>Pair</Trans>
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              data-testid="credential-provider-disconnect"
              variant="destructive"
              onClick={onDisconnect}
            >
              <Trans>Disconnect</Trans>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {connection.allowed && connection.paired && connection.sharing && !pairing ? (
        <SharedCollection sharing={connection.sharing} busy={busy} onShare={onShare} />
      ) : null}
      {pairing ? <PairingString key={pairing} text={pairing} onDone={onPairingDone} /> : null}
    </div>
  );
}

function SharedCollection({
  sharing,
  busy,
  onShare,
}: {
  sharing: ProviderSharing;
  busy: boolean;
  onShare: (grant: ProviderGrant) => void;
}) {
  const { t } = useLingui();
  const roster = useQuery(useSpaceQueries().vault.bots.queryOptions());
  const { collectionId, setPicked, access, setAccess, bots, grant, names } = useProviderGrant(
    sharing,
    roster.data,
  );
  return (
    <div className="flex flex-col gap-2 border-t border-border px-3.5 py-2.5 text-body-sm">
      {"selected" in sharing ? (
        <p className="break-words">
          {sharing.selected.name}
          <span className="block text-muted-foreground">
            {sharing.bots === "any" ? t`All bots` : names || t`Chosen bots`}
          </span>
        </p>
      ) : !sharing.choices.length ? (
        <Trans>No collections available</Trans>
      ) : (
        <>
          <OptionSelect
            aria-label={t`Collection`}
            placeholder={t`Choose a collection`}
            value={collectionId ?? null}
            options={sharing.choices.map(({ id, name }) => ({ value: id, label: name }))}
            disabled={busy}
            onValueChange={setPicked}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            {bots.length ? (
              <AgentAccessControl
                withOneBot
                bots={bots}
                access={access}
                onChange={setAccess}
                disabled={busy}
              />
            ) : (
              <span className="text-muted-foreground">
                {roster.isPending
                  ? t`Loading…`
                  : roster.error
                    ? errorText(roster.error)
                    : t`No bots available`}
              </span>
            )}
            <Button
              type="button"
              size="sm"
              disabled={busy || !grant}
              onClick={() => grant && onShare(grant)}
            >
              <Trans>Share logins</Trans>
            </Button>
          </div>
        </>
      )}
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
      if (wrote.current)
        void bestEffort("clear pairing string", navigator.clipboard?.writeText?.(""));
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
      <FormActions>
        <Button type="button" variant="secondary" size="sm" onClick={onDone}>
          <Trans>Done</Trans>
        </Button>
      </FormActions>
    </div>
  );
}
