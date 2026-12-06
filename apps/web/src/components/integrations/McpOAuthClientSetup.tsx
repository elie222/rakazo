import { Trans, useLingui } from "@lingui/react/macro";
import type { McpServer } from "@rakazo/contracts";
import {
  mcpOAuthIssuerHint,
  remoteMcpServerChanged,
  remoteMcpServerEdit,
  remoteMcpServerUpdate,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Button, Field, FieldDescription, FieldLabel, Input } from "@rakazo/ui-web";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useId, useState } from "react";
import { useCopyText } from "../../lib/copy-text";
import type { McpOauthResult } from "../../lib/integrations/mcp-connect";
import { connectMcpOauth, mcpOAuthRedirectUri } from "../../lib/integrations/mcp-connect";
import { useSave } from "../../lib/query/query";
import { useBoundSpaceId } from "../../lib/query/space-rpc";
import { errorDetails } from "../../lib/query/user-error";
import { ErrorNotice } from "../ErrorNotice";

/** Read-only OAuth callback URL with one-click copy for registering an external client. */
export function McpOAuthRedirectUriField({ id, value }: { id?: string; value?: string }) {
  const { t } = useLingui();
  const [copied, copy, copyFailed] = useCopyText();
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const uri = value ?? mcpOAuthRedirectUri();

  return (
    <Field>
      <FieldLabel htmlFor={inputId}>
        <Trans>Redirect URI</Trans>
      </FieldLabel>
      <div className="flex items-center gap-2">
        <Input
          id={inputId}
          readOnly
          className="min-w-0 flex-1 font-mono text-body-sm"
          value={uri}
          onFocus={(e) => e.target.select()}
        />
        <Button
          type="button"
          size="icon"
          variant="secondary"
          aria-label={copied ? t`Copied` : t`Copy Redirect URI`}
          onClick={() => void copy(uri)}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </Button>
      </div>
      {copyFailed ? (
        <FieldDescription>
          <Trans>Select the URI above to copy it manually.</Trans>
        </FieldDescription>
      ) : null}
    </Field>
  );
}

/** External setup console link for known OAuth authorization servers. */
export function McpOAuthIssuerHelpLink({
  authorizationServer,
}: {
  authorizationServer?: string | null;
}) {
  const hint = mcpOAuthIssuerHint(authorizationServer);
  if (!hint) return null;

  return (
    <div>
      <a
        href={hint.helpUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-body-sm font-medium text-foreground underline underline-offset-4 hover:opacity-80"
      >
        <Trans>Create {hint.name} OAuth client</Trans>
        <ArrowUpRight size={14} aria-hidden="true" />
      </a>
    </div>
  );
}

/** Inline OAuth client credential form paired with sign-in for servers lacking dynamic registration. */
export function McpOAuthClientSetup({
  server,
  authorizationServer,
  disabled = false,
  onSavedClient,
  onConnected,
  onCancel,
}: {
  server: McpServer;
  authorizationServer?: string | null;
  disabled?: boolean;
  onSavedClient?: () => Promise<void> | void;
  onConnected?: (result: McpOauthResult) => Promise<void> | void;
  onCancel?: () => void;
}) {
  const { t } = useLingui();
  const spaceId = useBoundSpaceId();
  const baseId = useId();
  const [clientId, setClientId] = useState(server.oauthClientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const issuer = authorizationServer ?? server.oauthAuthorizationServer;
  const hint = mcpOAuthIssuerHint(issuer);

  const save = useSave({
    save: async (next: { clientId: string; clientSecret: string }, client) => {
      const edit = {
        ...remoteMcpServerEdit(server),
        oauthClientId: next.clientId,
        oauthClientSecret: next.clientSecret,
      };
      const config = remoteMcpServerUpdate(server, edit);
      if (config && remoteMcpServerChanged(server, edit)) {
        await client.mcp.servers.update({ id: server.id, config });
        if (onSavedClient) {
          await bestEffort("mcp oauth client refresh", Promise.resolve(onSavedClient()));
        }
      }
      const result = await connectMcpOauth(server.id, spaceId);
      if (result === "cancelled") {
        throw new Error(t`Sign-in cancelled. Try again.`);
      }
      return result;
    },
    onSaved: async (result) => {
      setClientSecret("");
      if (onConnected) {
        await bestEffort("mcp oauth onConnected", Promise.resolve(onConnected(result)));
      }
    },
  });

  const busy = disabled || save.pending;

  return (
    <form
      className="mt-3 space-y-3 rounded-lg border border-border bg-muted/30 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!clientId.trim() || busy) return;
        void save.run({ clientId, clientSecret });
      }}
    >
      <McpOAuthRedirectUriField
        id={`${baseId}-redirect-uri`}
        value={server.oauthRedirectUri ?? mcpOAuthRedirectUri()}
      />
      <McpOAuthIssuerHelpLink authorizationServer={issuer} />
      <Field>
        <FieldLabel htmlFor={`${baseId}-client-id`}>
          <Trans>OAuth client ID</Trans>
        </FieldLabel>
        <Input
          id={`${baseId}-client-id`}
          autoComplete="off"
          disabled={busy}
          value={clientId}
          onChange={(e) => {
            if (save.error) save.reset();
            setClientId(e.target.value);
          }}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${baseId}-client-secret`}>
          {hint?.requiresClientSecret && !server.oauthClientId ? (
            <Trans>OAuth client secret</Trans>
          ) : (
            <Trans>OAuth client secret (optional)</Trans>
          )}
        </FieldLabel>
        <Input
          id={`${baseId}-client-secret`}
          type="password"
          autoComplete="new-password"
          disabled={busy}
          value={clientSecret}
          placeholder={server.oauthClientId ? t`Stored encrypted` : undefined}
          onChange={(e) => {
            if (save.error) save.reset();
            setClientSecret(e.target.value);
          }}
        />
      </Field>
      {save.error ? <ErrorNotice error={errorDetails(save.error, t`Could not sign in`)} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || !clientId.trim()}>
          {save.pending ? <Trans>Connecting…</Trans> : <Trans>Save and sign in</Trans>}
        </Button>
        {onCancel ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
        ) : null}
      </div>
    </form>
  );
}
