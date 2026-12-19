import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { CapabilityInstall, ConnectionCatalogItem, McpServer } from "@rakazo/contracts";
import { mcpServerNeedsSignIn } from "@rakazo/contracts";
import { catalogItemAccounts, catalogItemKey, mcpPresetSite } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { ChevronRight, Trash2 } from "lucide-react";
import { useId } from "react";
import { ErrorNotice } from "../../components/ErrorNotice";
import { AgentAccessControl } from "../../components/integrations/agent-access";
import type { PluginSelection } from "../../components/integrations/plugin-marketplace";
import {
  PluginLogo,
  ROW_BUTTON,
  ROW_HOVER,
  ROW_SHELL,
} from "../../components/integrations/plugin-marketplace";
import {
  AvailabilityControl,
  AvailabilityLabel,
} from "../../components/integrations/space-availability";
import { useMcpAccess } from "../integrations/use-mcp-access";
import type { TileContext } from "./parts";
import { ConnectionStatus, ConnectorIcon, ViewTitle } from "./parts";
import type { PluginConnections } from "./use-plugin-connections";

/** "Your apps": connected apps, installed plugins, MCP servers, and custom tool sources. */
export function ManageView({
  state,
  tileContext,
  connectedItems,
  connectorInstalls,
  standaloneServers,
  appCount,
  sourceError,
  confirmingSource,
  onRemoveSource,
  onOpenMcp,
  installedSelection,
  pluginServers,
  onOpenPlugin,
  onBack,
}: {
  state: PluginConnections;
  tileContext: TileContext;
  connectedItems: ConnectionCatalogItem[];
  connectorInstalls: CapabilityInstall[];
  standaloneServers: McpServer[];
  appCount: number;
  sourceError: string | null;
  /** The source whose removal asks again because it reaches other spaces. */
  confirmingSource: string | null;
  onRemoveSource: (install: CapabilityInstall) => void;
  onOpenMcp?: () => void;
  installedSelection: (install: CapabilityInstall) => PluginSelection;
  pluginServers: (install: CapabilityInstall | undefined) => McpServer[];
  onOpenPlugin: (selection: PluginSelection) => void;
  onBack: () => void;
}) {
  const { mcpError, mcpQuery, sources, pending, refresh } = state;
  const appPlugins = connectorInstalls;
  const hasApps = appCount > 0 || Boolean(mcpError);
  return (
    <div data-testid="integrations-manage" className="space-y-8">
      <ViewTitle title={<Trans>Your apps</Trans>} onBack={onBack} />

      {hasApps ? (
        <section data-testid="connected-apps">
          {onOpenMcp && state.mcpServers.length > 0 ? (
            <div className="mb-2 flex justify-end">
              <Button variant="link" size="xs" onClick={onOpenMcp}>
                <Trans>Manage MCP servers</Trans>
              </Button>
            </div>
          ) : null}
          {mcpError ? (
            <div
              role="alert"
              className="mb-2 flex items-center gap-2 px-2.5 text-body text-destructive"
            >
              {mcpError}
              <Button variant="link" size="xs" onClick={() => void mcpQuery.refetch()}>
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : null}
          {sourceError ? (
            <p role="alert" className="mb-2 px-2.5 text-body text-destructive">
              {sourceError}
            </p>
          ) : null}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {connectedItems.map((item) => (
              <ConnectedAppRow key={catalogItemKey(item)} item={item} context={tileContext} />
            ))}
            {appPlugins.map((install) => (
              <InstalledPluginRow
                key={`${install.id}:connector`}
                install={install}
                selection={installedSelection(install)}
                servers={pluginServers(install)}
                onOpen={onOpenPlugin}
              />
            ))}
            <div data-testid="registered-mcp-servers" className="contents">
              {standaloneServers.map((server) => (
                <div
                  key={server.id}
                  data-testid="registered-mcp-server"
                  className="flex min-w-0 items-center gap-3 rounded-xl px-2.5 py-2"
                >
                  <PluginLogo
                    name={server.name}
                    logo={server.logo}
                    site={mcpPresetSite(server.endpoint) ?? server.endpoint}
                  />
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-body-lg font-medium">{server.name}</span>
                    <ConnectionStatus server={server} />
                    {!server.organization && server.manageable !== false ? (
                      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
                        {!server.accountOfId ? (
                          <AvailabilityControl
                            kind="mcpServer"
                            id={server.id}
                            availability={server.availability}
                            onChanged={refresh}
                          />
                        ) : null}
                        <ServerAgents server={server} />
                      </div>
                    ) : null}
                  </div>
                  {server.organization ? (
                    <span className="shrink-0 text-body-sm text-muted-foreground">
                      <Trans>Organization</Trans>
                    </span>
                  ) : server.manageable === false ? (
                    <AvailabilityLabel availability={server.availability} />
                  ) : null}
                </div>
              ))}
            </div>
            <div data-testid="tool-sources" className="contents">
              {sources.map((source) => (
                <ToolSourceRow
                  key={source.id}
                  source={source}
                  servers={
                    state.mcpServers?.filter(
                      (server) =>
                        server.installId === source.id &&
                        !server.organization &&
                        server.manageable !== false,
                    ) ?? []
                  }
                  confirming={confirmingSource === source.id}
                  removing={pending === source.id}
                  onRemove={onRemoveSource}
                  refresh={refresh}
                />
              ))}
            </div>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function ServerAgents({ server }: { server: McpServer }) {
  const { bots, accessOf, assignmentsReady, agentsSave, setServerAgents, accessError, loadFailed } =
    useMcpAccess();
  if (loadFailed)
    return (
      <span role="alert">
        <Trans>Could not load bot access</Trans>
      </span>
    );
  return (
    <>
      <AgentAccessControl
        withOneBot
        bots={bots}
        access={accessOf(server)}
        disabled={!assignmentsReady || agentsSave.pending}
        onChange={(next) => setServerAgents(server, next)}
      />
      {accessError ? <ErrorNotice error={accessError} /> : null}
    </>
  );
}

function ToolSourceRow({
  servers,
  source,
  confirming,
  removing,
  onRemove,
  refresh,
}: {
  servers: McpServer[];
  source: CapabilityInstall;
  confirming: boolean;
  removing: boolean;
  onRemove: (install: CapabilityInstall) => void;
  refresh: PluginConnections["refresh"];
}) {
  // Ties the Remove button to its source name, so identical buttons tell apart for screen readers.
  const nameId = useId();
  return (
    <div
      data-testid="tool-source"
      className="flex min-w-0 items-center gap-3 rounded-xl px-2.5 py-2"
    >
      <ConnectorIcon name={source.name} />
      <div className="min-w-0 flex-1">
        <span id={nameId} className="block truncate text-body-lg font-medium">
          {source.name}
        </span>
        <span className="block truncate text-body-sm text-muted-foreground">
          {source.kind === "api" ? "OpenAPI" : source.kind === "graphql" ? "GraphQL" : "MCP"}{" "}
          {source.source}
        </span>
        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
          <AvailabilityControl
            kind="install"
            id={source.id}
            availability={source.availability}
            onChanged={refresh}
          />
          {servers.map((server) => (
            <div key={server.id}>
              {servers.length > 1 ? server.name : null}
              <ServerAgents server={server} />
            </div>
          ))}
        </div>
      </div>
      <Button
        type="button"
        variant={confirming ? "destructive" : "secondary"}
        size="sm"
        aria-describedby={nameId}
        disabled={removing}
        onClick={() => onRemove(source)}
      >
        {removing ? (
          <Trans>Removing…</Trans>
        ) : confirming ? (
          <Trans>Remove from every space?</Trans>
        ) : (
          <Trans>Remove</Trans>
        )}
      </Button>
    </div>
  );
}

function InstalledPluginRow({
  install,
  selection,
  servers,
  onOpen,
}: {
  install: CapabilityInstall;
  selection: PluginSelection;
  servers: McpServer[];
  onOpen: (selection: PluginSelection) => void;
}) {
  const signInNeeded = install.manageable !== false && servers.some(mcpServerNeedsSignIn);
  return (
    <div data-testid="installed-plugin" className={`${ROW_SHELL} ${ROW_HOVER}`}>
      <button type="button" className={ROW_BUTTON} onClick={() => onOpen(selection)}>
        <PluginLogo name={selection.name} logo={selection.logo} site={selection.site} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-lg font-medium">{selection.name}</span>
          <span className="block truncate text-body-sm text-muted-foreground">
            <Plural value={servers.length} one="# connector" other="# connectors" />
          </span>
        </span>
      </button>
      {install.organization ? (
        <span className="text-body-sm text-muted-foreground">
          <Trans>Organization</Trans>
        </span>
      ) : (
        <AvailabilityLabel availability={install.availability} />
      )}
      {signInNeeded ? (
        <Button variant="secondary" size="sm" onClick={() => onOpen(selection)}>
          <Trans>Sign in</Trans>
        </Button>
      ) : null}
    </div>
  );
}

function ConnectedAppRow({ item, context }: { item: ConnectionCatalogItem; context: TileContext }) {
  const { t } = useLingui();
  const { connections, onOpenApp } = context;
  const key = catalogItemKey(item);
  const shared = catalogItemAccounts(connections.connections, item).some((row) => row.organization);
  const uninstalling = connections.pending === `uninstall:${key}`;
  return (
    <div className={`group/app ${ROW_SHELL} ${ROW_HOVER} self-start`}>
      <button type="button" className={ROW_BUTTON} onClick={() => onOpenApp(item)}>
        <ConnectorIcon name={item.name} logo={item.logo} />
        <span className="min-w-0 flex-1 text-start">
          <span className="block truncate text-body-lg font-medium text-foreground">
            {item.name}
          </span>
          {shared ? (
            <span className="block text-body-sm text-muted-foreground">
              <Trans>Organization</Trans>
            </span>
          ) : null}
        </span>
      </button>
      {uninstalling ? (
        <span className="shrink-0 text-body-sm text-muted-foreground">
          <Trans>Removing…</Trans>
        </span>
      ) : (
        <>
          {!shared ? (
            <Button
              type="button"
              variant="destructive-ghost"
              size="icon-sm"
              className="shrink-0 pointer-fine:pointer-events-none pointer-fine:opacity-0 pointer-fine:group-focus-within/app:pointer-events-auto pointer-fine:group-focus-within/app:opacity-100 pointer-fine:group-hover/app:pointer-events-auto pointer-fine:group-hover/app:opacity-100"
              aria-label={t`Remove ${item.name}`}
              disabled={Boolean(connections.pending)}
              onClick={() => void connections.uninstall(item)}
            >
              <Trash2 />
            </Button>
          ) : null}
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground/60 rtl:rotate-180"
          />
        </>
      )}
    </div>
  );
}
