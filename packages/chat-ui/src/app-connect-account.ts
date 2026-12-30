import type { McpServer, MessageBlock, RpcInput, RpcOutput } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import type { AppConnectBlock } from "@rakazo/core";
import {
  appOAuthRequest,
  errorCode,
  mcpEndpointRequiresOAuthClient,
  remoteMcpServerEdit,
  remoteMcpServerUpdate,
} from "@rakazo/core";
import { useEffect, useRef, useState } from "react";

export function accountOptions(
  app: string,
  family: readonly Pick<
    McpServer,
    "id" | "enabled" | "oauthStatus" | "name" | "organization" | "manageable"
  >[],
) {
  return family
    .filter(
      (row) =>
        row.enabled &&
        row.oauthStatus === "connected" &&
        !row.organization &&
        row.manageable !== false,
    )
    .map((row) => {
      const name = row.name.trim();
      return {
        id: row.id,
        label: name && name.toLowerCase() !== app.trim().toLowerCase() ? name : undefined,
      };
    });
}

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
  const intent = appOAuthRequest(block, botId, threadId, messageId);
  const appCard = intent?.card;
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
  const family =
    block.accountParentId && !boundId && appCard && read?.isSuccess
      ? (read?.data?.filter(
          (row) => row.id === block.accountParentId || row.accountOfId === block.accountParentId,
        ) ?? [])
      : [];
  const connected = accountOptions(block.name, family);
  const needsParent = Boolean(block.accountParentId && !boundId && !read?.isSuccess);
  const retryParent =
    needsParent && read && !read.isFetching
      ? () => {
          void read.refetch({ cancelRefetch: false });
        }
      : undefined;
  const existing = connected.find((row) => row.id === block.accountParentId);
  const canAdd = !accountId && (connected.length > 0 || missingAccount);
  const adding = canAdd && accountName !== null;
  const canEdit = Boolean(
    (block.accountParentId || accountId) &&
      !missingAccount &&
      (!adding || existing) &&
      mcpEndpointRequiresOAuthClient(endpoint),
  );

  function accountRequest(editClient: boolean, signal: AbortSignal, selectedId?: string) {
    const create = adding && !editClient && !selectedId;
    // A deleted child can be replaced. A missing root must never fall back to an endpoint match.
    const id = create ? block.accountParentId : (selectedId ?? created?.id ?? intent?.account?.id);
    return {
      card: appCard,
      account:
        appCard && id
          ? { id, addName: create ? accountName?.trim() || null : undefined, editClient }
          : undefined,
      offerSetup: true,
      onServer: ({ server, setupRequired }: RpcOutput<"mcp/servers/connect">) => {
        if (signal.aborted) return;
        if (
          create ||
          (selectedId && selectedId !== block.accountParentId) ||
          (appCard && !intent.account && !server.organization && server.manageable !== false)
        )
          setCreated(server);
        if (setupRequired) setOauthSetupServer(server);
      },
    };
  }
  return {
    appCard,
    accountName,
    setAccountName,
    loadingParent: needsParent && !retryParent,
    retryParent,
    existing,
    connected,
    accountTitle: savedAccount?.name ?? created?.name,
    adding,
    canAdd,
    canEdit,
    showAccountActions: Boolean(
      appCard &&
        !needsParent &&
        !oauthSetupServer &&
        ((block.accountParentId && !accountId) || canEdit),
    ),
    missingName:
      (!!block.accountParentId && missingAccount && !adding) ||
      (adding && !existing && !accountName?.trim()),
    toggleAccount: () => setAccountName(adding ? null : ""),
    oauthSetupServer,
    setOauthSetupServer,
    accountRequest,
  };
}

export async function mcpApprovalSetup(
  error: unknown,
  block: Extract<MessageBlock, { kind: "mcp_approval" }>,
  list: () => Promise<McpServer[]>,
) {
  if (errorCode(error) !== MCP_OAUTH_CLIENT_REQUIRED) throw error;
  const server = (await list()).find((item) => item.id === block.serverId);
  if (
    !server ||
    server.manageable === false ||
    !server.endpoint ||
    server.endpoint !== block.endpoint
  )
    throw error;
  return server;
}

/** Pin edits to the version shown by the form, including after a saved but cancelled sign-in. */
export function useOAuthClientSignIn(
  initial: McpServer,
  card?: RpcInput<"mcp/oauth/begin">["card"],
) {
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
        ...(card?.appProvider ? { card: { ...card, appProvider: card.appProvider } } : {}),
      });
      setServer(saved);
    }
    if (controller.signal.aborted) return "cancelled";
    const result = await actions.signIn(controller.signal);
    if (controller.signal.aborted) return "cancelled";
    return result;
  }
  function cancelSignIn() {
    attempt.current?.abort();
  }
  return { saveClient, cancelSignIn, storedClientId: server.oauthClientId };
}
