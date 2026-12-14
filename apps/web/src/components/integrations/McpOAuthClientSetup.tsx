import type { McpServer } from "@autobots/contracts";
import type { McpOAuthIssuerHint } from "@autobots/core";
import { mcpOAuthIssuerHint, remoteMcpServerEdit, remoteMcpServerUpdate } from "@autobots/core";
import { Button, Field, FieldLabel, Input } from "@autobots/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useId, useState } from "react";
import { useCopyText } from "../../lib/copy-text";
import { connectMcpOauth, mcpOAuthRedirectUri } from "../../lib/integrations/mcp-connect";
import { useSave } from "../../lib/query/query";
import { selectedSpaceId } from "../../lib/query/rpc";
import { useBoundSpaceId } from "../../lib/query/space-rpc";
import type { ErrorDetails } from "../../lib/query/user-error";
import { errorDetails } from "../../lib/query/user-error";
import { ErrorNotice } from "../ErrorNotice";

/** Inline setup form for an MCP server whose authorization server requires a pre-registered OAuth client. */
export function McpOAuthClientSetup({
  server,
  authorizationServer,
  onSaved,
  onCancel,
}: {
  server: McpServer;
  authorizationServer?: string | null;
  onSaved: () => Promise<unknown>;
  onCancel?: () => void;
}) {
  const { t } = useLingui();
  const baseId = useId();
  const boundSpaceId = useBoundSpaceId();
  const [clientId, setClientId] = useState(server.oauthClientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [cancelledNotice, setCancelledNotice] = useState<ErrorDetails | null>(null);

  const hint = mcpOAuthIssuerHint(authorizationServer ?? server.oauthAuthorizationServer);
  const redirectUri = server.oauthRedirectUri ?? mcpOAuthRedirectUri();
  const trimmedId = clientId.trim();
  const keepsStoredSecret = Boolean(server.oauthClientId && trimmedId === server.oauthClientId);
  const missingSecret = Boolean(hint?.requiresClientSecret && !clientSecret && !keepsStoredSecret);

  const saveAndSignIn = useSave({
    save: async (
      input: { clientId: string; clientSecret: string; spaceId: string | null },
      client,
    ) => {
      const config = remoteMcpServerUpdate(server, {
        ...remoteMcpServerEdit(server),
        oauthClientId: input.clientId,
        oauthClientSecret: input.clientSecret,
      });
      if (config && config.oauthClient !== undefined) {
        await client.mcp.servers.update({ id: server.id, config });
      }
      // Sign in for the Space the client was saved in, whatever is selected by then.
      return connectMcpOauth(server.id, input.spaceId);
    },
    // A cancelled sign-in keeps the form open with its notice; the client is saved either way.
    onSaved: async (result) => {
      if (result === "cancelled") {
        setCancelledNotice(errorDetails(t`Sign-in cancelled. Try again.`));
        return;
      }
      await onSaved();
    },
  });

  const canSubmit = Boolean(trimmedId) && !missingSecret && !saveAndSignIn.pending;
  const error = saveAndSignIn.error
    ? errorDetails(saveAndSignIn.error, t`Could not sign in`)
    : cancelledNotice;

  return (
    <form
      data-testid="mcp-oauth-client-setup"
      className="mt-3 space-y-3 border-t border-border/60 pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) return;
        setCancelledNotice(null);
        saveAndSignIn.run({
          clientId: trimmedId,
          clientSecret,
          spaceId: boundSpaceId === undefined ? selectedSpaceId() : boundSpaceId,
        });
      }}
    >
      <McpRedirectUriField id={`${baseId}-redirect`} value={redirectUri} />
      <McpOAuthIssuerLink hint={hint} />
      <Field>
        <FieldLabel htmlFor={`${baseId}-client-id`}>
          <Trans>Client ID</Trans>
        </FieldLabel>
        <Input
          id={`${baseId}-client-id`}
          autoComplete="off"
          value={clientId}
          disabled={saveAndSignIn.pending}
          onChange={(event) => {
            saveAndSignIn.reset();
            setCancelledNotice(null);
            setClientId(event.target.value);
          }}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${baseId}-client-secret`}>
          {hint?.requiresClientSecret ? (
            <Trans>Client secret</Trans>
          ) : (
            <Trans>Client secret (optional)</Trans>
          )}
        </FieldLabel>
        <Input
          id={`${baseId}-client-secret`}
          type="password"
          autoComplete="new-password"
          value={clientSecret}
          disabled={saveAndSignIn.pending}
          placeholder={keepsStoredSecret ? t`Stored encrypted` : undefined}
          onChange={(event) => {
            saveAndSignIn.reset();
            setCancelledNotice(null);
            setClientSecret(event.target.value);
          }}
        />
      </Field>
      {error ? <ErrorNotice error={error} /> : null}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {saveAndSignIn.pending ? <Trans>Connecting…</Trans> : <Trans>Save and sign in</Trans>}
        </Button>
        {onCancel ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saveAndSignIn.pending}
            onClick={onCancel}
          >
            <Trans>Cancel</Trans>
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** The deployment's OAuth callback, to paste into a client's allowed redirect URIs. */
export function McpRedirectUriField({ id, value }: { id: string; value: string }) {
  const { t } = useLingui();
  const [copied, copy] = useCopyText();
  return (
    <Field>
      <FieldLabel htmlFor={id}>
        <Trans>Redirect URI</Trans>
      </FieldLabel>
      <div className="flex items-center gap-1.5">
        <Input
          id={id}
          readOnly
          value={value}
          onFocus={(event) => event.target.select()}
          className="min-w-0 flex-1 font-mono text-label"
        />
        <Button
          type="button"
          variant="secondary"
          size="icon"
          aria-label={copied ? t`Copied` : t`Copy redirect URI`}
          onClick={() => copy(value)}
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      </div>
    </Field>
  );
}

/** A link to create an OAuth client in a known issuer's console. */
export function McpOAuthIssuerLink({ hint }: { hint: McpOAuthIssuerHint | undefined }) {
  if (!hint) return null;
  return (
    <div>
      <a
        href={hint.helpUrl}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 text-body-sm text-muted-foreground underline hover:text-foreground"
      >
        <Trans>Create {hint.name} OAuth client</Trans>
        <ArrowUpRight className="size-3.5" aria-hidden="true" />
      </a>
    </div>
  );
}
