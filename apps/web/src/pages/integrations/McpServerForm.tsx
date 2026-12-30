import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, McpServer, McpTransport } from "@rakazo/contracts";
import {
  deriveMcpSlug,
  mcpHeaderEditValid,
  mcpOAuthClientInput,
  mcpOAuthIssuerHint,
  mcpQueryEditValid,
  mcpQueryInput,
  mcpServerHeaders,
} from "@rakazo/core";
import {
  Button,
  Checkbox,
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldTitle,
  Input,
  OptionSelect,
  SectionHeading,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  Toggle,
} from "@rakazo/ui-web";
import { Disclosure } from "@rakazo/ui-web/components/ui/disclosure";
import { ArrowLeft, X } from "lucide-react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { AgentAccess } from "../../components/integrations/agent-access";
import { AgentAccessControl } from "../../components/integrations/agent-access";
import {
  McpOAuthClientLinks,
  McpRedirectUriField,
} from "../../components/integrations/McpOAuthClientSetup";
import { mcpOAuthRedirectUri } from "../../lib/integrations/mcp-connect";

type EnvRow = { id: number; name: string; value: string; file: boolean };

/** Everything the add or edit form holds until it is saved. */
export type McpServerDraft = {
  catalogNote?: string;
  spaceIds?: string[];
  auth?: "none" | "bearer" | "header" | "query" | "oauth";
  access: AgentAccess;
  /** Added for the whole organization instead of only the member. */
  organization: boolean;
  transport: McpTransport;
  name: string;
  endpoint: string;
  secret: string;
  queryName: string;
  queryValue: string;
  headerName: string;
  headerValue: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthAuthorizationServer: string;
  oauthScope: string;
  oauthParams: string;
  advancedOpen: boolean;
  command: string;
  args: string;
  verbatimResults: boolean;
  envRows: EnvRow[];
};

/** How an env value asks Rakazo to inject the granted OAuth access token. */
const oauthEnvReference = "{{oauth.access_token}}";

let nextEnvRowId = 0;
const emptyEnvRow = (): EnvRow => ({
  id: nextEnvRowId++,
  name: "",
  value: "",
  file: false,
});

/** Environment variable names the server accepts: capitals, digits, and underscores. */
function envName(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_")
    .replace(/^(?=[0-9])/, "_");
}

export function emptyMcpServerDraft(transport: McpTransport): McpServerDraft {
  return {
    access: { allBots: true, botIds: [] },
    organization: false,
    transport,
    name: "",
    endpoint: "",
    secret: "",
    queryName: "",
    queryValue: "",
    headerName: "Authorization",
    headerValue: "",
    oauthClientId: "",
    oauthClientSecret: "",
    oauthAuthorizationServer: "",
    oauthScope: "",
    oauthParams: "",
    advancedOpen: false,
    command: "",
    args: "",
    verbatimResults: false,
    envRows: [emptyEnvRow()],
  };
}

/** Stored values are never sent back to the client, so a blank one keeps what is stored. */
export function mcpServerDraftFor(
  server: McpServer,
  access: AgentAccess,
  showOAuthClient: boolean,
): McpServerDraft {
  const draft = emptyMcpServerDraft(server.transport);
  const rows = [
    ...server.envKeys.map((name) => ({ ...emptyEnvRow(), name })),
    ...server.fileKeys.map((name) => ({ ...emptyEnvRow(), name, file: true })),
  ];
  return {
    ...draft,
    access,
    name: server.name,
    endpoint: server.endpoint ?? "",
    command: server.command ?? "",
    verbatimResults: server.verbatimResults,
    queryName: server.queryParameter ?? "",
    headerName: server.headerKeys[0] ?? "Authorization",
    oauthClientId: server.oauthClientId ?? "",
    oauthAuthorizationServer: server.oauthAuthorizationServer ?? "",
    envRows: rows.length > 0 ? rows : draft.envRows,
    advancedOpen: showOAuthClient,
  };
}

/** Names entered for more than one environment variable. */
export function duplicateEnvNames(envRows: EnvRow[]): Set<string> {
  return new Set(
    envRows
      .filter(
        (row, index) =>
          row.name &&
          envRows.some(
            (other, otherIndex) =>
              otherIndex !== index && envName(other.name) === envName(row.name),
          ),
      )
      .map((row) => row.name),
  );
}

/** The server config a draft saves, with the header and OAuth client rules mobile shares. */
export function mcpServerConfig(draft: McpServerDraft, editing: McpServer | null) {
  const slug = deriveMcpSlug(draft.name);
  const headers = mcpServerHeaders({
    storedKeys: editing?.headerKeys ?? [],
    name: draft.headerName,
    value: draft.headerValue,
  });
  const oauthEdit = {
    clientId: draft.oauthClientId,
    clientSecret: draft.oauthClientSecret,
    scope: draft.oauthScope,
    params: draft.oauthParams,
    stored: editing,
  };
  const envEntries = (file: boolean) =>
    Object.fromEntries(
      draft.envRows
        .filter((row) => row.name && row.file === file)
        .map((row) => [row.name, row.value]),
    );
  return draft.transport === "stdio"
    ? {
        slug,
        name: draft.name.trim(),
        transport: draft.transport,
        command: draft.command.trim(),
        args: draft.args.split(/\s+/).filter(Boolean),
        env: envEntries(false),
        files: envEntries(true),
        secret: draft.secret || undefined,
        oauthClient: mcpOAuthClientInput({
          ...oauthEdit,
          authorizationServer: draft.oauthAuthorizationServer,
        }),
        enabled: true,
        verbatimResults: draft.verbatimResults,
      }
    : {
        slug,
        name: draft.name.trim(),
        transport: draft.transport,
        endpoint: draft.endpoint.trim(),
        queryAuth: mcpQueryInput(draft, editing?.queryParameter),
        headers,
        secret: draft.secret || undefined,
        oauthClient: mcpOAuthClientInput(oauthEdit),
        enabled: true,
        verbatimResults: draft.verbatimResults,
      };
}

export function McpServerForm({
  draft,
  setDraft,
  editing,
  spacePicker,
  canGoBack,
  saving,
  stdioEnabled,
  bots,
  assignmentsReady,
  organizationName,
  accountOfName,
  oauthClientIdInput,
  onBack,
  onSave,
}: {
  draft: McpServerDraft;
  setDraft: Dispatch<SetStateAction<McpServerDraft>>;
  /** The server being edited, or null while adding one. */
  editing: McpServer | null;
  spacePicker?: React.ReactNode;
  canGoBack: boolean;
  saving: boolean;
  stdioEnabled: boolean;
  bots: Bot[];
  assignmentsReady: boolean;
  /** The organization a new server can be added for, when the member may do so. */
  organizationName: string | null;
  /** The name of the server an edited account belongs to, when this Space shows it. */
  accountOfName?: string;
  oauthClientIdInput: RefObject<HTMLInputElement | null>;
  onBack: () => void;
  onSave: () => void;
}) {
  const { t } = useLingui();
  const duplicateNames = duplicateEnvNames(draft.envRows);
  // An account signs in at its server's address, which only the server edits.
  const account = Boolean(editing?.accountOfId);
  const tokenField = (
    <Field>
      <FieldLabel htmlFor="mcp-secret">
        {!editing && draft.transport !== "stdio" ? (
          <Trans>Bearer token</Trans>
        ) : (
          <Trans>Access token (optional)</Trans>
        )}
      </FieldLabel>
      <Input
        id="mcp-secret"
        type="password"
        autoComplete="new-password"
        value={draft.secret}
        onChange={(e) => update({ secret: e.target.value })}
        placeholder={t`Stored encrypted`}
      />
    </Field>
  );

  function update(patch: Partial<McpServerDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function setEnvRows(change: (rows: EnvRow[]) => EnvRow[]) {
    setDraft((current) => ({ ...current, envRows: change(current.envRows) }));
  }

  function updateEnvRow(id: number, patch: Partial<EnvRow>) {
    setEnvRows((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        {canGoBack ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="-ms-2 text-muted-foreground"
            aria-label={t`Back`}
            disabled={saving}
            onClick={onBack}
          >
            <ArrowLeft className="rtl:rotate-180" />
          </Button>
        ) : null}
        <SectionHeading variant="heading">
          {editing ? editing.name : <Trans>Add server</Trans>}
        </SectionHeading>
      </div>
      <FieldGroup className="gap-4">
        <Field>
          <FieldLabel htmlFor="mcp-name">
            <Trans>Server name</Trans>
          </FieldLabel>
          <Input
            id="mcp-name"
            value={draft.name}
            onChange={(e) => update({ name: e.target.value })}
            placeholder="e.g. Mobbin"
          />
        </Field>
        {!editing && organizationName ? (
          <Field>
            <FieldLabel htmlFor="mcp-owner">
              <Trans>Available to</Trans>
            </FieldLabel>
            <OptionSelect
              id="mcp-owner"
              value={draft.organization ? "organization" : "me"}
              onValueChange={(owner) => update({ organization: owner === "organization" })}
              options={[
                { value: "me", label: t`Just me` },
                { value: "organization", label: t`Everyone in ${organizationName} Organization` },
              ]}
            />
          </Field>
        ) : null}
        {account ? null : (
          <Tabs
            value={draft.transport}
            onValueChange={(value) =>
              update({
                transport: value as McpTransport,
                ...(!editing
                  ? { secret: "", headerValue: "", queryName: "", queryValue: "", auth: undefined }
                  : {}),
              })
            }
          >
            <TabsList className="w-full">
              <TabsTrigger value="streamable_http">HTTP</TabsTrigger>
              <TabsTrigger value="sse">SSE</TabsTrigger>
              {stdioEnabled || editing?.transport === "stdio" ? (
                <TabsTrigger value="stdio">STDIO</TabsTrigger>
              ) : null}
            </TabsList>
          </Tabs>
        )}
        {draft.transport === "stdio" ? (
          <>
            <Field>
              <FieldLabel htmlFor="mcp-command">
                <Trans>Command</Trans>
              </FieldLabel>
              <Input
                id="mcp-command"
                value={draft.command}
                onChange={(e) => update({ command: e.target.value })}
                placeholder="/opt/mcp-server"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="mcp-args">
                <Trans>Arguments</Trans>
              </FieldLabel>
              <Input
                id="mcp-args"
                value={draft.args}
                onChange={(e) => update({ args: e.target.value })}
                placeholder={editing?.hasArgs ? t`Stored encrypted` : "--stdio"}
              />
            </Field>
          </>
        ) : (
          <Field>
            <FieldLabel htmlFor="mcp-endpoint">
              <Trans>Server URL</Trans>
            </FieldLabel>
            <Input
              id="mcp-endpoint"
              type="url"
              autoComplete="off"
              value={draft.endpoint}
              readOnly={account}
              aria-describedby={account ? "mcp-endpoint-source" : undefined}
              className={
                account
                  ? "border-transparent bg-muted text-muted-foreground dark:bg-muted"
                  : undefined
              }
              onChange={(e) => update({ endpoint: e.target.value })}
              placeholder="https://api.mobbin.com/mcp"
            />
            {draft.catalogNote !== undefined ? (
              <FieldDescription>
                <Trans>Not reviewed by Rakazo. Only add it if you trust this address.</Trans>{" "}
                {draft.catalogNote}
              </FieldDescription>
            ) : null}
            {account ? (
              <FieldDescription id="mcp-endpoint-source">
                {accountOfName ? (
                  <Trans>Set on {accountOfName}.</Trans>
                ) : (
                  <Trans>Set on its server.</Trans>
                )}
              </FieldDescription>
            ) : null}
          </Field>
        )}
        {!editing && draft.transport !== "stdio" ? (
          <Field>
            <FieldLabel htmlFor="mcp-auth">
              <Trans>Authentication</Trans>
            </FieldLabel>
            <OptionSelect
              id="mcp-auth"
              value={draft.auth ?? "none"}
              onValueChange={(auth) =>
                update({
                  auth: auth as McpServerDraft["auth"],
                  secret: "",
                  queryName: auth === "query" ? "key" : "",
                  queryValue: "",
                  headerName: "x-api-key",
                  headerValue: "",
                })
              }
              options={[
                { value: "none", label: t`No authentication` },
                { value: "bearer", label: t`Bearer token` },
                { value: "header", label: t`API key header` },
                { value: "query", label: t`Query parameter` },
                { value: "oauth", label: t`OAuth` },
              ]}
            />
          </Field>
        ) : null}
        {!editing && draft.transport !== "stdio" && draft.auth === "bearer" ? tokenField : null}
        {!editing && draft.transport !== "stdio" && draft.auth === "header" ? (
          <McpHeaderFields draft={draft} update={update} />
        ) : null}
        {!editing && draft.transport !== "stdio" && draft.auth === "query" ? (
          <McpQueryFields draft={draft} update={update} />
        ) : null}
        <Disclosure
          open={draft.advancedOpen}
          onOpenChange={(advancedOpen) => update({ advancedOpen })}
          className="group rounded-xl border border-border"
          summary={<Trans>Advanced</Trans>}
          summaryClassName="w-full flex items-center justify-between px-3 py-2.5 text-body text-foreground"
        >
          <div className="space-y-4 border-t border-border p-3">
            {editing || draft.transport === "stdio" ? tokenField : null}
            {draft.transport === "stdio" ? (
              <Field>
                <FieldTitle>
                  <Trans>Environment variables</Trans>
                </FieldTitle>
                {draft.envRows.map((row) => (
                  <Field
                    key={row.id}
                    orientation="horizontal"
                    data-invalid={duplicateNames.has(row.name) || undefined}
                    className="grid grid-cols-[.7fr_1fr_auto_auto] items-start gap-2"
                  >
                    <Input
                      aria-label={t`Name`}
                      aria-invalid={duplicateNames.has(row.name) || undefined}
                      aria-describedby={
                        duplicateNames.has(row.name) ? `mcp-env-error-${row.id}` : undefined
                      }
                      autoComplete="off"
                      className={row.file ? "col-span-2" : undefined}
                      value={row.name}
                      onChange={(e) =>
                        updateEnvRow(row.id, {
                          name: envName(e.target.value),
                        })
                      }
                      placeholder="API_KEY"
                    />
                    {row.file ? null : (
                      <Input
                        aria-label={t`Value`}
                        type={row.value.includes("{{oauth.") ? "text" : "password"}
                        autoComplete={row.value.includes("{{oauth.") ? "off" : "new-password"}
                        value={row.value}
                        onChange={(e) =>
                          updateEnvRow(row.id, {
                            value: e.target.value,
                          })
                        }
                        placeholder={t`Stored encrypted`}
                      />
                    )}
                    <Toggle
                      variant="outline"
                      size="sm"
                      pressed={row.file}
                      onPressedChange={(file) => updateEnvRow(row.id, { file })}
                    >
                      <Trans>File</Trans>
                    </Toggle>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Remove`}
                      onClick={() =>
                        setEnvRows((rows) =>
                          rows.length > 1
                            ? rows.filter((item) => item.id !== row.id)
                            : [emptyEnvRow()],
                        )
                      }
                    >
                      <X />
                    </Button>
                    {row.file ? (
                      <Textarea
                        aria-label={t`Value`}
                        autoComplete="off"
                        spellCheck={false}
                        className="col-span-full min-h-24 font-mono text-label"
                        value={row.value}
                        onChange={(e) =>
                          updateEnvRow(row.id, {
                            value: e.target.value,
                          })
                        }
                      />
                    ) : null}
                    {duplicateNames.has(row.name) ? (
                      <FieldError id={`mcp-env-error-${row.id}`} className="col-span-full">
                        <Trans>Each name can be used once.</Trans>
                      </FieldError>
                    ) : null}
                  </Field>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="self-start"
                  onClick={() => setEnvRows((rows) => [...rows, emptyEnvRow()])}
                >
                  <Trans>Add</Trans>
                </Button>
                {draft.oauthClientId.trim() ? (
                  <p className="text-label text-muted-foreground">
                    <Trans>Use {oauthEnvReference} for the access token.</Trans>
                  </p>
                ) : null}
              </Field>
            ) : editing ? (
              <>
                <McpHeaderFields draft={draft} update={update} />
                <McpQueryFields draft={draft} update={update} stored={!!editing.queryParameter} />
              </>
            ) : null}
            <McpOAuthClientFields
              draft={draft}
              update={update}
              oauthClientIdInput={oauthClientIdInput}
              redirectUri={editing?.oauthRedirectUri}
              authorizationServer={
                editing?.oauthAuthorizationServer ?? draft.oauthAuthorizationServer
              }
            />
            <Field orientation="horizontal">
              <Checkbox
                id="mcp-verbatim-results"
                checked={draft.verbatimResults}
                onCheckedChange={(checked) => update({ verbatimResults: checked === true })}
              />
              <FieldLabel htmlFor="mcp-verbatim-results">
                <Trans>Keep tool results whole</Trans>
              </FieldLabel>
            </Field>
          </div>
        </Disclosure>
      </FieldGroup>
      {draft.organization || editing?.organization ? null : (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 empty:hidden">
          {spacePicker}
          <AgentAccessControl
            withOneBot
            bots={bots}
            access={draft.access}
            disabled={saving || !assignmentsReady}
            onChange={(access) => update({ access })}
          />
        </div>
      )}
      <Button
        type="button"
        className="w-full"
        disabled={
          saving ||
          (draft.transport !== "stdio" &&
            (!mcpQueryEditValid(draft, editing?.queryParameter) ||
              (!editing && draft.auth === "query" && !draft.queryValue.trim()))) ||
          (!editing &&
            draft.transport !== "stdio" &&
            ((draft.auth === "bearer" && !draft.secret.trim()) ||
              (draft.auth === "header" &&
                (!draft.headerName.trim() || !draft.headerValue.trim())))) ||
          (draft.transport === "stdio" && duplicateNames.size > 0) ||
          (editing !== null &&
            !mcpHeaderEditValid(editing.headerKeys, draft.headerName, draft.headerValue))
        }
        onClick={onSave}
      >
        {editing ? (
          saving ? (
            <Trans>Saving…</Trans>
          ) : (
            <Trans>Save</Trans>
          )
        ) : saving ? (
          <Trans>Adding…</Trans>
        ) : draft.auth === "oauth" && draft.transport !== "stdio" ? (
          <Trans>Save and sign in</Trans>
        ) : (
          <Trans>Add server</Trans>
        )}
      </Button>
    </div>
  );
}

export function McpQueryFields({
  draft,
  update,
  stored,
}: {
  draft: McpServerDraft;
  update: (patch: Partial<McpServerDraft>) => void;
  stored?: boolean;
}) {
  const { t } = useLingui();
  return (
    <div className="grid grid-cols-[.7fr_1fr] gap-2">
      <Input
        aria-label={t`Query parameter name`}
        placeholder={t`Query parameter name`}
        value={draft.queryName}
        onChange={(e) => update({ queryName: e.target.value })}
      />
      <Input
        aria-label={t`Query parameter value`}
        type="password"
        autoComplete="new-password"
        placeholder={stored ? t`New API key` : t`API key`}
        value={draft.queryValue}
        onChange={(e) => update({ queryValue: e.target.value })}
      />
    </div>
  );
}

/** The header a remote server or account sends, e.g. its API key. */
export function McpHeaderFields({
  draft,
  update,
}: {
  draft: Pick<McpServerDraft, "headerName" | "headerValue">;
  update: (patch: Partial<McpServerDraft>) => void;
}) {
  const { t } = useLingui();
  return (
    <div className="grid grid-cols-[.7fr_1fr] gap-2">
      <Input
        aria-label={t`Header name`}
        value={draft.headerName}
        onChange={(e) => update({ headerName: e.target.value })}
      />
      <Input
        aria-label={t`Header value`}
        type="password"
        autoComplete="new-password"
        value={draft.headerValue}
        onChange={(e) => update({ headerValue: e.target.value })}
        placeholder={t`Optional header value`}
      />
    </div>
  );
}

/** The OAuth client a server or account signs in with. */
export function McpOAuthClientFields({
  draft,
  update,
  oauthClientIdInput,
  redirectUri,
  authorizationServer,
}: {
  draft: McpServerDraft;
  update: (patch: Partial<McpServerDraft>) => void;
  oauthClientIdInput?: RefObject<HTMLInputElement | null>;
  /** The callback URL the server reports; an older API reports none. */
  redirectUri: string | undefined;
  authorizationServer: string | null | undefined;
}) {
  const { t } = useLingui();
  return (
    <>
      <McpRedirectUriField
        id="mcp-oauth-redirect-uri"
        value={redirectUri ?? mcpOAuthRedirectUri()}
      />
      <McpOAuthClientLinks hint={mcpOAuthIssuerHint(authorizationServer)} />
      <Field>
        <FieldLabel htmlFor="mcp-oauth-client-id">
          <Trans>OAuth client ID (optional)</Trans>
        </FieldLabel>
        <Input
          ref={oauthClientIdInput}
          id="mcp-oauth-client-id"
          autoComplete="off"
          value={draft.oauthClientId}
          onChange={(e) => update({ oauthClientId: e.target.value })}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="mcp-oauth-client-secret">
          <Trans>OAuth client secret (optional)</Trans>
        </FieldLabel>
        <Input
          id="mcp-oauth-client-secret"
          type="password"
          autoComplete="new-password"
          value={draft.oauthClientSecret}
          onChange={(e) => update({ oauthClientSecret: e.target.value })}
          placeholder={t`Stored encrypted`}
        />
      </Field>
      {draft.oauthClientId.trim() ? (
        <>
          {draft.transport === "stdio" ? (
            <Field>
              <FieldLabel htmlFor="mcp-oauth-authorization-server">
                <Trans>Authorization server</Trans>
              </FieldLabel>
              <Input
                id="mcp-oauth-authorization-server"
                type="url"
                autoComplete="off"
                value={draft.oauthAuthorizationServer}
                onChange={(e) => update({ oauthAuthorizationServer: e.target.value })}
                placeholder="https://accounts.google.com"
              />
            </Field>
          ) : null}
          <Field>
            <FieldLabel htmlFor="mcp-oauth-scope">
              <Trans>Scopes (optional)</Trans>
            </FieldLabel>
            <Input
              id="mcp-oauth-scope"
              autoComplete="off"
              value={draft.oauthScope}
              onChange={(e) => update({ oauthScope: e.target.value })}
              placeholder="openid email"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="mcp-oauth-params">
              <Trans>Authorization parameters (optional)</Trans>
            </FieldLabel>
            <Input
              id="mcp-oauth-params"
              autoComplete="off"
              value={draft.oauthParams}
              onChange={(e) => update({ oauthParams: e.target.value })}
              placeholder="access_type=offline&prompt=consent"
            />
          </Field>
        </>
      ) : null}
    </>
  );
}
