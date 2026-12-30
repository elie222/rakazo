import type { McpServer, McpServerAccountInput, McpServerConfigInput } from "@rakazo/contracts";
import { McpToolNamesSchema } from "@rakazo/contracts";
import { appToolLabel } from "../messages/events.js";
import type { AppPermissionTool } from "../runs/approval/approval-rule-settings.js";

/**
 * The save rules web and mobile share for a remote MCP server's form. A form edits one header,
 * starting from the first stored one, and never reads a stored value back.
 */

/** Which bots can use a server: every bot, or only `botIds`. */
export type McpServerAccess = { allBots: boolean; botIds: string[] };

export function sameMcpServerAccess(a: McpServerAccess, b: McpServerAccess): boolean {
  return a.allBots === b.allBots && [...a.botIds].sort().join() === [...b.botIds].sort().join();
}

/** The edited header's name: a value typed without one goes in Authorization. */
export function mcpEditedHeaderName(name: string, value: string): string {
  return name.trim() || (value.trim() ? "Authorization" : "");
}

/**
 * The headers a remote server saves. A stored header is sent blank, which keeps its value
 * (the API drops it instead when the URL moves). A typed value is saved under the edited name
 * and replaces the edited stored header, and clearing the name removes it. A rename without a value keeps the stored header,
 * since its value cannot be moved.
 */
export function mcpServerHeaders(input: {
  storedKeys: readonly string[];
  name: string;
  value: string;
}): Record<string, string> {
  const name = mcpEditedHeaderName(input.name, input.value);
  const value = input.value.trim();
  const edited = input.storedKeys[0];
  const headers: Record<string, string> = Object.fromEntries(
    input.storedKeys.map((key) => [key, ""]),
  );
  if (edited && name !== edited && (value || !name)) delete headers[edited];
  if (name && value) headers[name] = value;
  return headers;
}

/** Whether the edited header can be saved: renaming a stored header needs a new value. */
export function mcpHeaderEditValid(
  storedKeys: readonly string[],
  name: string,
  value: string,
): boolean {
  const stored = storedKeys[0];
  const edited = mcpEditedHeaderName(name, value);
  return !stored || !edited || edited === stored || Boolean(value.trim());
}

type McpOAuthClientEdit = {
  clientId: string;
  clientSecret: string;
  scope: string;
  params: string;
  stored?: Pick<McpServer, "oauthClientId" | "oauthAuthorizationServer"> | null;
};
type McpOAuthClientSave = {
  clientId: string;
  clientSecret?: string;
  scope?: string;
  authorizationParams?: string;
};

/**
 * The OAuth client a form saves, or undefined to keep the stored one. A cleared ID removes the
 * stored client. The stored secret, scope and parameters are never read back, so an unchanged
 * client is not resent: on a new URL a resent client starts afresh without them.
 */
export function mcpOAuthClientInput(
  input: McpOAuthClientEdit & { authorizationServer: string },
): (McpOAuthClientSave & { authorizationServer: string }) | null | undefined;
export function mcpOAuthClientInput(
  input: McpOAuthClientEdit,
): McpOAuthClientSave | null | undefined;
export function mcpOAuthClientInput(
  input: McpOAuthClientEdit & { authorizationServer?: string },
): (McpOAuthClientSave & { authorizationServer?: string }) | null | undefined {
  const clientId = input.clientId.trim();
  const storedId = input.stored?.oauthClientId;
  if (!clientId) return storedId ? null : undefined;
  const client = {
    clientId,
    clientSecret: input.clientSecret || undefined,
    scope: input.scope.trim() || undefined,
    authorizationParams: input.params.trim() || undefined,
  };
  const authorizationServer = input.authorizationServer?.trim();
  const unchanged =
    clientId === storedId &&
    !client.clientSecret &&
    !client.scope &&
    !client.authorizationParams &&
    (authorizationServer === undefined ||
      authorizationServer === (input.stored?.oauthAuthorizationServer ?? ""));
  if (unchanged) return undefined;
  return authorizationServer === undefined ? client : { ...client, authorizationServer };
}

/** Whether the member can add another account to `server` from `spaceId`: it needs an address to
 * sign in at and a client of the member's own, and is added in the server's own Space so the two
 * move together. A plugin's server comes and goes with the plugin, so it takes none. An older API
 * leaves `manageable` out for the member's own servers. */
export function mcpServerTakesAccounts(
  server: McpServer,
  spaceId: string | null | undefined,
): boolean {
  return (
    server.spaceId === spaceId &&
    server.manageable !== false &&
    !server.organization &&
    !server.accountOfId &&
    !server.installId &&
    server.transport !== "stdio"
  );
}

type QueryDraft = { queryName?: string; queryValue?: string };

export function mcpQueryEditValid(draft: QueryDraft, stored?: string): boolean {
  const name = draft.queryName?.trim();
  return draft.queryValue?.trim() ? Boolean(name) : !name || name === stored;
}

export function mcpQueryInput(draft: QueryDraft, stored?: string) {
  const name = draft.queryName?.trim();
  const secret = draft.queryValue?.trim();
  if (name && secret) return { name, secret };
  return stored && !name ? null : undefined;
}

type McpServerAccountDraft = QueryDraft & {
  name: string;
  headerName: string;
  headerValue: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthParams: string;
};

/** Adds another account to `serverId` with its own header and optional OAuth client. */
export function mcpServerAccountInput(
  serverId: string,
  draft: McpServerAccountDraft,
  expected?: Pick<McpServer, "endpoint" | "transport"> | null,
): McpServerAccountInput {
  return {
    id: serverId,
    name: draft.name.trim(),
    queryAuth: mcpQueryInput(draft),
    headers: mcpServerHeaders({
      storedKeys: [],
      name: draft.headerName,
      value: draft.headerValue,
    }),
    oauthClient: mcpOAuthClientInput({
      clientId: draft.oauthClientId,
      clientSecret: draft.oauthClientSecret,
      scope: draft.oauthScope,
      params: draft.oauthParams,
    }),
    ...(expected?.endpoint ? { expectedEndpoint: expected.endpoint } : {}),
    ...(expected?.transport === "streamable_http" || expected?.transport === "sse"
      ? { expectedTransport: expected.transport }
      : {}),
  };
}

/** What the edit screen can change on a remote server; secrets start blank and blank keeps them. */
export type RemoteMcpServerEdit = {
  queryName: string;
  queryValue: string;
  name: string;
  endpoint: string;
  token: string;
  transport: "streamable_http" | "sse";
  headerName: string;
  headerValue: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthParams: string;
  verbatimResults: boolean;
};

export function remoteMcpServerEdit(server: McpServer): RemoteMcpServerEdit {
  return {
    name: server.name,
    endpoint: server.endpoint ?? "",
    token: "",
    queryName: server.queryParameter ?? "",
    queryValue: "",
    transport: server.transport === "sse" ? "sse" : "streamable_http",
    headerName: server.headerKeys[0] ?? "Authorization",
    headerValue: "",
    oauthClientId: server.oauthClientId ?? "",
    oauthClientSecret: "",
    oauthScope: "",
    oauthParams: "",
    verbatimResults: server.verbatimResults,
  };
}

/** Whether a saved server uses any setting kept under Advanced. */
export function mcpAdvancedInUse(server: McpServer): boolean {
  return (
    server.transport === "sse" ||
    Boolean(server.queryParameter) ||
    server.headerKeys.length > 0 ||
    server.oauthClientId !== null ||
    server.verbatimResults
  );
}

export function remoteMcpServerChanged(server: McpServer, edit: RemoteMcpServerEdit): boolean {
  const stored = server.headerKeys[0];
  return (
    edit.name.trim() !== server.name ||
    edit.endpoint.trim() !== server.endpoint ||
    Boolean(edit.token.trim()) ||
    mcpQueryInput(edit, server.queryParameter) !== undefined ||
    edit.transport !== server.transport ||
    Boolean(edit.headerValue.trim()) ||
    (stored !== undefined && mcpEditedHeaderName(edit.headerName, edit.headerValue) !== stored) ||
    remoteMcpOAuthClient(server, edit) !== undefined ||
    edit.verbatimResults !== server.verbatimResults
  );
}

/** A remote server's saved settings with the edits applied; a stdio server has none. */
export function remoteMcpServerUpdate(
  server: McpServer,
  edit: RemoteMcpServerEdit,
): McpServerConfigInput | null {
  if (server.transport === "stdio") return null;
  return {
    slug: server.slug,
    name: edit.name.trim(),
    description: server.description,
    enabled: server.enabled,
    verbatimResults: edit.verbatimResults,
    transport: edit.transport,
    endpoint: edit.endpoint.trim(),
    queryAuth: mcpQueryInput(edit, server.queryParameter),
    headers: mcpServerHeaders({
      storedKeys: server.headerKeys,
      name: edit.headerName,
      value: edit.headerValue,
    }),
    // A blank token keeps the stored one.
    secret: edit.token.trim() || undefined,
    oauthClient: remoteMcpOAuthClient(server, edit),
  };
}

function remoteMcpOAuthClient(server: McpServer, edit: RemoteMcpServerEdit) {
  return mcpOAuthClientInput({
    clientId: edit.oauthClientId,
    clientSecret: edit.oauthClientSecret,
    scope: edit.oauthScope,
    params: edit.oauthParams,
    stored: server,
  });
}

export type McpToolDraft = { revision: number; all: boolean; names: string[] };

export function mcpToolAccess(server: McpServer, tools: AppPermissionTool[], draft?: McpToolDraft) {
  const saved = server.organizationTools;
  const edit = draft ?? { revision: server.revision, all: saved === null, names: saved ?? [] };
  // Probes can be offline or partial. Every saved grant remains visible and revocable.
  const grantable = tools
    .map((tool) => tool.name)
    .filter((name) => McpToolNamesSchema.element.safeParse(name).success);
  const names = new Set([...grantable, ...(saved ?? []), ...edit.names]);
  const labels = new Map<string, number>();
  const choices = Array.from(names, (name) => {
    const label = appToolLabel(name, server.slug);
    labels.set(label, (labels.get(label) ?? 0) + 1);
    return { name, label };
  });
  const selected = new Set(edit.names);
  const allowed =
    saved === undefined && server.organization && server.manageable !== true
      ? new Set<string>()
      : saved && new Set(saved);
  return {
    personal: tools.filter((tool) => tool.approvalKey && (!allowed || allowed.has(tool.name))),
    choices: choices.map(({ name, label }) => ({
      name,
      label: labels.get(label) === 1 ? label : `${label} (${name})`,
      checked: selected.has(name),
    })),
    edit,
    stale: edit.revision !== server.revision,
    setAll: (all: boolean) => ({ ...edit, all }),
    toggle: (name: string) => ({
      ...edit,
      all: false,
      names: selected.has(name)
        ? edit.names.filter((item) => item !== name)
        : [...edit.names, name],
    }),
    request: {
      id: server.id,
      expectedRevision: edit.revision,
      tools: edit.all ? null : edit.names,
    },
  };
}
