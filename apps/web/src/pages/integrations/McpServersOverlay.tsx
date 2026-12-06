import { t } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { BotMcpServer, McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import {
  connectionSharingOrganization,
  isRetryableError,
  mcpSavedOAuthClientValid,
  mcpServerAccountInput,
  organizationOfSpace,
  sameMcpServerAccess,
} from "@rakazo/core";
import { fetchFresh, writeSaved } from "@rakazo/core/query";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  Spinner,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Ellipsis, Plus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ErrorNotice } from "../../components/ErrorNotice";
import type { AgentAccess } from "../../components/integrations/agent-access";
import { AgentAccessControl } from "../../components/integrations/agent-access";
import { McpServerHealthLine } from "../../components/integrations/McpServerHealthLine";
import {
  AvailabilityControl,
  reachesOtherSpaces,
  useOwnSpaces,
} from "../../components/integrations/space-availability";
import { Notice } from "../../components/Notice";
import { connectMcpOauth, MCP_OAUTH_CHANNEL } from "../../lib/integrations/mcp-connect";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { useBoundSpaceId, useSpaceRpc } from "../../lib/query/space-rpc";
import type { ErrorDetails } from "../../lib/query/user-error";
import { errorCode, errorDetails, errorText } from "../../lib/query/user-error";
import { useOrganizations } from "../../lib/spaces/organizations";
import { ToolPermissions } from "../plugins/tool-permissions";
import { McpSavedOAuthClients } from "./McpSavedOAuthClients";
import { McpServerAccountForm } from "./McpServerAccountForm";
import {
  duplicateEnvNames,
  emptyMcpServerDraft,
  McpServerForm,
  mcpServerConfig,
  mcpServerDraftFor,
} from "./McpServerForm";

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

export function McpServersOverlay({
  onClose,
  editServerId,
  stdioEnabled,
}: {
  onClose: () => void;
  /** Opens with this server's form, as an import's setup checklist does. */
  editServerId?: string;
  /** Whether this deployment runs stdio servers. */
  stdioEnabled: boolean;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<McpServer | null>(null);
  const [toolView, setToolView] = useState<{ serverId: string; open: boolean } | null>(null);
  const [clientsOpen, setClientsOpen] = useState(false);
  const toolViewFocus = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState(false);
  /** The server another account is being added to. */
  const [accountOf, setAccountOf] = useState<McpServer | null>(null);
  const [deleting, setDeleting] = useState<McpServer | null>(null);
  const [draft, setDraft] = useState(() => emptyMcpServerDraft("streamable_http"));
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
  const botsOptions = queries.bots.list.queryOptions();
  const botsQuery = useQuery(botsOptions);
  const assignmentsOptions = queries.mcp.assignments.all.queryOptions();
  const assignmentsQuery = useQuery(assignmentsOptions);
  const oauthClientsOptions = queries.mcp.oauthClients.list.queryOptions();
  const oauthClientsQuery = useQuery(oauthClientsOptions);
  const mcpBrowser = desktopBridge()?.mcpBrowser;
  const servers = serversQuery.data ?? [];
  const savedClients = oauthClientsQuery.data ?? [];
  const spaceCount = useOwnSpaces().length;
  const { organizations, activeOrganizationId } = useOrganizations();
  // The organization of the Space this overlay saves to, not the one another tab selected. A
  // shell bound to no Space acts in the one the server pins, which `me` names.
  const me = useQuery({ ...queries.me.queryOptions(), enabled: boundSpaceId === null }).data;
  const organization =
    boundSpaceId === undefined
      ? organizations.find((candidate) => candidate.id === activeOrganizationId)
      : organizationOfSpace(organizations, boundSpaceId ?? me?.spaceId);
  const organizationName = connectionSharingOrganization(organization);
  const bots = useMemo(
    () => (botsQuery.data ?? []).filter((bot) => !bot.archivedAt),
    [botsQuery.data],
  );
  const botAssignments = useMemo(() => {
    const assignments = assignmentsQuery.data ?? [];
    return Object.fromEntries(
      bots.map((bot) => [bot.id, assignments.filter((assignment) => assignment.botId === bot.id)]),
    ) as Record<string, BotMcpServer[]>;
  }, [bots, assignmentsQuery.data]);
  // replace() overwrites a bot's whole list, so changes wait for a read of every assignment.
  const assignmentsReady = assignmentsQuery.isSuccess && !assignmentsQuery.isFetching;
  const loadFailed =
    serversQuery.isError ||
    botsQuery.isError ||
    assignmentsQuery.isError ||
    oauthClientsQuery.isError;
  // A change sends the whole list of bots, so the next one waits until this one is shown.
  const agentsSave = useSave({
    save: async (input: AgentAccess & { id: string }, client) => {
      const updated = await client.mcp.servers.agents(input);
      await Promise.all([
        writeSaved(queryClient, serversOptions.queryKey, (current) =>
          (current ?? []).map((item) => (item.id === input.id ? updated.server : item)),
        ),
        writeSaved(queryClient, assignmentsOptions.queryKey, (all) => [
          ...(all ?? []).filter((entry) => entry.serverId !== input.id),
          ...updated.assignments,
        ]),
      ]);
    },
  });
  const accessError = agentsSave.error
    ? errorDetails(agentsSave.error, t`Could not update bot access`)
    : null;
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
      fetchFresh(queryClient, botsOptions),
      fetchFresh(queryClient, assignmentsOptions),
      fetchFresh(queryClient, oauthClientsOptions),
    ]);
  }

  const openedEditServer = useRef(false);
  useEffect(() => {
    if (!editServerId || openedEditServer.current) return;
    const server = servers.find((item) => item.id === editServerId);
    if (!server || !manageable(server)) return;
    openedEditServer.current = true;
    startEditing(server);
  }, [editServerId, servers]);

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
      !draft.oauthClientRefId &&
      draft.oauthClientId.trim() &&
      !draft.oauthAuthorizationServer.trim()
    ) {
      setDraft((current) => ({ ...current, advancedOpen: true }));
      setError(errorDetails(t`Add the OAuth client's authorization server.`));
      return;
    }
    const personal = !draft.organization && !editing?.organization;
    if (personal && !mcpSavedOAuthClientValid(draft)) {
      setDraft((current) => ({ ...current, advancedOpen: true }));
      setError(errorDetails(t`Add a name for this OAuth client.`));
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
        await refresh();
        resetForm();
        return;
      }
      const created = draft.organization
        ? await rpc.mcp.servers.createForOrganization(config)
        : draft.access.allBots
          ? await rpc.mcp.servers.create(config)
          : await rpc.mcp.servers.createForBots({ config, botIds: draft.access.botIds });
      await refresh();
      resetForm();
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

  /** Saves the client typed into the draft for other servers, returning its ID. */
  async function saveOAuthClient() {
    const savedClient = await rpc.mcp.oauthClients.create({
      name: draft.oauthClientName.trim(),
      clientId: draft.oauthClientId.trim(),
      ...(draft.oauthClientSecret ? { clientSecret: draft.oauthClientSecret } : {}),
      ...(draft.oauthScope.trim() ? { scope: draft.oauthScope.trim() } : {}),
      ...(draft.oauthParams.trim() ? { authorizationParams: draft.oauthParams.trim() } : {}),
      ...(draft.transport === "stdio" && draft.oauthAuthorizationServer.trim()
        ? { authorizationServer: draft.oauthAuthorizationServer.trim() }
        : {}),
    });
    // A retry after a refused save reuses this client instead of saving another.
    setDraft((current) => ({
      ...current,
      oauthClientRefId: savedClient.id,
      saveOAuthClient: false,
      oauthClientName: "",
    }));
    return savedClient.id;
  }

  function startAddingAccount(server: McpServer) {
    resetForm();
    clearError();
    setAccountOf(server);
  }

  async function saveAccount(server: McpServer) {
    clearError();
    const creatingSavedClient = Boolean(
      !draft.oauthClientRefId && draft.saveOAuthClient && draft.oauthClientId.trim(),
    );
    if (creatingSavedClient && !draft.oauthClientName.trim()) {
      setError(errorDetails(t`Add a name for this OAuth client.`));
      return;
    }
    setSaving(true);
    let createdClientRefId: string | undefined;
    try {
      if (creatingSavedClient) createdClientRefId = await saveOAuthClient();
      await rpc.mcp.servers.addAccount(mcpServerAccountInput(server.id, draft, createdClientRefId));
      await refresh();
      resetForm();
    } catch (err) {
      if (createdClientRefId) {
        // The client is saved; a retry picks it instead of saving another.
        const oauthClientRefId = createdClientRefId;
        setDraft((current) => ({ ...current, oauthClientRefId, saveOAuthClient: false }));
        void queryClient.invalidateQueries({ queryKey: oauthClientsOptions.queryKey });
      }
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

  function setServerAgents(server: McpServer, access: AgentAccess) {
    if (!assignmentsReady) return;
    clearError();
    agentsSave.run({ id: server.id, ...access });
  }

  function accessOf(server: McpServer): AgentAccess {
    return {
      allBots: server.allBots ?? false,
      botIds: bots
        .filter((bot) =>
          (botAssignments[bot.id] ?? []).some((entry) => entry.serverId === server.id),
        )
        .map((bot) => bot.id),
    };
  }

  async function deleteServer(server: McpServer) {
    setDeleting(null);
    clearError();
    try {
      await rpc.mcp.servers.remove({ id: server.id });
      // A server added again gets a fresh jar anyway; this drops the old one.
      await mcpBrowser?.clear(server.id).catch(() => undefined);
      if (editing?.id === server.id) resetForm();
      await refresh();
    } catch (err) {
      setError(errorDetails(err, t`Could not delete MCP server`));
    }
  }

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
    (!clientsOpen && serversQuery.isSuccess && servers.length === 0);
  const toolsServer =
    !formOpen && !accountOf && !clientsOpen && toolView?.open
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
  // Another account needs an address to sign in at and a client of the member's own.
  const takesAccounts = (server: McpServer) =>
    manageable(server) &&
    !server.organization &&
    !server.accountOfId &&
    server.transport !== "stdio";

  function renderServer(server: McpServer, account = false) {
    const oauth =
      (server.transport !== "stdio" || server.oauthClientId) && !needsOAuthClient(server);
    // A working server does not need signing in up front, so the action waits in its menu.
    const signInFirst =
      oauth &&
      (server.oauthStatus === "reconnect" ||
        (server.oauthStatus === "none" && server.health.status !== "ok"));
    const pending = oauthPending === server.id;
    const testing = testingIds.has(server.id);
    const working = server.health.status === "ok" && !testing;
    const canManage = manageable(server);
    const toolCount = working ? server.health.toolCount : null;
    // Listing launches the server, which only someone who manages it may do.
    const listsTools = canManage && Boolean(toolCount);
    return (
      <li
        key={server.id}
        data-testid="mcp-server"
        className={`flex items-start justify-between gap-3 py-3${account ? " ps-6" : ""}`}
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-baseline gap-2">
            <span className="truncate text-body font-medium text-foreground">{server.name}</span>
            {toolCount !== null && !listsTools ? (
              <span className="shrink-0 text-label text-muted-foreground">
                <Plural value={toolCount} one="# tool" other="# tools" />
              </span>
            ) : null}
            {server.organization ? (
              <span className="shrink-0 text-label text-muted-foreground">
                <Trans>Organization</Trans>
              </span>
            ) : null}
          </div>
          {account ? null : (
            <p className="truncate text-label text-muted-foreground">
              {server.endpoint ?? server.command ?? server.slug}
            </p>
          )}
          <McpServerHealthLine health={server.health} checking={testing} />
          {listsTools ? (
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
            {server.installId || server.organization ? null : (
              <AvailabilityControl
                kind="mcpServer"
                id={server.id}
                availability={server.availability}
                onChanged={() => serversQuery.refetch()}
              />
            )}
            {server.organization ? null : (
              <AgentAccessControl
                bots={bots}
                access={accessOf(server)}
                disabled={!assignmentsReady || agentsSave.pending}
                onChange={(access) => setServerAgents(server, access)}
              />
            )}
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
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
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
                {takesAccounts(server) ? (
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
                <DropdownMenuItem variant="destructive" onClick={() => setDeleting(server)}>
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
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent showCloseButton={false} size="md">
        <DialogHeader className="flex-row items-center justify-between gap-3 border-b border-border px-6 py-5">
          {toolsServer ? (
            <div className="flex min-w-0 items-center gap-3">
              <Button
                ref={toolViewFocus}
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t`Back`}
                onClick={() => setToolView({ serverId: toolsServer.id, open: false })}
              >
                <ArrowLeft className="rtl:rotate-180" />
              </Button>
              <div className="min-w-0">
                <DialogTitle>
                  <Trans>Tool permissions</Trans>
                </DialogTitle>
                <DialogDescription className="truncate">{toolsServer.name}</DialogDescription>
              </div>
            </div>
          ) : clientsOpen ? (
            <div className="flex min-w-0 items-center gap-3">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t`Back`}
                onClick={() => setClientsOpen(false)}
              >
                <ArrowLeft className="rtl:rotate-180" />
              </Button>
              <DialogTitle className="text-heading2 text-foreground">
                <Trans>Saved OAuth clients</Trans>
              </DialogTitle>
            </div>
          ) : (
            <DialogTitle className="text-heading2 text-foreground">
              <Trans>MCP servers</Trans>
            </DialogTitle>
          )}
          <div className="flex items-center gap-1">
            {/* Also beside the form an empty server list opens, so saved clients stay reachable. */}
            {savedClients.length > 0 &&
            !toolsServer &&
            !clientsOpen &&
            !accountOf &&
            !saving &&
            !adding &&
            editing === null ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setClientsOpen(true)}
              >
                <Trans>Saved OAuth clients</Trans>
              </Button>
            ) : null}
            {formOpen || accountOf || toolsServer || clientsOpen ? null : (
              <Button type="button" size="sm" onClick={() => setAdding(true)}>
                <Plus />
                <Trans>Add server</Trans>
              </Button>
            )}
            <DialogClose
              render={<Button variant="ghost" size="icon-sm" aria-label={t`Close MCP servers`} />}
            >
              <X />
            </DialogClose>
          </div>
        </DialogHeader>
        {shownError && !toolsServer && !clientsOpen ? (
          <div className="mx-6 mt-5 rounded-xl border border-destructive/40 bg-destructive/10 p-3">
            <ErrorNotice error={shownError} />
          </div>
        ) : null}
        <div className="rk-scroll min-h-0 overflow-y-auto px-6 py-5">
          {toolsServer ? (
            <McpServerTools key={toolsServer.id} server={toolsServer} />
          ) : accountOf ? (
            <McpServerAccountForm
              server={accountOf}
              draft={draft}
              setDraft={setDraft}
              saving={saving}
              savedClients={savedClients}
              onBack={resetForm}
              onSave={() => void saveAccount(accountOf)}
            />
          ) : clientsOpen ? (
            <McpSavedOAuthClients clients={savedClients} onChanged={refresh} />
          ) : formOpen ? (
            <McpServerForm
              draft={draft}
              setDraft={setDraft}
              editing={editing}
              canGoBack={servers.length > 0}
              saving={saving}
              stdioEnabled={stdioEnabled}
              bots={bots}
              assignmentsReady={assignmentsReady}
              organizationName={organizationName}
              savedClients={savedClients}
              oauthClientIdInput={oauthClientIdInput}
              onBack={resetForm}
              onSave={() => void saveServer()}
            />
          ) : (
            <ul className="-my-3 divide-y divide-border">
              {topLevel.flatMap((server) => [
                renderServer(server),
                ...accountsOf(server).map((account) => renderServer(account, true)),
              ])}
            </ul>
          )}
        </div>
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
            onConfirm={() => void deleteServer(deleting)}
            confirmLabel={<Trans>Delete</Trans>}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function McpServerTools({ server }: { server: McpServer }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const read = queries.mcp.servers.tools.queryOptions({ input: { id: server.id } });
  const tools = useQuery({
    ...read,
    queryKey: [...read.queryKey, server.revision],
    staleTime: 0,
    // A failure is the server's own, and asking again would launch it a second time.
    retry: false,
  });
  if (tools.isError)
    return <Notice tone="error">{errorText(tools.error, t`Could not load permissions`)}</Notice>;
  if (!tools.data)
    return <Spinner aria-label={t`Loading tool permissions…`} className="text-muted-foreground" />;
  if (!tools.data.length)
    return (
      <Empty>
        <EmptyDescription>
          <Trans>No configurable tools.</Trans>
        </EmptyDescription>
      </Empty>
    );
  return <ToolPermissions tools={tools.data} slug={server.slug} compact />;
}
