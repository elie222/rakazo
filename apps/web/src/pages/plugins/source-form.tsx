import { Trans, useLingui } from "@lingui/react/macro";
import type { IntegrationCatalogSurface, McpSourcePreset } from "@rakazo/contracts";
import { Button, Field, FieldDescription, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";
import { Disclosure } from "@rakazo/ui-web/components/ui/disclosure";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { useCopyText } from "../../lib/copy-text";
import { mcpOAuthRedirectUri } from "../../lib/integrations/mcp-connect";
import { ViewTitle } from "./parts";

export type SourceKind = "mcp" | "api" | "graphql";

/** How a custom source authenticates. OAuth is a remote MCP server's browser sign-in. */
export type SourceAuth = "none" | "bearer" | "header" | "oauth";

export type SourceForm = ReturnType<typeof useSourceForm>;

/** The fields of a custom MCP, OpenAPI, or GraphQL connector; each start fills them afresh. */
export function useSourceForm() {
  const [sourceKind, setSourceKind] = useState<SourceKind | null>(null);
  const [sourcePreset, setSourcePreset] = useState<McpSourcePreset | null>(null);
  const [sourceName, setSourceName] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [credential, setCredential] = useState("");
  const [authType, setAuthType] = useState<SourceAuth>("bearer");
  const [authName, setAuthName] = useState("x-api-key");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [oauthClientOpen, setOauthClientOpen] = useState(false);
  const [sourceHint, setSourceHint] = useState<string | null>(null);
  const [unreviewed, setUnreviewed] = useState(false);

  function start(kind: SourceKind, preset: McpSourcePreset | null) {
    setSourceKind(kind);
    setSourcePreset(preset);
    setSourceHint(null);
    setUnreviewed(false);
    setSourceName(preset?.name ?? "");
    setSourceUrl(preset?.url ?? preset?.defaultUrl ?? "");
    setCredential("");
    setAuthType(preset?.signIn ? "oauth" : preset ? "bearer" : "none");
    setAuthName("x-api-key");
    setOauthClientId("");
    setOauthClientSecret("");
    setOauthClientOpen(false);
  }

  /** A domain search result prefills the form with what it found. */
  function startFromCatalog(
    kind: "mcp" | "openapi",
    name: string,
    source: string,
    auth: IntegrationCatalogSurface["auth"],
  ) {
    setSourceKind(kind === "mcp" ? "mcp" : "api");
    setSourcePreset(null);
    setSourceName(name);
    setSourceUrl(source);
    setCredential("");
    setAuthType(auth?.type ?? "none");
    setAuthName(auth?.headerName ?? "x-api-key");
    setOauthClientId("");
    setOauthClientSecret("");
    setOauthClientOpen(false);
    setSourceHint(auth?.note ?? null);
    setUnreviewed(true);
  }

  function close() {
    setSourceKind(null);
    setSourceHint(null);
    setOauthClientId("");
    setOauthClientSecret("");
    setOauthClientOpen(false);
  }

  return {
    sourceKind,
    setSourceKind,
    sourcePreset,
    sourceName,
    setSourceName,
    sourceUrl,
    setSourceUrl,
    credential,
    setCredential,
    authType,
    setAuthType,
    authName,
    setAuthName,
    oauthClientId,
    setOauthClientId,
    oauthClientSecret,
    setOauthClientSecret,
    oauthClientOpen,
    setOauthClientOpen,
    sourceHint,
    unreviewed,
    start,
    startFromCatalog,
    close,
  };
}

export function SourceFormView({
  form,
  installing,
  sourceError,
  onBack,
  onSubmit,
}: {
  form: SourceForm;
  installing: boolean;
  sourceError: string | null;
  onBack: () => void;
  onSubmit: () => void;
}) {
  const { t } = useLingui();
  const [copiedRedirect, copyRedirect] = useCopyText();
  const {
    sourceKind,
    sourcePreset,
    sourceName,
    setSourceName,
    sourceUrl,
    setSourceUrl,
    credential,
    setCredential,
    authType,
    setAuthType,
    authName,
    setAuthName,
    oauthClientId,
    setOauthClientId,
    oauthClientSecret,
    setOauthClientSecret,
    oauthClientOpen,
    setOauthClientOpen,
    sourceHint,
    unreviewed,
  } = form;
  if (!sourceKind) return null;
  const custom = !sourcePreset;
  // OAuth saves the server before the browser sign-in, so it is not a check of typed credentials.
  const oauth = authType === "oauth";
  const redirectUri = mcpOAuthRedirectUri();
  const submitLabel = installing ? (
    oauth ? (
      <Trans>Connecting…</Trans>
    ) : (
      <Trans>Verifying…</Trans>
    )
  ) : oauth ? (
    <Trans>Save and sign in</Trans>
  ) : (
    <Trans>Verify and add</Trans>
  );
  return (
    <div data-testid="integrations-source-form" className="max-w-xl space-y-6">
      <ViewTitle
        title={
          sourcePreset ? (
            sourcePreset.name
          ) : sourceKind === "mcp" ? (
            <Trans>MCP server</Trans>
          ) : sourceKind === "graphql" ? (
            "GraphQL"
          ) : (
            "OpenAPI"
          )
        }
        onBack={onBack}
      />
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        {!sourcePreset?.featured ? (
          <Field>
            <FieldLabel htmlFor="source-name">
              <Trans>Name</Trans>
            </FieldLabel>
            <Input
              id="source-name"
              value={sourceName}
              onChange={(event) => setSourceName(event.target.value)}
              autoFocus
            />
          </Field>
        ) : null}
        {!sourcePreset?.url ? (
          <Field>
            <FieldLabel htmlFor="source-url">URL</FieldLabel>
            <Input
              id="source-url"
              value={sourceUrl}
              onChange={(event) => setSourceUrl(event.target.value)}
              placeholder={
                sourcePreset?.urlPlaceholder ??
                (sourceKind === "mcp"
                  ? "https://example.com/mcp"
                  : sourceKind === "graphql"
                    ? "https://example.com/graphql"
                    : "https://example.com/openapi.json")
              }
            />
            {unreviewed ? (
              <FieldDescription>
                <Trans>Not reviewed by Rakazo. Only add it if you trust this address.</Trans>
              </FieldDescription>
            ) : null}
          </Field>
        ) : null}
        {custom ? (
          <Field>
            <FieldLabel htmlFor="source-auth">
              <Trans>Authentication</Trans>
            </FieldLabel>
            <OptionSelect<SourceAuth>
              id="source-auth"
              value={authType}
              options={[
                { value: "none", label: t`No authentication` },
                { value: "bearer", label: t`Bearer token` },
                { value: "header", label: t`API key header` },
                ...(sourceKind === "mcp" ? [{ value: "oauth" as const, label: t`OAuth` }] : []),
              ]}
              onValueChange={setAuthType}
            />
          </Field>
        ) : null}
        {custom && authType === "header" ? (
          <Field>
            <FieldLabel htmlFor="source-header">
              <Trans>Header name</Trans>
            </FieldLabel>
            <Input
              id="source-header"
              value={authName}
              onChange={(event) => setAuthName(event.target.value)}
            />
          </Field>
        ) : null}
        {(!custom || authType !== "none") && authType !== "oauth" ? (
          <Field>
            <FieldLabel htmlFor="source-credential">
              {sourcePreset?.credentialHelpUrl ? (
                <Trans>Personal access token</Trans>
              ) : sourcePreset ? (
                <Trans>Bearer token</Trans>
              ) : (
                <Trans>Credential</Trans>
              )}
            </FieldLabel>
            <Input
              id="source-credential"
              type="password"
              autoComplete="new-password"
              autoFocus={sourcePreset?.featured}
              value={credential}
              onChange={(event) => setCredential(event.target.value)}
            />
            <FieldDescription>
              {sourcePreset?.credentialHelpUrl ? (
                <a
                  href={sourcePreset.credentialHelpUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  <Trans>Create a personal access token</Trans>
                </a>
              ) : (
                <Trans>Credentials are encrypted and never sent to the model.</Trans>
              )}
            </FieldDescription>
          </Field>
        ) : null}
        {custom && sourceKind === "mcp" && oauth ? (
          <Disclosure
            open={oauthClientOpen}
            onOpenChange={setOauthClientOpen}
            className="group rounded-xl border border-border"
            summary={<Trans>OAuth client (optional)</Trans>}
            summaryClassName="w-full flex items-center justify-between px-3 py-2.5 text-body text-foreground"
          >
            <div className="space-y-3 border-t border-border p-3">
              <Field>
                <FieldLabel htmlFor="source-oauth-redirect-uri">
                  <Trans>Redirect URI</Trans>
                </FieldLabel>
                <div className="flex items-center gap-1.5">
                  <Input
                    id="source-oauth-redirect-uri"
                    readOnly
                    value={redirectUri}
                    onFocus={(event) => event.target.select()}
                    className="min-w-0 flex-1 font-mono text-label"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon"
                    aria-label={copiedRedirect ? t`Copied` : t`Copy redirect URI`}
                    onClick={() => copyRedirect(redirectUri)}
                  >
                    {copiedRedirect ? <Check /> : <Copy />}
                  </Button>
                </div>
              </Field>
              <Field>
                <FieldLabel htmlFor="source-oauth-client-id">
                  <Trans>Client ID</Trans>
                </FieldLabel>
                <Input
                  id="source-oauth-client-id"
                  autoComplete="off"
                  value={oauthClientId}
                  onChange={(event) => setOauthClientId(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="source-oauth-client-secret">
                  <Trans>Client secret (optional)</Trans>
                </FieldLabel>
                <Input
                  id="source-oauth-client-secret"
                  type="password"
                  autoComplete="new-password"
                  value={oauthClientSecret}
                  onChange={(event) => setOauthClientSecret(event.target.value)}
                />
              </Field>
            </div>
          </Disclosure>
        ) : null}
        {sourceHint ? <p className="text-body text-muted-foreground">{sourceHint}</p> : null}
        {sourceError ? (
          <p role="alert" className="text-body text-destructive">
            {sourceError}
          </p>
        ) : null}
        <Button type="submit" disabled={installing}>
          {submitLabel}
        </Button>
      </form>
    </div>
  );
}
