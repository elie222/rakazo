import type { McpServer, McpServerAccountInput, RpcInput } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import type { AppConnectBlock } from "@rakazo/core";
import {
  errorCode,
  findOAuthSetupServer,
  mcpEndpointRequiresOAuthClient,
  normalizeMcpEndpoint,
  remoteMcpServerEdit,
  remoteMcpServerUpdate,
} from "@rakazo/core";
import { useEffect, useRef, useState } from "react";

export function useAppConnectAccount(
  block: AppConnectBlock,
  endpoint: string,
  threadId?: string,
  messageId?: string,
) {
  const [accountName, setAccountName] = useState<string | null>(null);
  const [created, setCreated] = useState<McpServer | null>(null);
  const [oauthSetupServer, setOauthSetupServer] = useState<McpServer | null>(null);
  const accountId = block.accountServerId ?? created?.id;
  const adding = !accountId && accountName !== null;
  const canEdit = Boolean(
    block.accountParentId && !adding && mcpEndpointRequiresOAuthClient(endpoint),
  );

  async function authorizeAccount(actions: {
    editClient?: boolean;
    signal: AbortSignal;
    add(input: McpServerAccountInput): Promise<McpServer>;
    list(): Promise<McpServer[]>;
    signIn(serverId?: string): Promise<string>;
    approve(serverId: string): Promise<unknown>;
  }) {
    let id = accountId ?? block.accountParentId;
    if (adding && block.accountParentId) {
      const server = await actions.add({
        id: block.accountParentId,
        name: accountName.trim(),
        headers: {},
        expectedEndpoint: endpoint,
        ...(threadId && messageId ? { card: { threadId, messageId } } : {}),
      });
      if (actions.signal.aborted) return "cancelled";
      setCreated(server);
      id = server.id;
    }
    if (!actions.editClient) {
      try {
        const result = await actions.signIn(id);
        if (actions.signal.aborted) return "cancelled";
        if (id && (result === "connected" || result === "already_connected"))
          await actions.approve(id);
        return result;
      } catch (error) {
        if (actions.signal.aborted || errorCode(error) !== MCP_OAUTH_CLIENT_REQUIRED) throw error;
      }
    }
    const servers = await actions.list();
    if (actions.signal.aborted) return "cancelled";
    const server = id
      ? servers.find(
          (row) =>
            row.id === id &&
            row.enabled &&
            row.manageable !== false &&
            !row.organization &&
            normalizeMcpEndpoint(row.endpoint) === normalizeMcpEndpoint(endpoint),
        )
      : findOAuthSetupServer(servers, endpoint);
    if (!server) return "unavailable";
    setOauthSetupServer(server);
    return "setup";
  }
  return {
    accountName,
    setAccountName,
    accountId,
    accountTitle: created?.name,
    adding,
    canEdit,
    showAccountActions: Boolean(
      block.accountParentId && !oauthSetupServer && (!accountId || canEdit),
    ),
    missingName: adding && !accountName.trim(),
    toggleAccount: () => setAccountName(adding ? null : ""),
    oauthSetupServer,
    setOauthSetupServer,
    authorizeAccount,
  };
}

/** Pin edits to the version shown by the form, including after a saved but cancelled sign-in. */
export function useOAuthClientSignIn(server: McpServer, botId?: string) {
  const revision = useRef(server.revision);
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => () => attempt.current?.abort(), []);
  return async (
    input: { clientId: string; clientSecret: string },
    actions: {
      update(input: RpcInput<"mcp/servers/update">): Promise<McpServer>;
      signIn(signal: AbortSignal): Promise<string>;
      approve(input: { botId: string; serverId: string }): Promise<unknown>;
    },
  ) => {
    const controller = new AbortController();
    attempt.current = controller;
    const config = remoteMcpServerUpdate(server, {
      ...remoteMcpServerEdit(server),
      oauthClientId: input.clientId,
      oauthClientSecret: input.clientSecret,
    });
    if (config && config.oauthClient !== undefined) {
      const saved = await actions.update({
        id: server.id,
        config,
        expectedRevision: revision.current,
      });
      revision.current = saved.revision;
    }
    if (controller.signal.aborted) return "cancelled";
    const result = await actions.signIn(controller.signal);
    if (controller.signal.aborted) return "cancelled";
    if (botId && (result === "connected" || result === "already_connected"))
      await actions.approve({ botId, serverId: server.id });
    return result;
  };
}
