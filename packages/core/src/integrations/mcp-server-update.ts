import type {
  McpOAuthClientCreateInput,
  McpOAuthClientUpdateInput,
  McpServer,
  McpServerAccountInput,
  McpServerConfigInput,
} from "@rakazo/contracts";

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
  stored?: Pick<
    McpServer,
    "oauthClientId" | "oauthAuthorizationServer" | "oauthClientRefId"
  > | null;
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
  // A server linked to a saved OAuth client has no inline client of its own.
  const storedId = input.stored?.oauthClientRefId ? null : input.stored?.oauthClientId;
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

/** Whether the member can add another account to `server` from `spaceId`: one of their own
 * servers, added in its own Space so the two move together. An organization's server is signed in
 * once for every member, and a plugin's comes and goes with the plugin, so neither has accounts.
 * A local server's account runs a command, so it also needs `localAccounts`: this member may add
 * local servers here. An older API leaves `manageable` out for the member's own servers. */
export function mcpServerTakesAccounts(
  server: McpServer,
  spaceId: string | null | undefined,
  localAccounts: boolean,
): boolean {
  return (
    (server.transport !== "stdio" || localAccounts) &&
    server.spaceId === spaceId &&
    server.manageable !== false &&
    !server.organization &&
    !server.accountOfId &&
    !server.installId
  );
}

/** Adds another account to `serverId` with the saved client chosen, the one typed in, or that one
 * saved for reuse in the same request. A remote server's account sends its own header; a local
 * server's its own environment and credential files, its client's authorization server, and its
 * own arguments when any are typed, as none keeps the server's. */
export function mcpServerAccountInput(
  serverId: string,
  draft: McpSavedOAuthClientDraft & { name: string; headerName: string; headerValue: string },
  stdio?: {
    authorizationServer: string;
    args: string;
    env: Record<string, string>;
    files: Record<string, string>;
  },
): McpServerAccountInput {
  const args = stdio?.args.split(/\s+/).filter(Boolean) ?? [];
  const newOAuthClient = mcpSavedOAuthClientToCreate({
    ...draft,
    authorizationServer: stdio?.authorizationServer,
  });
  const edit = {
    clientId: draft.oauthClientId,
    clientSecret: draft.oauthClientSecret,
    scope: draft.oauthScope,
    params: draft.oauthParams,
  };
  return {
    id: serverId,
    name: draft.name.trim(),
    headers: stdio
      ? {}
      : mcpServerHeaders({ storedKeys: [], name: draft.headerName, value: draft.headerValue }),
    ...(draft.oauthClientRefId
      ? { oauthClientRefId: draft.oauthClientRefId }
      : newOAuthClient
        ? { newOAuthClient }
        : {
            oauthClient: stdio
              ? mcpOAuthClientInput({ ...edit, authorizationServer: stdio.authorizationServer })
              : mcpOAuthClientInput(edit),
          }),
    ...(stdio ? { env: stdio.env, files: stdio.files } : {}),
    ...(args.length > 0 ? { args } : {}),
  };
}

/** What the edit screen can change on a remote server; secrets start blank and blank keeps them. */
export type RemoteMcpServerEdit = {
  name: string;
  endpoint: string;
  token: string;
  transport: "streamable_http" | "sse";
  headerName: string;
  headerValue: string;
  oauthClientRefId: string | null;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthParams: string;
  saveOAuthClient: boolean;
  oauthClientName: string;
  verbatimResults: boolean;
};

export function remoteMcpServerEdit(server: McpServer): RemoteMcpServerEdit {
  const refId = server.oauthClientRefId ?? null;
  return {
    name: server.name,
    endpoint: server.endpoint ?? "",
    token: "",
    transport: server.transport === "sse" ? "sse" : "streamable_http",
    headerName: server.headerKeys[0] ?? "Authorization",
    headerValue: "",
    oauthClientRefId: refId,
    oauthClientId: refId ? "" : (server.oauthClientId ?? ""),
    oauthClientSecret: "",
    oauthScope: "",
    oauthParams: "",
    saveOAuthClient: false,
    oauthClientName: "",
    verbatimResults: server.verbatimResults,
  };
}

/** Whether a saved server uses any setting kept under Advanced. */
export function mcpAdvancedInUse(server: McpServer): boolean {
  return (
    server.transport === "sse" ||
    server.headerKeys.length > 0 ||
    server.oauthClientId !== null ||
    Boolean(server.oauthClientRefId) ||
    server.verbatimResults
  );
}

type McpSavedOAuthClientDraft = {
  oauthClientRefId: string | null;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthParams: string;
  saveOAuthClient: boolean;
  oauthClientName: string;
};

/** The client a server save creates for reuse, when its custom client is marked to be saved. */
export function mcpSavedOAuthClientToCreate(
  draft: McpSavedOAuthClientDraft & { authorizationServer?: string },
): McpOAuthClientCreateInput | undefined {
  const clientId = draft.oauthClientId.trim();
  if (draft.oauthClientRefId || !draft.saveOAuthClient || !clientId) return undefined;
  const scope = draft.oauthScope.trim();
  const params = draft.oauthParams.trim();
  const authorizationServer = draft.authorizationServer?.trim();
  return {
    name: draft.oauthClientName.trim(),
    clientId,
    ...(draft.oauthClientSecret ? { clientSecret: draft.oauthClientSecret } : {}),
    ...(scope ? { scope } : {}),
    ...(params ? { authorizationParams: params } : {}),
    ...(authorizationServer ? { authorizationServer } : {}),
  };
}

/** A saved client's edit: its name, plus a new secret or the stored one cleared. */
export function mcpSavedOAuthClientUpdate(draft: {
  id: string;
  name: string;
  clientSecret: string;
  clearSecret: boolean;
}): McpOAuthClientUpdateInput {
  return {
    id: draft.id,
    name: draft.name.trim(),
    ...(draft.clearSecret
      ? { clearSecret: true }
      : draft.clientSecret
        ? { clientSecret: draft.clientSecret }
        : {}),
  };
}

/** Whether a custom OAuth client marked to be saved has a non-empty name. */
export function mcpSavedOAuthClientValid(input: {
  oauthClientRefId: string | null;
  oauthClientId: string;
  saveOAuthClient: boolean;
  oauthClientName: string;
}): boolean {
  if (input.oauthClientRefId || !input.saveOAuthClient || !input.oauthClientId.trim()) return true;
  return Boolean(input.oauthClientName.trim());
}

export function remoteMcpServerChanged(server: McpServer, edit: RemoteMcpServerEdit): boolean {
  const stored = server.headerKeys[0];
  const savedRefChanged = (edit.oauthClientRefId ?? null) !== (server.oauthClientRefId ?? null);
  const savingNewClient = Boolean(
    !edit.oauthClientRefId && edit.saveOAuthClient && edit.oauthClientId.trim(),
  );
  return (
    edit.name.trim() !== server.name ||
    edit.endpoint.trim() !== server.endpoint ||
    Boolean(edit.token.trim()) ||
    edit.transport !== server.transport ||
    Boolean(edit.headerValue.trim()) ||
    (stored !== undefined && mcpEditedHeaderName(edit.headerName, edit.headerValue) !== stored) ||
    savedRefChanged ||
    savingNewClient ||
    (!edit.oauthClientRefId && remoteMcpOAuthClient(server, edit) !== undefined) ||
    edit.verbatimResults !== server.verbatimResults
  );
}

/** A remote server's saved settings with the edits applied; a stdio server has none. */
export function remoteMcpServerUpdate(
  server: McpServer,
  edit: RemoteMcpServerEdit,
): McpServerConfigInput | null {
  if (server.transport === "stdio") return null;
  const nextRefId = edit.oauthClientRefId;
  const newOAuthClient = mcpSavedOAuthClientToCreate(edit);
  const refChanged = (nextRefId ?? null) !== (server.oauthClientRefId ?? null);
  return {
    slug: server.slug,
    name: edit.name.trim(),
    description: server.description,
    enabled: server.enabled,
    verbatimResults: edit.verbatimResults,
    transport: edit.transport,
    endpoint: edit.endpoint.trim(),
    headers: mcpServerHeaders({
      storedKeys: server.headerKeys,
      name: edit.headerName,
      value: edit.headerValue,
    }),
    // A blank token keeps the stored one.
    secret: edit.token.trim() || undefined,
    ...(nextRefId
      ? { oauthClientRefId: nextRefId }
      : newOAuthClient
        ? { newOAuthClient }
        : {
            oauthClient: remoteMcpOAuthClient(server, edit),
            ...(refChanged ? { oauthClientRefId: null } : {}),
          }),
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
