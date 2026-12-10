import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type {
  CapabilityInstall,
  ConnectionCatalogItem,
  IntegrationCatalogResult,
  IntegrationCatalogSurface,
  McpSourcePreset,
} from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED, mcpServerConnection } from "@rakazo/contracts";
import type { connectedAppMarks } from "@rakazo/core";
import {
  addedMcpEndpoints,
  CONNECTION_CATALOG_PAGE_SIZE,
  catalogItemKey,
  connectionSharingOrganization,
  customMcpServerInput,
  installedPluginParts,
  installedPluginSelection,
  managedAppFor,
  organizationOfSpace,
  presetsOutsideCatalog,
} from "@rakazo/core";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Spinner,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, LayoutTemplate, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { IntegrationSetup } from "../../components/integrations/IntegrationSetup";
import type {
  ManagedAppLink,
  PluginSelection,
} from "../../components/integrations/plugin-marketplace";
import { PluginDetail, pluginSelection } from "../../components/integrations/plugin-marketplace";
import { reachesOtherSpaces, useOwnSpaces } from "../../components/integrations/space-availability";
import { connectMcpOauth } from "../../lib/integrations/mcp-connect";
import { useSpaceQueries } from "../../lib/query/query";
import { rpc } from "../../lib/query/rpc";
import { useBoundSpaceId } from "../../lib/query/space-rpc";
import { errorCode, errorText } from "../../lib/query/user-error";
import { useOrganizations } from "../../lib/spaces/organizations";
import { AddMenu } from "./add-menu";
import { ConnectorDetail } from "./connector-detail";
import { DomainSearch, useDomainSearch } from "./domain-search";
import { GithubImport } from "./github-import";
import { ManageView } from "./manage-view";
import { connectedGroupApps, McpServerGroups } from "./mcp-server-groups";
import type { TileContext } from "./parts";
import { ViewTitle } from "./parts";
import { PluginBrowse } from "./plugin-browse";
import type { SourceKind } from "./source-form";
import { SourceFormView, useSourceForm } from "./source-form";
import { PLUGIN_PAGE_SIZE, useCatalogBrowse } from "./use-catalog-browse";
import { usePluginConnections } from "./use-plugin-connections";

type OverlayView = "browse" | "manage" | "github" | "source" | "browseMcp" | "domain";

const CHIP_COUNT = 6;

export function PluginsOverlay({
  onConnectedAppsChange,
  onClose,
  onOpenMcp,
  onOpenTemplates,
  onOpenMessaging,
  activeBotId,
}: {
  onConnectedAppsChange?: (apps: ReturnType<typeof connectedAppMarks>) => void;
  onClose: () => void;
  onOpenMcp?: () => void;
  onOpenTemplates?: () => void;
  onOpenMessaging?: () => void;
  activeBotId?: string;
}) {
  const { t } = useLingui();
  const [confirmingSource, setConfirmingSource] = useState<string | null>(null);
  const boundSpaceId = useBoundSpaceId();
  const { organizations, activeOrganizationId } = useOrganizations();
  const organizationName = connectionSharingOrganization(
    boundSpaceId
      ? organizationOfSpace(organizations, boundSpaceId)
      : organizations.find(({ id }) => id === activeOrganizationId),
  );
  const spaceCount = useOwnSpaces().length;
  const [sourceError, setSourceError] = useState<string | null>(null);
  const sourceAction = useRef(0);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [view, setView] = useState<OverlayView>("browse");
  const [publicTerm, setPublicTerm] = useState("");
  // Where a source form returns: the domain search that prefilled it, or browse.
  const [sourceBack, setSourceBack] = useState<OverlayView>("browse");
  const [plugin, setPlugin] = useState<PluginSelection | null>(null);
  const [gitSource, setGitSource] = useState("");
  const [detailKey, setDetailKey] = useState<{
    connectorId: string;
    slug: string;
  } | null>(null);
  const state = usePluginConnections({
    activeBotId,
    detailKey,
    closeDetail,
    onConnectedAppsChange,
  });
  const {
    mcpServers,
    sourcePresets,
    integrations,
    catalogLoaded,
    loading,
    catalog,
    sources,
    pluginInstalls,
    assigned,
    catalogFeedEnabled,
    loadError,
    updateIntegrations,
    refresh,
    pending,
    setPending,
    catalogError,
    setCatalogError,
    itemConnected,
    connect,
  } = state;
  const browse = useCatalogBrowse({
    catalog,
    catalogLoaded,
    loadError,
    pluginCatalog: state.pluginCatalog,
  });
  const {
    query,
    setQuery,
    setVisibleCount,
    category,
    setCategory,
    setPluginCount,
    catalogEntries,
    pluginForApp,
    categoryLabel,
    categories,
  } = browse;
  const sourceForm = useSourceForm();
  const domainSearch = useDomainSearch();

  const detailItem = useMemo(() => {
    if (!detailKey) return null;
    return (
      catalog.find(
        (entry) => entry.connectorId === detailKey.connectorId && entry.slug === detailKey.slug,
      ) ?? null
    );
  }, [catalog, detailKey]);

  const pluginServers = (install: CapabilityInstall | undefined) =>
    install ? mcpServers.filter((server) => server.installId === install.id) : [];
  const groupList = useQuery(useSpaceQueries().mcp.groups.list.queryOptions()).data ?? [];
  const groupIds = new Set(groupList.map((group) => group.id));
  // A group's apps are counted from the group's own sign-in, not each server's last health check.
  const groupApps = connectedGroupApps(groupList);
  const standaloneServers = mcpServers.filter((server) => !server.installId);
  const ownServers = standaloneServers.filter(
    (server) => !(server.groupId && groupIds.has(server.groupId)),
  );
  const connectedItems = catalog.filter((item) => itemConnected(item));
  // Skills live in their own dialog, so only installs with a connector count as apps here.
  const connectorInstalls = pluginInstalls.filter((install) =>
    installedPluginParts(install.config).includes("connector"),
  );
  const appCount =
    connectedItems.length +
    ownServers.length +
    groupApps.length +
    sources.length +
    connectorInstalls.length;
  const readyInstalls = connectorInstalls.filter((install) => {
    const servers = pluginServers(install);
    return (
      servers.length > 0 && servers.every((server) => mcpServerConnection(server) === "connected")
    );
  });
  const connectedCount =
    connectedItems.length +
    ownServers.filter((server) => mcpServerConnection(server) === "connected").length +
    groupApps.length +
    sources.length +
    readyInstalls.length;
  const connectedMarks = [
    ...connectedItems.map((item) => ({
      key: catalogItemKey(item),
      name: item.name,
      logo: item.logo,
    })),
    ...readyInstalls.map((install) => {
      const entry = catalogEntries.find((row) => row.installedSource === install.source);
      return { key: install.id, name: entry?.displayName ?? install.name, logo: entry?.logo };
    }),
  ].slice(0, 4);

  const browsing = !plugin && !detailItem && view === "browse";

  function openPlugin(selection: PluginSelection) {
    setCatalogError(null);
    setPlugin(selection);
  }

  /** A managed app whose brand also has a plugin opens one page with its skills. */
  function openApp(item: ConnectionCatalogItem) {
    const entry = pluginForApp.get(catalogItemKey(item));
    if (entry) openPlugin(pluginSelection(entry));
    else openDetail(item);
  }

  const appForPlugin = (selection: PluginSelection) => {
    const entry = catalogEntries.find((row) => row.installedSource === selection.installedSource);
    return entry ? managedAppFor(entry, catalog) : undefined;
  };

  function installedSelection(install: CapabilityInstall): PluginSelection {
    return installedPluginSelection(install, catalogEntries);
  }

  function managedLink(selection: PluginSelection): ManagedAppLink | undefined {
    const item = appForPlugin(selection);
    if (!item) return undefined;
    return {
      name: item.name,
      logo: item.logo,
      connected: itemConnected(item),
      connecting: pending === catalogItemKey(item),
      onConnect: () => {
        if (organizationName) {
          setPlugin(null);
          openDetail(item);
        } else connect(item);
      },
      onManage: () => {
        setPlugin(null);
        openDetail(item);
      },
    };
  }

  function openDetail(item: ConnectionCatalogItem) {
    setCatalogError(null);
    setDetailKey({ connectorId: item.connectorId, slug: item.slug });
  }

  function closeDetail() {
    setDetailKey(null);
  }

  const tileContext: TileContext = {
    connections: state,
    pluginForApp,
    onOpenApp: openApp,
    onOpenDetail: openDetail,
    organizationName,
    onOpenChatApp: onOpenMessaging,
  };

  function beginSource(kind: SourceKind, preset: McpSourcePreset | null = null) {
    if (preset?.url && addedMcpEndpoints(sources, mcpServers).has(preset.url)) {
      openAddView("manage");
      return;
    }
    setPlugin(null);
    setDetailKey(null);
    setSourceBack("browse");
    setView("source");
    sourceForm.start(kind, preset);
    setSourceError(null);
    setOauthError(null);
    sourceAction.current += 1;
    if (pending === "install-source") setPending(null);
  }

  function beginCatalogSurface(
    result: IntegrationCatalogResult,
    surface: IntegrationCatalogSurface,
  ) {
    if (!surface.source || (surface.kind !== "mcp" && surface.kind !== "openapi")) return;
    setSourceBack("domain");
    setView("source");
    sourceForm.startFromCatalog(surface.kind, result.name, surface.source, surface.auth);
    setSourceError(null);
    setOauthError(null);
    sourceAction.current += 1;
    if (pending === "install-source") setPending(null);
  }

  async function installSource() {
    const {
      sourceKind,
      sourcePreset,
      sourceName,
      sourceUrl,
      credential,
      authType,
      authName,
      oauthClientId,
      oauthClientSecret,
    } = sourceForm;
    if (!sourceKind) return;
    const name =
      sourceName.trim() ||
      (sourcePreset?.name ?? (sourceKind === "graphql" ? "GraphQL" : "Custom connector"));
    setSourceError(null);
    setOauthError(null);
    sourceAction.current += 1;
    setPending("install-source");
    const action = sourceAction.current;
    let savedForOauth = false;
    try {
      // OAuth is the MCP server itself signing in, so it is saved first and then authorized.
      if (sourceKind === "mcp" && authType === "oauth") {
        const trimmedClientId = oauthClientId.trim();
        const oauthClient = trimmedClientId
          ? {
              clientId: trimmedClientId,
              ...(oauthClientSecret ? { clientSecret: oauthClientSecret } : {}),
            }
          : undefined;
        const server = await rpc.mcp.servers.create({
          ...customMcpServerInput(name, sourceUrl),
          ...(oauthClient ? { oauthClient } : {}),
        });
        savedForOauth = true;
        if (action !== sourceAction.current) {
          await refresh().catch(() => undefined);
          return;
        }
        setPending(null);
        sourceForm.setCredential("");
        sourceForm.setOauthClientId("");
        sourceForm.setOauthClientSecret("");
        sourceForm.setOauthClientOpen(false);
        sourceForm.setSourceKind(null);
        setView("manage");
        await refresh().catch(() => undefined);
        if (action !== sourceAction.current) return;
        const result = await connectMcpOauth(server.id);
        await refresh().catch(() => undefined);
        if (action !== sourceAction.current) return;
        if (result === "cancelled") {
          setOauthError(t`Sign-in cancelled. Retry in Manage MCP servers.`);
          return;
        }
        if (result === "authorization_not_requested")
          setOauthError(t`This server did not request browser authorization.`);
        return;
      }
      const auth =
        authType === "header"
          ? { type: "header" as const, name: authName.trim() }
          : { type: authType === "bearer" ? ("bearer" as const) : ("none" as const) };
      await rpc.capabilities.install({
        kind: sourceKind,
        name,
        source: sourceUrl.trim(),
        credential: credential.trim() || undefined,
        config: sourcePreset
          ? { preset: sourcePreset.id }
          : sourceKind === "api"
            ? { openApi: true, auth }
            : sourceKind === "graphql"
              ? { auth }
              : { preset: "custom", auth },
      });
      sourceForm.setCredential("");
      sourceForm.setSourceKind(null);
      setView("manage");
      await refresh();
    } catch (err) {
      if (savedForOauth) {
        await refresh().catch(() => undefined);
        if (action !== sourceAction.current) return;
        setOauthError(
          errorCode(err) === MCP_OAUTH_CLIENT_REQUIRED
            ? t`This server needs an OAuth client ID. Add one in Manage MCP servers.`
            : errorText(err, t`Could not complete OAuth`),
        );
        return;
      }
      if (action === sourceAction.current)
        setSourceError(errorText(err, t`Could not install connector`));
    } finally {
      if (!savedForOauth && action === sourceAction.current) setPending(null);
    }
  }

  async function removeSource(install: CapabilityInstall) {
    if (reachesOtherSpaces(install.availability, spaceCount) && confirmingSource !== install.id) {
      setConfirmingSource(install.id);
      return;
    }
    setConfirmingSource(null);
    setPending(install.id);
    setSourceError(null);
    setOauthError(null);
    sourceAction.current += 1;
    try {
      await rpc.capabilities.remove({ id: install.id });
      await updateIntegrations((current) => ({
        ...current,
        sources: current.sources.filter((source) => source.id !== install.id),
      }));
    } catch (err) {
      setSourceError(errorText(err, t`Could not remove connector`));
    } finally {
      setPending(null);
    }
  }

  function openAddView(next: OverlayView) {
    setPlugin(null);
    setDetailKey(null);
    setSourceError(null);
    setOauthError(null);
    sourceAction.current += 1;
    if (pending === "install-source") setPending(null);
    setView(next);
  }

  function leaveSource() {
    sourceForm.close();
    setSourceError(null);
    setOauthError(null);
    sourceAction.current += 1;
    if (pending === "install-source") setPending(null);
    setView(sourceBack);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent showCloseButton={false} size="2xl" className="bg-card">
        <DialogHeader className="flex-row flex-wrap items-start gap-2 px-8 pt-7">
          <DialogTitle className="mr-auto text-heading2 text-foreground">
            <Trans>Integrations</Trans>
          </DialogTitle>
          <DialogClose
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                className="sm:hidden"
                aria-label={t`Close integrations`}
              />
            }
          >
            <X />
          </DialogClose>
          {browsing || view === "manage" ? (
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              {browsing && appCount > 0 ? (
                <Button
                  variant="ghost"
                  size="lg"
                  className="-my-1 gap-2.5 px-2.5 text-body text-muted-foreground"
                  onClick={() => setView("manage")}
                >
                  <span aria-hidden className="flex -space-x-1.5">
                    {connectedMarks.map((mark) => (
                      <span key={mark.key} className="rounded-[9px] ring-2 ring-card">
                        {mark.logo ? (
                          <img
                            src={mark.logo}
                            alt=""
                            className="h-6 w-6 rounded-lg bg-favicon-plate object-contain p-0.5"
                          />
                        ) : (
                          <span className="grid h-6 w-6 place-items-center rounded-lg border border-border/60 bg-favicon-plate text-caption font-semibold text-foreground">
                            {Array.from(mark.name)[0]?.toUpperCase()}
                          </span>
                        )}
                      </span>
                    ))}
                  </span>
                  <Plural value={connectedCount} one="# connected" other="# connected" />
                  <ChevronRight />
                </Button>
              ) : null}
              {browsing && onOpenTemplates ? (
                <Button
                  variant="ghost"
                  size="lg"
                  className="-my-1 gap-2 px-2.5 text-body text-muted-foreground"
                  data-testid="open-bot-templates"
                  onClick={onOpenTemplates}
                >
                  <LayoutTemplate />
                  <Trans>Templates</Trans>
                </Button>
              ) : null}
              <AddMenu
                presets={presetsOutsideCatalog(sourcePresets, catalog)}
                onGithub={() => openAddView("github")}
                onSource={beginSource}
                onBrowseMcp={() => openAddView("browseMcp")}
                onDomainSearch={catalogFeedEnabled ? () => openAddView("domain") : undefined}
                onOpenMcp={onOpenMcp}
              />
            </div>
          ) : null}
          <DialogClose
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                className="hidden sm:inline-flex"
                aria-label={t`Close integrations`}
              />
            }
          >
            <X />
          </DialogClose>
        </DialogHeader>

        {browsing ? (
          <div className="space-y-4 px-8 pt-4">
            <Input
              disabled={loading}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setVisibleCount(CONNECTION_CATALOG_PAGE_SIZE);
              }}
              aria-label={t`Search apps`}
              placeholder={t`Search apps`}
              size="xl"
            />
            {categories.length >= 2 || category ? (
              <div className="flex flex-wrap gap-2" data-testid="integration-categories">
                {[null, ...categories.slice(0, CHIP_COUNT)].map((name) => (
                  <Button
                    key={name ?? "all"}
                    type="button"
                    variant={category === name ? "default" : "secondary"}
                    aria-pressed={category === name}
                    className="rounded-full px-3.5 text-body-sm"
                    onClick={() => {
                      setCategory(name);
                      setPluginCount(PLUGIN_PAGE_SIZE);
                    }}
                  >
                    {name ? categoryLabel(name) : <Trans>All</Trans>}
                  </Button>
                ))}
                {categories.length > CHIP_COUNT ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          type="button"
                          variant={
                            category && !categories.slice(0, CHIP_COUNT).includes(category)
                              ? "default"
                              : "secondary"
                          }
                          className="rounded-full px-3.5 text-body-sm"
                        />
                      }
                    >
                      {category && !categories.slice(0, CHIP_COUNT).includes(category) ? (
                        categoryLabel(category)
                      ) : (
                        <Trans>More</Trans>
                      )}
                      <ChevronDown />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-auto">
                      {categories.slice(CHIP_COUNT).map((name) => (
                        <DropdownMenuItem
                          key={name}
                          onClick={() => {
                            setCategory(name);
                            setPluginCount(PLUGIN_PAGE_SIZE);
                          }}
                        >
                          {categoryLabel(name)}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {loading ? (
          <div className="grid flex-1 place-items-center" aria-busy="true">
            <Spinner
              className="size-5 text-muted-foreground"
              aria-label={t`Loading integrations…`}
            />
          </div>
        ) : null}

        <div
          id="integration-list"
          hidden={loading}
          className="rk-scroll flex-1 overflow-y-auto px-8 py-6"
        >
          {catalogError || loadError ? (
            <div className="mb-4 flex items-center gap-3">
              <p className="text-body text-destructive">{catalogError ?? loadError}</p>
              {!catalogLoaded || (loadError && !catalogError) ? (
                <Button variant="outline" size="sm" onClick={() => void integrations.refetch()}>
                  <Trans>Retry</Trans>
                </Button>
              ) : null}
            </div>
          ) : null}

          {plugin ? (
            <PluginDetail
              key={plugin.installId ?? plugin.installedSource}
              selection={plugin}
              installs={pluginInstalls}
              servers={mcpServers}
              assigned={assigned}
              activeBotId={activeBotId}
              managed={managedLink(plugin)}
              onBack={() => setPlugin(null)}
              onChanged={refresh}
            />
          ) : detailItem ? (
            <ConnectorDetail
              key={catalogItemKey(detailItem)}
              item={detailItem}
              organizationName={organizationName}
              state={state}
              onBack={closeDetail}
              onOpenChatApp={onOpenMessaging}
            />
          ) : view === "manage" ? (
            <ManageView
              state={state}
              tileContext={tileContext}
              connectedItems={connectedItems}
              connectorInstalls={connectorInstalls}
              standaloneServers={standaloneServers}
              appCount={appCount}
              sourceError={sourceError ?? oauthError}
              confirmingSource={confirmingSource}
              onRemoveSource={(install) => void removeSource(install)}
              onOpenMcp={onOpenMcp}
              installedSelection={installedSelection}
              pluginServers={pluginServers}
              onOpenPlugin={openPlugin}
              onBack={() => setView("browse")}
            />
          ) : view === "github" ? (
            <GithubImport
              value={gitSource}
              onChange={setGitSource}
              onBack={() => setView("browse")}
              onPreview={openPlugin}
            />
          ) : view === "source" ? (
            <SourceFormView
              form={sourceForm}
              installing={pending === "install-source"}
              sourceError={sourceError}
              onBack={leaveSource}
              onSubmit={() => void installSource()}
            />
          ) : view === "domain" ? (
            <DomainSearch
              state={domainSearch}
              onBack={() => setView("browse")}
              onPick={beginCatalogSurface}
            />
          ) : view === "browseMcp" ? (
            <div className="space-y-6">
              <ViewTitle
                title={<Trans>Browse MCP servers</Trans>}
                onBack={() => setView("browse")}
              />
              <IntegrationSetup
                botId={activeBotId}
                onDone={() => {
                  setView("manage");
                  void refresh().catch((err: unknown) =>
                    setCatalogError(errorText(err, t`Could not load integrations`)),
                  );
                }}
              />
            </div>
          ) : (
            <>
              {!query && !category ? <McpServerGroups /> : null}
              <PluginBrowse
                browse={browse}
                state={state}
                tileContext={tileContext}
                onOpenPlugin={openPlugin}
                publicTerm={publicTerm}
                onSearchPublic={setPublicTerm}
                onOpenPreset={(preset) => beginSource("mcp", preset)}
                onOpenMcp={(server) => {
                  if (addedMcpEndpoints(sources, mcpServers).has(server.source)) {
                    openAddView("manage");
                    return;
                  }
                  beginSource("mcp");
                  sourceForm.startFromCatalog("mcp", server.name, server.source, server.auth);
                }}
              />
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
