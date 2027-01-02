import { Trans, useLingui } from "@lingui/react/macro";
import { tryParseUrl } from "@rakazo/contracts";
import { mcpCredentialBlank } from "@rakazo/core";
import {
  Button,
  Field,
  FieldGroup,
  FieldLabel,
  FormActions,
  Input,
  SectionHeading,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { Disclosure } from "@rakazo/ui-web/components/ui/disclosure";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { mcpOAuthRedirectUri } from "../../lib/integrations/mcp-connect";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { Notice } from "../Notice";

type Draft = {
  /** Editing a saved client, whose issuer names it and so stays as it is. */
  editing?: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  servers: string;
  scope: string;
  authorizationParams: string;
};

const EMPTY: Draft = {
  issuer: "",
  clientId: "",
  clientSecret: "",
  servers: "",
  scope: "",
  authorizationParams: "",
};

/** The default-client save a draft sends. A blank secret is left out so the stored one stays. */
export function mcpDefaultClientSaveInput(next: Draft) {
  return {
    issuer: next.issuer.trim(),
    clientId: next.clientId.trim(),
    ...(mcpCredentialBlank(next.clientSecret) ? {} : { clientSecret: next.clientSecret }),
    servers: next.servers
      .split(/\s+/)
      .map((server) => server.trim())
      .filter(Boolean),
    scope: next.scope.trim(),
    authorizationParams: next.authorizationParams.trim(),
  };
}

function host(url: string): string {
  const parsed = tryParseUrl(url);
  return parsed ? parsed.host : url;
}

/**
 * OAuth clients an admin registered once for every user's remote MCP servers, for providers that
 * do not register clients themselves. Secrets never come back from the server.
 */
export function McpDefaultClientsSettings() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const read = useQuery(queries.mcp.defaultClients.get.queryOptions());
  const [draft, setDraft] = useState<Draft | null>(null);
  const save = useSave({
    failed: t`Could not save the client`,
    save: (next: Draft, client) => client.mcp.defaultClients.save(mcpDefaultClientSaveInput(next)),
    // Servers a default now covers no longer ask for a client.
    stale: [queries.mcp.key()],
    onSaved: () => {
      setDraft(null);
      toast.success(t`Saved`);
    },
  });
  const remove = useSave({
    failed: t`Could not remove the client`,
    save: (issuer: string, client) => client.mcp.defaultClients.remove({ issuer }),
    stale: [queries.mcp.key()],
  });

  const settings = read.data;
  if (!settings) {
    return read.error ? (
      <Notice tone="error" className="mb-8">
        {errorText(read.error, t`Could not load OAuth clients`)}
      </Notice>
    ) : null;
  }
  const draftIssuerHref = draft ? tryParseUrl(draft.issuer.trim())?.href : undefined;
  const secretSaved = settings.clients.some(
    (client) =>
      client.secretSaved &&
      client.clientId === draft?.clientId.trim() &&
      draftIssuerHref !== undefined &&
      client.issuer === draftIssuerHref,
  );
  const set = (patch: Partial<Draft>) =>
    setDraft((current) => ({ ...(current ?? EMPTY), ...patch }));

  return (
    <section className="mb-8" data-testid="mcp-default-clients">
      <SectionHeading className="mb-2.5">
        <Trans>MCP OAuth clients</Trans>
      </SectionHeading>
      {settings.fromEnvironment ? (
        <Notice tone="warning" className="mb-3">
          <Trans>The server's environment sets these clients until you add one here.</Trans>
        </Notice>
      ) : null}
      {settings.clients.length ? (
        <ul className="mb-3 divide-y rounded-lg border">
          {settings.clients.map((client) => (
            <li key={client.issuer} className="flex items-center gap-3 px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-body">{host(client.issuer)}</div>
                <div className="truncate text-label text-muted-foreground">
                  {client.servers.map(host).join(", ")}
                </div>
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label={t`Edit client for ${host(client.issuer)}`}
                disabled={save.pending}
                onClick={() =>
                  setDraft({
                    editing: true,
                    issuer: client.issuer,
                    clientId: client.clientId,
                    clientSecret: "",
                    servers: client.servers.join("\n"),
                    scope: client.scope ?? "",
                    authorizationParams: client.authorizationParams ?? "",
                  })
                }
              >
                <Pencil />
              </Button>
              <Button
                variant="destructive-ghost"
                size="icon-sm"
                aria-label={t`Remove client for ${host(client.issuer)}`}
                disabled={remove.pending}
                onClick={() => remove.run(client.issuer)}
              >
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {draft ? (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.run(draft);
          }}
        >
          <fieldset className="contents" disabled={save.pending}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="mcp-default-issuer">
                  <Trans>Authorization server</Trans>
                </FieldLabel>
                <Input
                  id="mcp-default-issuer"
                  type="url"
                  required
                  readOnly={draft.editing}
                  autoComplete="off"
                  value={draft.issuer}
                  onChange={(event) => set({ issuer: event.target.value })}
                  placeholder="https://auth.example.com"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mcp-default-servers">
                  <Trans>MCP servers that use it</Trans>
                </FieldLabel>
                <Textarea
                  id="mcp-default-servers"
                  required
                  rows={2}
                  value={draft.servers}
                  onChange={(event) => set({ servers: event.target.value })}
                  placeholder="https://mcp.example.com"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mcp-default-client-id">
                  <Trans>Client ID</Trans>
                </FieldLabel>
                <Input
                  id="mcp-default-client-id"
                  required
                  autoComplete="off"
                  value={draft.clientId}
                  onChange={(event) => set({ clientId: event.target.value })}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mcp-default-client-secret">
                  <Trans>Client secret (optional)</Trans>
                </FieldLabel>
                <Input
                  id="mcp-default-client-secret"
                  type="password"
                  autoComplete="new-password"
                  value={draft.clientSecret}
                  onChange={(event) => set({ clientSecret: event.target.value })}
                  placeholder={secretSaved ? t`Saved` : undefined}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mcp-default-redirect-uri">
                  <Trans>Redirect URI</Trans>
                </FieldLabel>
                <Input
                  id="mcp-default-redirect-uri"
                  readOnly
                  value={mcpOAuthRedirectUri()}
                  onFocus={(event) => event.target.select()}
                />
              </Field>
              <Disclosure summary={<Trans>Advanced</Trans>}>
                <FieldGroup>
                  <Field>
                    <FieldLabel htmlFor="mcp-default-scope">
                      <Trans>Scopes (optional)</Trans>
                    </FieldLabel>
                    <Input
                      id="mcp-default-scope"
                      autoComplete="off"
                      value={draft.scope}
                      onChange={(event) => set({ scope: event.target.value })}
                      placeholder="openid email"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="mcp-default-params">
                      <Trans>Authorization parameters (optional)</Trans>
                    </FieldLabel>
                    <Input
                      id="mcp-default-params"
                      autoComplete="off"
                      value={draft.authorizationParams}
                      onChange={(event) => set({ authorizationParams: event.target.value })}
                      placeholder="access_type=offline&prompt=consent"
                    />
                  </Field>
                </FieldGroup>
              </Disclosure>
            </FieldGroup>
          </fieldset>
          <FormActions>
            <Button type="button" variant="secondary" size="sm" onClick={() => setDraft(null)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" size="sm" disabled={save.pending}>
              <Trans>Save</Trans>
            </Button>
          </FormActions>
        </form>
      ) : (
        <Button variant="secondary" size="sm" onClick={() => setDraft(EMPTY)}>
          <Plus />
          <Trans>Add client</Trans>
        </Button>
      )}
    </section>
  );
}
