import { Trans, useLingui } from "@lingui/react/macro";
import { useOAuthClientSignIn } from "@rakazo/chat-ui/hooks";
import type { McpServer, RpcInput } from "@rakazo/contracts";
import type { McpOAuthIssuerHint } from "@rakazo/core";
import { MCP_OAUTH_CLIENT_GUIDE_URL, mcpOAuthIssuerHint } from "@rakazo/core";
import { Button, Field, FieldLabel, FormActions, Input } from "@rakazo/ui-web";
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
  botId,
  card,
  authorizationServer,
  onSaved,
  onCancel,
}: {
  server: McpServer;
  botId?: string;
  card?: RpcInput<"mcp/oauth/begin">["card"];
  authorizationServer?: string | null;
  onSaved: () => Promise<unknown>;
  onCancel?: () => void;
}) {
  const { t } = useLingui();
  const baseId = useId();
  const boundSpaceId = useBoundSpaceId();
  const { saveClient, cancelSignIn, storedClientId } = useOAuthClientSignIn(server, card);
  const [clientId, setClientId] = useState(server.oauthClientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [cancelledNotice, setCancelledNotice] = useState<ErrorDetails | null>(null);

  const hint = mcpOAuthIssuerHint(authorizationServer ?? server.oauthAuthorizationServer);
  const redirectUri = server.oauthRedirectUri ?? mcpOAuthRedirectUri();
  const trimmedId = clientId.trim();
  const keepsStoredSecret = Boolean(storedClientId && trimmedId === storedClientId);
  const missingSecret = Boolean(hint?.requiresClientSecret && !clientSecret && !keepsStoredSecret);

  const saveAndSignIn = useSave({
    sensitive: true,
    save: async (
      input: { clientId: string; clientSecret: string; spaceId: string | null },
      client,
    ) => {
      return saveClient(input, {
        update: (edit) => client.mcp.servers.update(edit),
        signIn: (signal) =>
          connectMcpOauth(server.id, input.spaceId, card, {
            signal,
            botId,
            expectedEndpoint: server.endpoint ?? undefined,
          }),
      });
    },
    // A cancelled or non-OAuth sign-in keeps the form open with its notice; the client is saved either way.
    onSaved: async (result) => {
      if (result === "cancelled") {
        setCancelledNotice(errorDetails(t`Sign-in cancelled. Try again.`));
        return;
      }
      if (result === "authorization_not_requested") {
        setCancelledNotice(errorDetails(t`This server did not request browser authorization.`));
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
      <p className="text-body-sm text-muted-foreground">
        {hint ? (
          hint.requiresClientSecret ? (
            <Trans>
              Create a {hint.name} OAuth web client with this redirect URI, then enter its client ID
              and secret.
            </Trans>
          ) : (
            <Trans>
              Create a {hint.name} OAuth client with this redirect URI, then enter its client ID.
            </Trans>
          )
        ) : (
          <Trans>Register an OAuth client with this redirect URI, then enter its client ID.</Trans>
        )}
      </p>
      <McpRedirectUriField id={`${baseId}-redirect`} value={redirectUri} />
      <McpOAuthClientLinks hint={hint} />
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
      <FormActions>
        {onCancel || saveAndSignIn.pending ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              if (saveAndSignIn.pending) cancelSignIn();
              else onCancel?.();
            }}
          >
            {!saveAndSignIn.pending && card && server.accountOfId ? (
              <Trans>Close</Trans>
            ) : (
              <Trans>Cancel</Trans>
            )}
          </Button>
        ) : null}
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {saveAndSignIn.pending ? <Trans>Connecting…</Trans> : <Trans>Save and sign in</Trans>}
        </Button>
      </FormActions>
    </form>
  );
}

/** The deployment's OAuth callback, to paste into a client's allowed redirect URIs. */
export function McpRedirectUriField({ id, value }: { id: string; value: string }) {
  const { t } = useLingui();
  const [copied, copy] = useCopyText();
  return (
    <Field className="scroll-mt-3">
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

const linkClass =
  "inline-flex items-center gap-1 text-body-sm text-muted-foreground underline hover:text-foreground";

/** Where to create the client, for a known issuer, and how to set it up. */
export function McpOAuthClientLinks({ hint }: { hint: McpOAuthIssuerHint | undefined }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1">
      {hint?.personalHelpUrl ? (
        <>
          <a href={hint.personalHelpUrl} target="_blank" rel="noreferrer" className={linkClass}>
            <Trans>Create {hint.name} OAuth client (personal)</Trans>
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
          <a href={hint.helpUrl} target="_blank" rel="noreferrer" className={linkClass}>
            <Trans>Multi-account client</Trans>
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </>
      ) : hint ? (
        <a href={hint.helpUrl} target="_blank" rel="noreferrer" className={linkClass}>
          <Trans>Create {hint.name} OAuth client</Trans>
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </a>
      ) : null}
      <a href={MCP_OAUTH_CLIENT_GUIDE_URL} target="_blank" rel="noreferrer" className={linkClass}>
        <Trans>Setup guide</Trans>
        <ArrowUpRight className="size-3.5" aria-hidden="true" />
      </a>
    </div>
  );
}
