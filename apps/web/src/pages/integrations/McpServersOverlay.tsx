import { t } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { McpServer } from "@rakazo/contracts";
import {
  assistantConnectionMode,
  MCP_OAUTH_CLIENT_REQUIRED,
  mcpServerSignInUnsupported,
} from "@rakazo/contracts";
import type { CatalogMcpServer, McpToolDraft } from "@rakazo/core";
import {
  canShareWithOrganization,
  connectionSharingOrganization,
  isRetryableError,
  mcpServerAccountInput,
  mcpServerTakesAccounts,
  mcpToolAccess,
  organizationOfSpace,
  sameMcpServerAccess,
} from "@rakazo/core";
import { fetchFresh, writeSaved } from "@rakazo/core/query";
import {
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  Field,
  FieldLabel,
  FormActions,
  Spinner,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Ellipsis, Plus, Server } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ErrorNotice } from "../../components/ErrorNotice";
import { AgentAccessControl } from "../../components/integrations/agent-access";
import { McpServerHealthLine } from "../../components/integrations/McpServerHealthLine";
import {
  AvailabilityControl,
  AvailabilityPicker,
  reachesOtherSpaces,
  useOwnSpaces,
} from "../../components/integrations/space-availability";
import { Notice } from "../../components/Notice";
import { OverlayDialog } from "../../components/OverlayDialog";
import { connectMcpOauth, MCP_OAUTH_CHANNEL } from "../../lib/integrations/mcp-connect";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { useBoundSpaceId, useSpaceRpc } from "../../lib/query/space-rpc";
import type { ErrorDetails } from "../../lib/query/user-error";
import { errorCode, errorDetails, errorText } from "../../lib/query/user-error";
import { useOrganizations } from "../../lib/spaces/organizations";

import { ToolPermissions } from "../plugins/tool-permissions";
import { McpServerAccountForm } from "./McpServerAccountForm";
import {
  duplicateEnvNames,
  emptyMcpServerDraft,
  McpServerForm,
  mcpServerConfig,
  mcpServerDraftFor,
} from "./McpServerForm";
import { useMcpAccess } from "./use-mcp-access";

/** How often the list is re-read while a server installs its package or is being tested. */
const INSTALL_POLL_MS = 2500;

/** A server whose authorization server cannot register a client until the user enters one. */
function needsOAuthClient(server: McpServer): boolean {
  return server.health.code === MCP_OAUTH_CLIENT_REQUIRED && !server.oauthClientId;
}

function oauthActionLabel(server: McpServer, pending: boolean): string {
  if (pending) return t`Connecting…`;
  return server.oauthStatus === "none" ? t`Connect OAuth` : t`Reconnect OAuth`;
}

/** Older APIs leave it out, and every server they list is the member's own. */
function manageable(server: McpServer): boolean {
  return server.manageable !== false;
}

function assistantScopedTo(server: McpServer, spaceId: string) {
  return (
    server.spaceId === spaceId &&
    server.availability?.allSpaces === false &&
    server.availability.spaceIds.length === 1 &&
    server.availability.spaceIds[0] === spaceId
  );
}

export function McpServersOverlay({
  onClose,
  startAdding,
  editServerId,
  stdioEnabled,
}: {
  onClose: () => void;
  startAdding?: { botId?: string; catalog?: CatalogMcpServer; onBack: () => void };
  /** Opens with this server's form, as an import's setup checklist does. */
  editServerId?: string;
  /** Whether this deployment runs stdio servers. */
  stdioEnabled: boolean;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<McpServer | null>(null);
  const [toolView, setToolView] = useState<{ serverId: string; open: boolean } | null>(null);
  const toolViewFocus = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState(Boolean(startAdding));
  /** The server another account is being added to. */
  const [accountOf, setAccountOf] = useState<McpServer | null>(null);
  const [deleting, setDeleting] = useState<McpServer | null>(null);
  const [draft, setDraft] = useState(() => {
    const draft = emptyMcpServerDraft("streamable_http");
    const catalog = startAdding?.catalog;
    if (catalog) {
      draft.name = catalog.name;
      draft.endpoint = catalog.source;
      draft.auth = catalog.auth?.type ?? "none";
      draft.headerName = catalog.auth?.headerName ?? "x-api-key";
      draft.catalogNote = catalog.auth?.note ?? "";
    }
    if (startAdding?.botId) draft.access = { allBots: false, botIds: [startAdding.botId] };
    return draft;
  });
  const [focusOAuthClient, setFocusOAuthClient] = useState(false);
  const oauthClientIdInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<ErrorDetails | null>(null);
  const [saving, setSaving] = useState(false);
  const [oauthPending, setOauthPending] = useState<string | null>(null);
  const [testingIds, setTestingIds] = useState<Set<string>>(() => new Set());
  const rpc = useSpaceRpc();
  const boundSpaceId = useBoundSpaceId();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const serversOptions = queries.mcp.servers.list.queryOptions();
  const serversQuery = useQuery({
    ...serversOptions,
    // A freshly saved stdio server installs its package in the background, so its health
    // moves installing -> ok/error on its own, and a test can spend minutes installing.
    // Re-read the list while either is true so the card follows along; a refused request
    // stops it.
    refetchInterval: (query) => {
      const error = query.state.error;
      if (error && !isRetryableError(error)) return false;
      const installing = query.state.data?.some((server) => server.health.status === "installing");
      return testingIds.size > 0 || installing ? INSTALL_POLL_MS : false;
    },
  });
  const {
    botsOptions,
    assignmentsOptions,
    bots,
    assignmentsReady,
    agentsSave,
    accessError,
    accessOf,
    setServerAgents,
    loadFailed: accessFailed,
  } = useMcpAccess();
  const mcpBrowser = desktopBridge()?.mcpBrowser;
  const servers = serversQuery.data ?? [];
  const spaces = useOwnSpaces();
  const spaceCount = spaces.length;
  const assistantMode = assistantConnectionMode({
    transport: draft.transport,
    endpoint: draft.endpoint.trim(),
  });
  const assistant = Boolean(assistantMode);
  const { organizations, activeOrganizationId } = useOrganizations();
  // The organization of the Space this overlay saves to, not the one another tab selected. An
  // overlay that follows the selection, or a shell bound to no Space, acts in the Space the
  // server resolves, which `me` names.
  const me = useQuery({
    ...queries.me.queryOptions(),
    enabled: assistant || typeof boundSpaceId !== "string",
  }).data;
  const actingSpaceId = boundSpaceId ?? me?.spaceId;
  const directUnavailable = assistantMode === "direct" && me && !me.localAssistantChat;
  const needsBearer = !editing && draft.auth !== "bearer";
  const assistantSpace = spaces.find(
    (space) => space.id === actingSpaceId && space.isPersonalDefault,
  );
  const assistantBots =
    assistant && assistantSpace && me
      ? bots.filter((bot) => bot.ownerId === me.userId && bot.spaceId === assistantSpace.id)
      : [];
  const unsupportedAssistant = Boolean(
    editing?.organization || editing?.installId || editing?.accountOfId,
  );
  const canSaveAssistant =
    assistantSpace &&
    !directUnavailable &&
    !needsBearer &&
    !unsupportedAssistant &&
    assignmentsReady &&
    !draft.access.allBots &&
    draft.access.botIds.length === 1 &&
    assistantBots.some((bot) => bot.id === draft.access.botIds[0]);
  const organization =
    boundSpaceId === undefined
      ? organizations.find((candidate) => candidate.id === activeOrganizationId)
      : organizationOfSpace(organizations, actingSpaceId);
  const organizationName = connectionSharingOrganization(organization);
  const accessQuery = useQuery({
    ...queries.mcp.servers.spaceAccess.queryOptions(),
    enabled: canShareWithOrganization(organization),
  });
  const access = canShareWithOrganization(organization) ? accessQuery.data : undefined;
  const excluded =
    access?.servers.filter((item) => !servers.some((server) => server.id === item.id)) ?? [];
  function spacePicker(item: NonNullable<typeof access>["servers"][number]) {
    return (
      <AvailabilityControl
        kind="mcpServer"
        id={item.id}
        availability={item.availability}
        options={access?.spaces}
        onChanged={() => Promise.all([accessQuery.refetch(), serversQuery.refetch()])}
      />
    );
  }
  const loadFailed = accessQuery.isError || serversQuery.isError || accessFailed;
  const shownError =
    error ?? accessError ?? (loadFailed ? errorDetails(t`Could not load MCP servers`) : null);

  /** Clears what the last action reported, before the next one runs. */
  function clearError() {
    setError(null);
    agentsSave.reset();
  }

  /** Reads everything again with requests sent after a change. */
  async function refresh() {
    await Promise.all([
      fetchFresh(queryClient, serversOptions),
      ...(canShareWithOrganization(organization) ? [accessQuery.refetch()] : []),
      fetchFresh(queryClient, botsOptions),
      fetchFresh(queryClient, assignmentsOptions),
    ]);
  }

  const openedEditServer = useRef(false);
  useEffect(() => {
    if (!editServerId || openedEditServer.current) return;
    const server = servers.find((item) => item.id === editServerId);
    if (!server || !manageable(server) || !assignmentsReady) return;
    openedEditServer.current = true;
    startEditing(server);
  }, [editServerId, servers, assignmentsReady]);

  useEffect(() => {
    // BroadcastChannel instead of window.opener messaging: provider login
    // pages with COOP sever the opener link, but the channel is origin-scoped
    // and unaffected.
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type !== "mcp-oauth-complete") return;
      setOauthPending(null);
      void refresh().catch(() => undefined);
    };
    return () => channel.close();
  }, [queries]);

  function resetForm() {
    setEditing(null);
    setAdding(false);
    setAccountOf(null);
    setDraft((current) =>
      emptyMcpServerDraft(stdioEnabled ? current.transport : "streamable_http"),
    );
  }

  function startEditing(server: McpServer, showOAuthClient = needsOAuthClient(server)) {
    resetForm();
    clearError();
    setEditing(server);
    setDraft(mcpServerDraftFor(server, accessOf(server), showOAuthClient));
    if (showOAuthClient) setFocusOAuthClient(true);
  }

  useEffect(() => {
    if (!focusOAuthClient || !draft.advancedOpen) return;
    oauthClientIdInput.current?.focus();
    setFocusOAuthClient(false);
  }, [focusOAuthClient, draft.advancedOpen]);

  async function saveServer() {
    if (assistant && !canSaveAssistant) return;
    if (draft.transport === "stdio" && duplicateEnvNames(draft.envRows).size > 0) return;
    clearError();
    if (!draft.name.trim()) {
      setError(errorDetails(t`Add a server name.`));
      return;
    }
    if (draft.transport !== "stdio" && !draft.endpoint.trim()) {
      setError(errorDetails(t`Add an HTTPS server URL.`));
      return;
    }
    if (draft.transport === "stdio" && !draft.command.trim()) {
      setError(errorDetails(t`Add a stdio command.`));
      return;
    }
    // A stdio server has no URL to discover its OAuth provider from.
    if (
      draft.transport === "stdio" &&
      draft.oauthClientId.trim() &&
      !draft.oauthAuthorizationServer.trim()
    ) {
      setDraft((current) => ({ ...current, advancedOpen: true }));
      setError(errorDetails(t`Add the OAuth client's authorization server.`));
      return;
    }
    setSaving(true);
    try {
      const config = mcpServerConfig(draft, editing);
      if (editing) {
        const update = {
          id: editing.id,
          config: {
            ...config,
            slug: editing.slug,
            description: editing.description,
            enabled: editing.enabled,
          },
        };
        await (sameMcpServerAccess(draft.access, accessOf(editing))
          ? rpc.mcp.servers.update(update)
          : rpc.mcp.servers.save({ ...update, access: draft.access }));
        if (assistant && assistantSpace && !assistantScopedTo(editing, assistantSpace.id)) {
          await rpc.availability.set({
            kind: "mcpServer",
            id: editing.id,
            allSpaces: false,
            spaceIds: [assistantSpace.id],
          });
        }
        await refresh();
        resetForm();
        return;
      }
      const spaceIds = assistant && assistantSpace ? [assistantSpace.id] : draft.spaceIds;
      const created =
        draft.organization && !assistant
          ? await rpc.mcp.servers.createForOrganization(config)
          : spaceIds
            ? await rpc.mcp.servers.createInSpaces({
                config,
                access: draft.access,
                spaceIds,
              })
            : draft.access.allBots
              ? await rpc.mcp.servers.create(config)
              : await rpc.mcp.servers.createForBots({ config, botIds: draft.access.botIds });
      await refresh();
      resetForm();
      if (draft.auth === "oauth" && draft.transport !== "stdio") {
        setSaving(false);
        await connectOAuth(created);
        return;
      }
      // A remote server is checked in the background; wait for that check so a server
      // that cannot work as entered says so now. It starts after the refresh, whose read
      // the test's cache write would otherwise cancel.
      if (created.health.status === "unknown" && !created.health.checkedAt)
        void testServer(created, false);
    } catch (err) {
      setError(errorDetails(err, editing ? t`Could not save` : t`Could not add MCP server`));
    } finally {
      setSaving(false);
    }
  }

  function startAddingAccount(server: McpServer) {
    resetForm();
    clearError();
    // The form follows its server's transport, and the account sends its own value under the
    // header name its server uses.
    setDraft((current) => ({
      ...current,
      transport: server.transport,
      ...(server.headerKeys[0] ? { headerName: server.headerKeys[0] } : {}),
    }));
    setAccountOf(server);
  }

  async function saveAccount(server: McpServer) {
    clearError();
    setSaving(true);
    try {
      await rpc.mcp.servers.addAccount(mcpServerAccountInput(server.id, draft, server));
      await refresh();
      resetForm();
    } catch (err) {
      setError(errorDetails(err, t`Could not add account`));
    } finally {
      setSaving(false);
    }
  }

  async function connectOAuth(server: McpServer) {
    clearError();
    setOauthPending(server.id);
    try {
      const result = await connectMcpOauth(server.id, boundSpaceId);
      if (result !== "cancelled") setOauthPending(null);
      await refresh();
      if (result === "connected") return;
      if (result === "already_connected") {
        setError(
          errorDetails(
            t`This server is already connected. Disconnect it first to authorize again.`,
          ),
        );
        return;
      }
      if (result === "authorization_not_requested") {
        setError(errorDetails(t`This server did not request browser authorization.`));
        return;
      }
      setOauthPending((current) => (current === server.id ? null : current));
    } catch (err) {
      setOauthPending(null);
      if (errorCode(err) === MCP_OAUTH_CLIENT_REQUIRED) {
        startEditing(server, true);
        void refresh().catch(() => undefined);
      }
      setError(errorDetails(err, t`Could not start OAuth`));
    }
  }

  const removeServer = useSave({
    save: async (id: string, client) => {
      await client.mcp.servers.remove({ id });
      await mcpBrowser?.clear(id).catch(() => undefined);
    },
    stale: [
      serversOptions.queryKey,
      queries.mcp.servers.spaceAccess.key(),
      botsOptions.queryKey,
      assignmentsOptions.queryKey,
    ],
    onSaved: (_, id) => {
      if (editing?.id === id) resetForm();
      setDeleting(null);
    },
  });

  async function testServer(server: McpServer, announce = true) {
    clearError();
    setTestingIds((current) => new Set(current).add(server.id));
    try {
      const updated = await rpc.mcp.servers.test({ id: server.id });
      await writeSaved(queryClient, serversOptions.queryKey, (current) =>
        (current ?? []).map((item) => (item.id === updated.id ? updated : item)),
      );
      if (!announce) return;
      if (updated.health.status === "ok") {
        toast.success(t`${updated.name} is running`);
      } else if (updated.health.status === "error") {
        toast.error(t`${updated.name} is not working`);
      }
    } catch (err) {
      setError(errorDetails(err, t`Could not test MCP server`));
    } finally {
      setTestingIds((current) => {
        const next = new Set(current);
        next.delete(server.id);
        return next;
      });
    }
  }

  async function disconnectOAuth(server: McpServer) {
    clearError();
    try {
      setOauthPending(server.id);
      // Forget the provider's cookies too, so the next Connect can pick another account.
      await mcpBrowser?.clear(server.id);
      await rpc.mcp.oauth.disconnect({ serverId: server.id });
      await refresh();
    } catch (err) {
      setError(errorDetails(err, t`Could not disconnect OAuth`));
    } finally {
      setOauthPending(null);
    }
  }

  // A save refreshes the list before it resets the form, so the form waits for the reset.
  const formOpen =
    (saving && !accountOf) ||
    adding ||
    editing !== null ||
    (serversQuery.isSuccess && servers.length === 0 && !excluded.length);
  const toolsServer =
    !formOpen && !accountOf && toolView?.open
      ? servers.find((server) => server.id === toolView.serverId && manageable(server))
      : undefined;
  useEffect(() => {
    if (toolView) toolViewFocus.current?.focus();
  }, [toolView]);

  const serverIds = new Set(servers.map((server) => server.id));
  /** A server's accounts sit under it; one whose server is gone stands on its own. */
  const accountsOf = (server: McpServer) =>
    servers.filter((account) => account.accountOfId === server.id);
  const topLevel = servers.filter(
    (server) => !server.accountOfId || !serverIds.has(server.accountOfId),
  );
  const personal = topLevel.filter((server) => !server.organization);
  const organizationServers = topLevel.filter((server) => server.organization);
  function renderWithAccounts(server: McpServer) {
    return [
      renderServer(server),
      ...accountsOf(server).map((account) => renderServer(account, true)),
    ];
  }

  function renderServer(server: McpServer, account = false) {
    const assistantServer = Boolean(assistantConnectionMode(server));
    const oauth =
      (server.transport !== "stdio" || server.oauthClientId) &&
      !needsOAuthClient(server) &&
      !mcpServerSignInUnsupported(server);
    // A working server does not need signing in up front, so the action waits in its menu.
    const signInFirst =
      oauth &&
      (server.oauthStatus === "reconnect" ||
        (server.oauthStatus === "none" && server.health.status !== "ok"));
    const pending = oauthPending === server.id;
    const testing = testingIds.has(server.id);
    const working = server.health.status === "ok" && !testing;
    const canManage = manageable(server);
    const botAccess = canManage && !server.organization ? accessOf(server) : undefined;
    const toolCount = working ? server.health.toolCount : null;
    const shared =
      server.organization && canManage
        ? access?.servers.find((item) => item.id === server.id)
        : undefined;
    // Listing launches the server, which only someone who manages it may do.
    const listsTools = canManage && (Boolean(toolCount) || server.organizationTools !== undefined);
    return (
      <li
        key={server.id}
        data-testid="mcp-server"
        className={`flex items-center justify-between gap-3 py-3${account ? " ps-6" : ""}`}
      >
        {server.organization ? (
          <Server aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        ) : null}
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-baseline gap-2">
            <span
              title={server.endpoint ?? server.command ?? server.slug}
              className="truncate text-body font-medium text-foreground"
            >
              {server.name}
            </span>
            {toolCount !== null && !listsTools ? (
              <span className="shrink-0 text-label text-muted-foreground">
                <Plural value={toolCount} one="# tool" other="# tools" />
              </span>
            ) : null}
          </div>
          {account || shared ? null : (
            <p className="truncate text-label text-muted-foreground">
              {server.endpoint ?? server.command ?? server.slug}
            </p>
          )}
          <McpServerHealthLine health={server.health} checking={testing} />
          {botAccess && !assistantServer ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 empty:hidden">
              {/* An account is available wherever its server is. */}
              {server.installId || account ? null : (
                <AvailabilityControl
                  kind="mcpServer"
                  id={server.id}
                  availability={server.availability}
                  onChanged={() => serversQuery.refetch()}
                />
              )}

              <AgentAccessControl
                withOneBot
                bots={bots}
                access={botAccess}
                disabled={!assignmentsReady || agentsSave.pending}
                onChange={(access) => setServerAgents(server, access)}
              />
            </div>
          ) : null}
          {botAccess &&
          assistantServer &&
          assistantSpace &&
          !server.installId &&
          !account &&
          assignmentsReady &&
          (!assistantScopedTo(server, assistantSpace.id) ||
            botAccess.allBots ||
            botAccess.botIds.length !== 1) ? (
            <Button type="button" variant="text" size="xs" onClick={() => startEditing(server)}>
              <Trans>Fix access</Trans>
            </Button>
          ) : null}
          {listsTools && !server.organization ? (
            <Button
              ref={server.id === toolView?.serverId ? toolViewFocus : undefined}
              type="button"
              variant="text"
              size="xs"
              onClick={() => setToolView({ serverId: server.id, open: true })}
            >
              <Trans>Tool permissions</Trans>
            </Button>
          ) : null}
        </div>
        {canManage ? (
          <div className="flex shrink-0 items-center gap-1">
            {signInFirst ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => void connectOAuth(server)}
              >
                {oauthActionLabel(server, pending)}
              </Button>
            ) : null}
            {shared ? spacePicker(shared) : null}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    ref={
                      server.organization && server.id === toolView?.serverId
                        ? toolViewFocus
                        : undefined
                    }
                    aria-label={t`Actions for ${server.name}`}
                  />
                }
              >
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem onClick={() => startEditing(server)}>
                  <Trans>Edit</Trans>
                </DropdownMenuItem>
                {listsTools && server.organization ? (
                  <DropdownMenuItem
                    onClick={() => setToolView({ serverId: server.id, open: true })}
                  >
                    <Trans>Tool permissions</Trans>
                  </DropdownMenuItem>
                ) : null}
                {!assistantServer && mcpServerTakesAccounts(server, actingSpaceId) ? (
                  <DropdownMenuItem onClick={() => startAddingAccount(server)}>
                    <Trans>Add account</Trans>
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  disabled={testing || server.health.status === "installing"}
                  onClick={() => void testServer(server)}
                >
                  <Trans>Test connection</Trans>
                </DropdownMenuItem>
                {oauth && !signInFirst ? (
                  <DropdownMenuItem disabled={pending} onClick={() => void connectOAuth(server)}>
                    {oauthActionLabel(server, pending)}
                  </DropdownMenuItem>
                ) : null}
                {oauth && server.oauthStatus !== "none" ? (
                  <DropdownMenuItem disabled={pending} onClick={() => void disconnectOAuth(server)}>
                    <Trans>Disconnect</Trans>
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => {
                    clearError();
                    removeServer.reset();
                    setDeleting(server);
                  }}
                >
                  <Trans>Delete</Trans>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}
      </li>
    );
  }

  return (
    <>
      <OverlayDialog
        onClose={onClose}
        size="md"
        headerBorder
        closeLabel={t`Close MCP servers`}
        headerLeading={
          toolsServer ? (
            <Button
              ref={toolViewFocus}
              type="button"
              variant="ghost"
              size="icon-sm"
              className="-ms-2 text-muted-foreground"
              aria-label={t`Back`}
              onClick={() => setToolView({ serverId: toolsServer.id, open: false })}
            >
              <ArrowLeft className="rtl:rotate-180" />
            </Button>
          ) : undefined
        }
        title={toolsServer ? <Trans>Tool permissions</Trans> : <Trans>MCP servers</Trans>}
        description={toolsServer?.name}
        headerActions={
          formOpen || accountOf || toolsServer ? null : (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                clearError();
                setAdding(true);
              }}
            >
              <Plus />
              <Trans>Add server</Trans>
            </Button>
          )
        }
        banner={shownError && !toolsServer ? <ErrorNotice error={shownError} /> : null}
      >
        {toolsServer ? (
          <McpServerTools key={toolsServer.id} server={toolsServer} />
        ) : accountOf ? (
          <McpServerAccountForm
            server={accountOf}
            draft={draft}
            setDraft={setDraft}
            saving={saving}
            onBack={resetForm}
            onSave={() => void saveAccount(accountOf)}
          />
        ) : formOpen ? (
          <McpServerForm
            draft={draft}
            setDraft={setDraft}
            editing={editing}
            spacePicker={
              assistant ? (
                directUnavailable ? (
                  <Notice tone="warning">
                    <Trans>
                      Start Rakazo with local assistant chat enabled to connect this server.
                    </Trans>
                  </Notice>
                ) : needsBearer ? (
                  <Notice tone="warning">
                    <Trans>Choose Bearer token to connect this assistant.</Trans>
                  </Notice>
                ) : unsupportedAssistant ? (
                  <Notice tone="warning">
                    <Trans>Add a personal server for this assistant.</Trans>
                  </Notice>
                ) : assistantSpace ? (
                  <span className="text-body-sm text-muted-foreground">
                    <Trans>Only in {assistantSpace.name}</Trans>
                  </span>
                ) : spaces.length ? (
                  <Notice tone="warning">
                    <Trans>Open your personal space to set up this assistant.</Trans>
                  </Notice>
                ) : null
              ) : !editing && !draft.organization && actingSpaceId && spaces.length > 1 ? (
                <AvailabilityPicker
                  spaces={spaces}
                  saving={saving}
                  requiredSpaceId={actingSpaceId}
                  availability={{
                    allSpaces: !draft.spaceIds,
                    spaceIds: draft.spaceIds ?? [actingSpaceId],
                  }}
                  save={(next) =>
                    setDraft((current) => ({
                      ...current,
                      spaceIds: next.allSpaces ? undefined : next.spaceIds,
                    }))
                  }
                />
              ) : null
            }
            canGoBack={Boolean(adding && startAdding) || servers.length > 0 || excluded.length > 0}
            saving={saving}
            stdioEnabled={stdioEnabled}
            bots={assistant ? assistantBots : bots}
            assignmentsReady={assignmentsReady}
            singleBot={assistant}
            accessInvalid={assistant && !canSaveAssistant}
            organizationName={assistant ? null : organizationName}
            accountOfName={servers.find((server) => server.id === editing?.accountOfId)?.name}
            oauthClientIdInput={oauthClientIdInput}
            onBack={adding && startAdding ? startAdding.onBack : resetForm}
            onSave={() => void saveServer()}
          />
        ) : (
          <div className="-my-3 space-y-3">
            {personal.length ? (
              <ul className="divide-y divide-border">{personal.flatMap(renderWithAccounts)}</ul>
            ) : null}
            {organizationServers.length || excluded.length ? (
              <section>
                <div className="flex items-center justify-between pt-3 text-label font-medium text-muted-foreground">
                  <h3>
                    <Trans>Organization</Trans>
                  </h3>
                  {access &&
                  (access.spaces.length > 1 ||
                    access.servers.some((item) => !item.availability.allSpaces)) ? (
                    <span className="pe-10">
                      <Trans>Available in</Trans>
                    </span>
                  ) : null}
                </div>
                <ul className="divide-y divide-border">
                  {organizationServers.flatMap(renderWithAccounts)}
                  {excluded.map((item) => (
                    <li key={item.id} className="flex items-center gap-3 py-3 pe-8">
                      <Server aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate text-body font-medium">
                        {item.name}
                      </span>
                      {spacePicker(item)}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        )}
      </OverlayDialog>
      {deleting ? (
        <ConfirmDialog
          onCancel={() => setDeleting(null)}
          title={
            reachesOtherSpaces(deleting.availability, spaceCount) ? (
              <Trans>Remove from every space?</Trans>
            ) : (
              t`Delete ${deleting.name}?`
            )
          }
          busy={removeServer.pending}
          error={
            removeServer.error
              ? errorDetails(removeServer.error, t`Could not delete MCP server`).message
              : null
          }
          onConfirm={() => removeServer.run(deleting.id)}
          confirmLabel={<Trans>Delete</Trans>}
        />
      ) : null}
    </>
  );
}

function McpServerTools({ server }: { server: McpServer }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const probe = server.health.status === "ok" && Boolean(server.health.toolCount);
  const read = queries.mcp.servers.tools.queryOptions({ input: { id: server.id } });
  const tools = useQuery({
    ...read,
    queryKey: [...read.queryKey, server.revision],
    enabled: probe,
    staleTime: 0,
    // A failure is the server's own, and asking again would launch it a second time.
    retry: false,
  });
  const [draft, setDraft] = useState<McpToolDraft>();
  const access = mcpToolAccess(server, probe ? (tools.data ?? []) : [], draft);
  const save = useSave({
    save: (_: undefined, rpc) => rpc.mcp.servers.organizationTools(access.request),
    stale: [queries.mcp.servers.list.key()],
    onSaved: () => setDraft(undefined),
    failed: t`Could not save tool access`,
    onFailed: () => queryClient.invalidateQueries({ queryKey: queries.mcp.servers.list.key() }),
  });
  if (draft !== undefined)
    return (
      <div className="space-y-3">
        {access.stale && !save.pending ? (
          <Notice tone="warning">
            <Trans>This server changed. Cancel to review the latest tool access.</Trans>
          </Notice>
        ) : null}
        <Field orientation="horizontal">
          <Checkbox
            id="organization-all-tools"
            checked={draft.all}
            disabled={save.pending || access.stale}
            onCheckedChange={(all) => setDraft(access.setAll(all))}
          />
          <FieldLabel htmlFor="organization-all-tools">
            <Trans>Allow all current and future tools</Trans>
          </FieldLabel>
        </Field>
        {!draft.all &&
          access.choices.map(({ name, label, checked }, index) => (
            <Field key={name} orientation="horizontal">
              <Checkbox
                id={`organization-tool-${index}`}
                checked={checked}
                disabled={save.pending || access.stale}
                onCheckedChange={() => setDraft(access.toggle(name))}
              />
              <FieldLabel htmlFor={`organization-tool-${index}`}>{label}</FieldLabel>
            </Field>
          ))}
        <FormActions>
          <Button variant="secondary" disabled={save.pending} onClick={() => setDraft(undefined)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button disabled={save.pending || access.stale} onClick={() => save.run(undefined)}>
            <Trans>Save organization access</Trans>
          </Button>
        </FormActions>
      </div>
    );
  return (
    <>
      {server.organizationTools !== undefined ? (
        <Button variant="secondary" size="sm" onClick={() => setDraft(access.edit)}>
          <Trans>Edit organization access</Trans>
        </Button>
      ) : null}
      {probe && tools.isError ? (
        <Notice tone="error">{errorText(tools.error, t`Could not load permissions`)}</Notice>
      ) : probe && !tools.data ? (
        <Spinner aria-label={t`Loading tool permissions…`} className="text-muted-foreground" />
      ) : !tools.data?.length && server.organizationTools === undefined ? (
        <Empty>
          <EmptyDescription>
            <Trans>No configurable tools.</Trans>
          </EmptyDescription>
        </Empty>
      ) : access.personal.length ? (
        <ToolPermissions tools={access.personal} slug={server.slug} compact />
      ) : null}
    </>
  );
}
