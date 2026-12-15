import type { McpServer, McpServerAccountInput, RpcInput } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import type { AppConnectBlock } from "@rakazo/core";
import {
  errorCode,
  findOAuthSetupServer,
  mcpEndpointRequiresOAuthClient,
  mcpPresetForBlock,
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
  read?: {
    data?: readonly McpServer[];
    isSuccess: boolean;
    isFetching: boolean;
    refetch(options: { cancelRefetch: boolean }): Promise<unknown>;
  },
  botId?: string,
) {
  const [accountName, setAccountName] = useState<string | null>(null);
  const [created, setCreated] = useState<McpServer | null>(null);
  const [oauthSetupServer, setOauthSetupServer] = useState<McpServer | null>(null);
  const preset = mcpPresetForBlock(block);
  const appCard =
    botId && threadId && messageId && preset?.url && preset.signIn && !preset.deviceFlow
      ? { botId, threadId, messageId, appProvider: block.provider }
      : undefined;
  const boundId = created?.id ?? block.accountServerId;
  const savedAccount = read?.data?.find((row) => row.id === boundId);
  const [checkedId, setCheckedId] = useState<string>();
  const refetch = read?.refetch;
  // A card update can precede the server-list notification. A cached omission is not a deletion.
  useEffect(() => {
    if (!block.accountServerId || !refetch) return;
    let active = true;
    const id = block.accountServerId;
    void refetch({ cancelRefetch: false }).then(() => {
      if (active) setCheckedId(id);
    });
    return () => {
      active = false;
    };
  }, [block.accountServerId, refetch]);
  const fresh = Boolean(boundId && checkedId === boundId && read?.isSuccess && !read.isFetching);
  const missingAccount = fresh && !savedAccount;
  useEffect(() => {
    if (fresh && created) {
      setCreated(null);
      setAccountName(null);
    }
    if (oauthSetupServer && boundId && (missingAccount || oauthSetupServer.id !== boundId))
      setOauthSetupServer(null);
  }, [fresh, created, missingAccount, oauthSetupServer, boundId]);
  const accountId = missingAccount ? undefined : boundId;
  const adding = !accountId && accountName !== null;
  const canEdit = Boolean(
    block.accountParentId && !missingAccount && !adding && mcpEndpointRequiresOAuthClient(endpoint),
  );

  async function authorizeAccount(actions: {
    editClient?: boolean;
    signal: AbortSignal;
    add(input: McpServerAccountInput): Promise<McpServer>;
    list(): Promise<McpServer[]>;
    signIn(serverId?: string): Promise<string>;
  }) {
    if (missingAccount && !adding) return "unavailable";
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
    appCard,
    accountName,
    setAccountName,
    accountId,
    accountTitle: savedAccount?.name ?? created?.name,
    adding,
    canEdit,
    showAccountActions: Boolean(
      block.accountParentId && !oauthSetupServer && (!accountId || canEdit),
    ),
    missingName: (missingAccount && !adding) || (adding && !accountName.trim()),
    toggleAccount: () => setAccountName(adding ? null : ""),
    oauthSetupServer,
    setOauthSetupServer,
    authorizeAccount,
  };
}

/** Pin edits to the version shown by the form, including after a saved but cancelled sign-in. */
export function useOAuthClientSignIn(initial: McpServer) {
  const [server, setServer] = useState(initial);
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => () => attempt.current?.abort(), []);
  async function saveClient(
    input: { clientId: string; clientSecret: string },
    actions: {
      update(input: RpcInput<"mcp/servers/update">): Promise<McpServer>;
      signIn(signal: AbortSignal): Promise<string>;
    },
  ) {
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
        expectedRevision: server.revision,
      });
      setServer(saved);
    }
    if (controller.signal.aborted) return "cancelled";
    const result = await actions.signIn(controller.signal);
    if (controller.signal.aborted) return "cancelled";
    return result;
  }
  return { saveClient, storedClientId: server.oauthClientId };
}
