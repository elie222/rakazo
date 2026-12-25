import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { CapabilityInstall, ConnectionCatalogItem } from "@rakazo/contracts";
import { SUBMIT_PLUGIN_URL } from "@rakazo/contracts";
import {
  addedMcpEndpoints,
  browsablePlugins,
  browseMcpPresets,
  buildFeaturedConnectorTiles,
  CONNECTION_CATALOG_PAGE_SIZE,
  canShareWithOrganization,
  catalogItemAccounts,
  catalogItemKey,
  catalogWithOrganizationConnections,
  connectionSharingOrganization,
  directMcpConnection,
  filterConnectionCatalogItems,
  filterPluginBrands,
  filterPlugins,
  integrationCatalogsReady,
  isCatalogItemConnected,
  matchesWordPrefixes,
  pluginBrands,
  pluginCategories,
  presetsOutsideCatalog,
} from "@rakazo/core";
import { pluginCategoryLabel } from "@rakazo/i18n/plugin-catalog";
import { useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AddCustomForm, AddCustomMenu } from "../../components/integrations/add-custom-integration";
import {
  ConnectedApps,
  ConnectionStatus,
  SavedServerRow,
} from "../../components/integrations/connected-apps";
import { ConnectorIcon } from "../../components/integrations/connector-icon";
import { IntegrationCatalogSearch } from "../../components/integrations/integration-catalog-search";
import { IntegrationDetail } from "../../components/integrations/integration-detail";
import { PLUGIN_PAGE_SIZE, PluginSection } from "../../components/integrations/integration-plugins";
import {
  createIntegrationsStyles,
  LOGO_SIZE,
} from "../../components/integrations/integrations-styles";
import { PresetRow } from "../../components/integrations/preset-row";
import { useConnectionActions } from "../../components/integrations/use-connection-actions";
import { useCustomSourceForm } from "../../components/integrations/use-custom-source-form";
import { NativeActionButton } from "../../components/native/native-action-button";
import { NativeMenuPicker } from "../../components/native/native-menu-picker";
import { SpaceAvailabilityPicker } from "../../components/settings/space-availability";
import { EmptyState } from "../../components/ui/empty-state";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { selectedSpaceId } from "../../lib/api/api";
import { useLiveStream } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { loadLastBotId } from "../../lib/inbox/last-bot";
import type { PluginParams } from "../../lib/integrations/plugin-marketplace";
import {
  gitImportParams,
  hasPluginConnector,
  installedPluginParams,
  managedPluginParams,
} from "../../lib/integrations/plugin-marketplace";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useThemedStyles } from "../../lib/native/native";
import { useHeaderSearch, useScreenHeader } from "../../lib/navigation/screen-header";
import { openExternalUrl } from "../../lib/platform/open-url";
import { queryClient, rpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { activeOrganization, useOrganizations } from "../../lib/spaces/organizations";

export default function Integrations() {
  const sideInsets = useSideInsets();
  const router = useRouter();
  // A merged brand's plugin page sends people back here to manage the app's accounts.
  const { app: appToOpen } = useLocalSearchParams<{ app?: string }>();
  const styles = useThemedStyles(createIntegrationsStyles);
  const { t } = useLingui();
  useLiveStream(useIsFocused());
  const { width } = useWindowDimensions();
  const catalogColumns = width >= 480 ? 2 : 1;
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(CONNECTION_CATALOG_PAGE_SIZE);
  const [category, setCategory] = useState("");
  const [pluginCount, setPluginCount] = useState(PLUGIN_PAGE_SIZE);
  const [oauthServerId, setOauthServerId] = useState<string | null>(null);
  const [lastBotId, setLastBotId] = useState("");
  const [labelDrafts, setLabelDrafts] = useState<Record<string, string>>({});
  const [openApp, setOpenApp] = useState<{
    connectorId: string;
    slug: string;
    spaceId: string | null;
  } | null>(null);
  const spaceId = selectedSpaceId();
  // An app opened in one Space closes on switching to another, with its unsaved label edits.
  if (openApp && openApp.spaceId !== spaceId) {
    setOpenApp(null);
    setLabelDrafts({});
  }
  const detailKey = openApp?.spaceId === spaceId ? openApp : null;

  const catalogRead = rpcQuery("connections/catalog");
  const listRead = rpcQuery("connections/list");
  const connectionsRead = {
    ...listRead,
    queryFn: async (context: Parameters<typeof listRead.queryFn>[0]) => {
      // The catalog call reconciles connection rows, so they are listed after it answers.
      await queryClient.fetchQuery({ ...catalogRead, staleTime: 0 });
      return listRead.queryFn(context);
    },
  };
  const organization = activeOrganization(useOrganizations().data);
  const organizationName = connectionSharingOrganization(organization);
  const accessRead = rpcQuery("mcp/servers/spaceAccess");
  const access = useScreenQuery(accessRead, { enabled: canShareWithOrganization(organization) });
  const serversRead = rpcQuery("mcp/servers/list");
  const installsRead = rpcQuery("capabilities/list");
  const presetsRead = rpcQuery("capabilities/sourcePresets");
  const marketplaceRead = rpcQuery("marketplace/catalog", { query: "" });
  const toolsRead = rpcQuery(
    "connections/tools",
    detailKey
      ? { connectorId: detailKey.connectorId, provider: detailKey.slug }
      : { connectorId: "", provider: "" },
  );
  const catalogQuery = useScreenQuery(catalogRead);
  const connectionsQuery = useScreenQuery(connectionsRead);
  const serversQuery = useScreenQuery(serversRead);
  const installsQuery = useScreenQuery(installsRead);
  const presetsQuery = useScreenQuery(presetsRead);
  const marketplaceQuery = useScreenQuery(marketplaceRead);
  const toolsQuery = useScreenQuery(toolsRead, { enabled: Boolean(detailKey) });
  const screenQueries = [
    catalogQuery,
    connectionsQuery,
    serversQuery,
    installsQuery,
    presetsQuery,
    marketplaceQuery,
  ];
  /** What any change on this screen makes out of date: every list on it, and an app's tools. */
  const stale = [
    ...[catalogRead, listRead, serversRead, installsRead, presetsRead, marketplaceRead].map(
      (read) => read.queryKey,
    ),
    toolsRead.queryKey.slice(0, -1),
  ];

  const connections = connectionsQuery.data ?? [];
  const catalog = useMemo(
    () => catalogWithOrganizationConnections(catalogQuery.data ?? [], connectionsQuery.data ?? []),
    [catalogQuery.data, connectionsQuery.data],
  );
  const catalogReady = catalogQuery.data !== undefined && connectionsQuery.data !== undefined;
  const mcpServers = serversQuery.data ?? [];
  const installs = installsQuery.data ?? [];
  const sources = installs.filter(
    (item) => item.kind === "mcp" || item.kind === "api" || item.kind === "graphql",
  );
  const addedEndpoints = addedMcpEndpoints(sources, mcpServers);
  const pluginInstalls = installs.filter((item) => item.kind === "plugin");
  // A server without presets (or a failed request) offers none, never another server's.
  const sourcePresets = presetsOutsideCatalog(presetsQuery.data ?? [], catalog);
  const pluginEntries = marketplaceQuery.data?.entries ?? [];
  const pluginsState =
    (!marketplaceQuery.data && !marketplaceQuery.isError) ||
    (marketplaceQuery.isError && marketplaceQuery.isFetching)
      ? "loading"
      : marketplaceQuery.isError || marketplaceQuery.data?.unavailableRegistries.length
        ? "partial"
        : "ready";
  const tools = toolsQuery.data ?? [];
  const toolsFailed = Boolean(detailKey) && toolsQuery.isError;

  function refresh() {
    for (const screenQuery of screenQueries) void screenQuery.refetch({ cancelRefetch: false });
  }

  const {
    connect,
    revokeAccount,
    renameAccount,
    uninstall,
    authorizeMcp,
    stopConnecting,
    resetFailures,
    pending: accountPending,
    failure,
    mcpFailure,
    resetMcpFailure,
    signInToPreset,
    pendingPresetId,
    presetFailure,
    resetPresetFailure,
  } = useConnectionActions({
    catalogRead,
    connectionsRead,
    stale,
    connections,
    labelDrafts,
    setLabelDrafts,
    lastBotId,
    setLastBotId,
    closeDetail,
    captureFocus,
  });
  const {
    addOptions,
    adding,
    startAdding,
    startCatalogMcp,
    pending: sourcePending,
    formProps,
  } = useCustomSourceForm({
    sourcePresets,
    stale,
    authorizeMcp,
    setOauthServerId,
    captureFocus,
    onStart: () => closeDetail(),
    organizationName,
  });
  const pending = accountPending ?? sourcePending;
  const loadFailure = catalogQuery.error ?? connectionsQuery.error;
  const catalogError =
    failure ?? (loadFailure ? errorText(loadFailure, t`Could not load integrations`) : null);
  const presetsError =
    presetsQuery.error && !presetsQuery.data
      ? errorText(presetsQuery.error, t`Could not load integrations`)
      : null;
  const mcpError =
    mcpFailure ??
    (serversQuery.error ? errorText(serversQuery.error, t`Could not load MCP servers`) : null);

  function retry() {
    resetFailures();
    resetMcpFailure();
    resetPresetFailure();
    refresh();
  }

  // Counted per focus, so work started before the screen was left never acts on a later visit.
  const focus = useRef({ shown: false, visit: 0 });
  function captureFocus() {
    const visit = focus.current.visit;
    return () => focus.current.shown && focus.current.visit === visit;
  }
  useFocusEffect(
    useCallback(() => {
      focus.current = { shown: true, visit: focus.current.visit + 1 };
      let cancelled = false;
      void loadLastBotId().then((id) => {
        if (!cancelled) setLastBotId(id);
      });
      return () => {
        cancelled = true;
        focus.current = { ...focus.current, shown: false };
        stopConnecting();
      };
    }, [stopConnecting]),
  );

  const catalogsReady = integrationCatalogsReady({
    catalogLoaded: catalogReady,
    catalogFailed: !!catalogError,
    pluginsLoaded: pluginsState !== "loading",
    pluginsUnavailable: pluginsState === "partial",
  });
  const featuredTiles = useMemo(() => buildFeaturedConnectorTiles(catalog), [catalog]);
  const directReady =
    !catalogQuery.isPending &&
    !installsQuery.isPending &&
    !serversQuery.isPending &&
    !presetsQuery.isPending;
  const directPresets = directReady
    ? browseMcpPresets(sourcePresets, query, {
        catalogEmpty: catalogReady && !catalog.length,
        category,
      })
    : [];
  const showFeatured = !query.trim();
  const catalogApps = useMemo(() => filterConnectionCatalogItems(catalog, query), [catalog, query]);
  const filtering = Boolean(query.trim() || category);
  // Outside a search, connected apps sit with the rest of what the account has.
  const browseApps = filtering
    ? catalogApps
    : catalogApps.filter((item) => !isCatalogItemConnected(connections, item));
  const renderedApps = browseApps.slice(0, visibleCount);
  const connectedCatalog = filtering
    ? []
    : catalog.filter((item) => isCatalogItemConnected(connections, item));
  const { plugins, pluginForApp } = useMemo(
    () => browsablePlugins(pluginEntries, catalog),
    [pluginEntries, catalog],
  );
  const mergedBrands = pluginBrands(catalog, pluginForApp);
  const categories = pluginCategories(
    [...plugins, ...mergedBrands.map(({ entry }) => entry)],
    sourcePresets,
  );
  const brandMatches = filterPluginBrands(
    mergedBrands,
    query,
    category || null,
    pluginCategoryLabel,
  );
  const pluginMatches = filterPlugins(plugins, query, category || null, pluginCategoryLabel);
  const installedSources = new Set(pluginInstalls.map((install) => install.source));
  const serverIds = new Set(mcpServers.map((server) => server.id));
  // A preset that signs in from its row stands for its server too, so neither is listed twice.
  const presetServerIds = new Set(
    directPresets
      .filter((preset) => preset.directSignIn)
      .map((preset) => directMcpConnection(preset, mcpServers).server?.id),
  );
  // A server's other accounts are listed on its own screen.
  const standaloneServers = mcpServers.filter(
    (server) =>
      !server.installId &&
      !(server.accountOfId && serverIds.has(server.accountOfId)) &&
      !presetServerIds.has(server.id),
  );
  const savedServerMatches =
    query.trim() && !category
      ? standaloneServers.filter((server) =>
          matchesWordPrefixes(`${server.name} ${server.description}`, query),
        )
      : [];
  const noMatch =
    catalogsReady &&
    directReady &&
    !presetsError &&
    filtering &&
    catalogApps.length +
      pluginMatches.length +
      brandMatches.length +
      savedServerMatches.length +
      directPresets.length ===
      0;
  const connectorPlugins = pluginInstalls.filter(hasPluginConnector);

  const detailItem = useMemo(() => {
    if (!detailKey) return null;
    return (
      catalog.find(
        (entry) => entry.connectorId === detailKey.connectorId && entry.slug === detailKey.slug,
      ) ?? null
    );
  }, [catalog, detailKey]);

  useEffect(() => {
    if (!appToOpen || !catalogReady) return;
    const item = catalog.find((entry) => catalogItemKey(entry) === appToOpen);
    if (item) openDetail(item);
    router.setParams({ app: undefined });
  }, [appToOpen, catalogReady, catalog]);

  function openPlugin(params: PluginParams) {
    router.push({ pathname: "/plugin", params });
  }

  function installedParams(install: CapabilityInstall): PluginParams {
    return installedPluginParams(install, pluginEntries);
  }

  function openDetail(item: ConnectionCatalogItem) {
    resetFailures();
    setOpenApp({ connectorId: item.connectorId, slug: item.slug, spaceId: selectedSpaceId() });
  }

  function closeDetail(item?: ConnectionCatalogItem) {
    setOpenApp((open) =>
      !item || (open?.connectorId === item.connectorId && open.slug === item.slug) ? null : open,
    );
  }

  function itemConnected(item: ConnectionCatalogItem) {
    return isCatalogItemConnected(connections, item);
  }

  function renderCatalogActions(item: ConnectionCatalogItem, label: string) {
    const key = catalogItemKey(item);
    const connected = itemConnected(item);
    const connecting = pending === key;
    if (connected) {
      const accounts = catalogItemAccounts(connections, item);
      if (item.connected || accounts.some((row) => row.status === "connected"))
        return <ConnectionStatus state="connected" />;
      return <ConnectionStatus state="needs_sign_in" />;
    }
    return (
      <NativeActionButton
        accessibilityLabel={t`Connect ${ph({ name: label })}`}
        disabled={connecting}
        fill={false}
        label={connecting ? t`Working…` : t`Connect`}
        onPress={() => (organizationName ? openDetail(item) : connect(item))}
        prominence="secondary"
      />
    );
  }

  /** A catalog app's row; `inGrid` sizes it as one cell of the catalog's columns. */
  function renderCatalogTile(item: ConnectionCatalogItem, label: string, inGrid = true) {
    const connected = itemConnected(item);
    const brandPlugin = pluginForApp.get(catalogItemKey(item));
    const body = (
      <>
        <ConnectorIcon logo={item.logo} name={label} size={LOGO_SIZE} />
        <View style={styles.grow}>
          <Text numberOfLines={1} style={styles.title}>
            {label}
          </Text>
          {catalogItemAccounts(connections, item).some((row) => row.organization) ? (
            <Text style={styles.secondary}>{t`Organization`}</Text>
          ) : null}
          {item.chatApp && !connected ? (
            <Text style={styles.secondary}>
              {t`Tools for your bot.`}{" "}
              <Text
                accessibilityRole="link"
                onPress={() => router.push("/messaging")}
                style={styles.inlineLink}
              >
                {t`Chat from ${ph({ name: label })}`}
              </Text>
            </Text>
          ) : null}
        </View>
        {renderCatalogActions(item, label)}
      </>
    );
    const tileStyle = [styles.row, inGrid && catalogColumns === 2 ? styles.catalogCell : null];
    if (connected || brandPlugin) {
      return (
        <Pressable
          key={catalogItemKey(item)}
          accessibilityRole="button"
          onPress={() =>
            brandPlugin ? openPlugin(managedPluginParams(brandPlugin, item)) : openDetail(item)
          }
          style={tileStyle}
        >
          {body}
        </Pressable>
      );
    }
    return (
      <View key={catalogItemKey(item)} style={tileStyle}>
        {body}
      </View>
    );
  }

  // The bar stays over an open app, keeping its search: a new search returns to the results.
  // The add form has nothing to search, so the bar leaves while it is open.
  useHeaderSearch({
    placeholder: t`Search apps`,
    shown: !adding,
    onChange: (value) => {
      setQuery(value);
      if (value === query) return;
      closeDetail();
      setVisibleCount(CONNECTION_CATALOG_PAGE_SIZE);
      setPluginCount(PLUGIN_PAGE_SIZE);
    },
  });

  useScreenHeader({
    action: {
      kind: "menu",
      label: t`Add custom`,
      symbol: "plus",
      items: addOptions.map(({ id, label }) => ({ id, label })),
      onSelect: (id) => startAdding(addOptions.find((option) => option.id === id)),
      Fallback: AddCustomMenu,
    },
  });

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        {adding ? (
          <AddCustomForm
            {...formProps}
            adding={adding}
            onPreviewGit={() => openPlugin(gitImportParams(formProps.gitUrl))}
            busy={pending === "source"}
          />
        ) : (
          <>
            {!detailItem &&
            (categories.length >= 2 ||
              category ||
              sourcePresets.some((preset) => preset.category)) ? (
              <View style={styles.categoryRow}>
                <Text style={[styles.section, styles.grow]}>{t`Category`}</Text>
                <NativeMenuPicker
                  label={t`Category`}
                  choices={[
                    { key: "", label: t`All` },
                    ...categories.map((name) => ({
                      key: name,
                      label: pluginCategoryLabel(name),
                    })),
                  ]}
                  value={category}
                  onChange={(key) => {
                    setCategory(key);
                    setPluginCount(PLUGIN_PAGE_SIZE);
                  }}
                />
              </View>
            ) : null}

            {!detailItem && !filtering ? (
              <ConnectedApps
                connectedCatalog={connectedCatalog.map((item) =>
                  renderCatalogTile(item, item.name, false),
                )}
                connectorPlugins={connectorPlugins}
                mcpServers={mcpServers}
                standaloneServers={standaloneServers}
                sources={sources}
                mcpError={mcpError}
                pending={pending}
                oauthServerId={oauthServerId}
                pluginParamsFor={installedParams}
                onOpenPlugin={openPlugin}
                onAuthorize={authorizeMcp}
                onRetry={retry}
              />
            ) : null}
            {!detailItem && !filtering && serversQuery.data
              ? access.data?.servers
                  .filter((item) => !serverIds.has(item.id))
                  .map((item) => (
                    <View key={item.id} style={styles.catalogStack}>
                      <Text style={styles.sectionTitle}>{item.name}</Text>
                      <SpaceAvailabilityPicker
                        kind="mcpServer"
                        id={item.id}
                        availability={item.availability}
                        options={access.data?.spaces}
                        stale={[serversRead.queryKey, accessRead.queryKey]}
                      />
                    </View>
                  ))
              : null}
            {!detailItem && savedServerMatches.length ? (
              <View testID="connected-apps" style={styles.catalogStack}>
                {savedServerMatches.map((server) => (
                  <SavedServerRow
                    key={server.id}
                    server={server}
                    pending={pending}
                    oauthServerId={oauthServerId}
                    onAuthorize={authorizeMcp}
                  />
                ))}
              </View>
            ) : null}

            {(catalogError ?? presetsError) ? (
              <LoadFailure message={catalogError ?? presetsError ?? ""} onRetry={retry} />
            ) : null}
            {/* The Apps list, which shows this failure, is hidden while filtering. */}
            {!detailItem && filtering && mcpError ? (
              <LoadFailure message={mcpError} onRetry={retry} />
            ) : null}

            {detailItem ? (
              <IntegrationDetail
                key={catalogItemKey(detailItem)}
                item={detailItem}
                organizationName={organizationName}
                accounts={catalogItemAccounts(connections, detailItem)}
                pending={pending}
                labelDrafts={labelDrafts}
                setLabelDrafts={setLabelDrafts}
                tools={tools}
                toolsLoading={toolsQuery.isLoading}
                toolsFailed={toolsFailed}
                onBack={() => closeDetail()}
                onUninstall={() => uninstall(detailItem)}
                onRename={renameAccount}
                onRevoke={revokeAccount}
                onConnect={(target) => connect(detailItem, target)}
                onOpenChatApp={() => router.push("/messaging")}
              />
            ) : (
              <>
                {!catalogReady && !catalogError ? (
                  <View
                    testID="integrations-loading"
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    style={catalogColumns === 2 ? styles.catalogGrid : styles.catalogStack}
                  >
                    {Array.from({ length: 8 }, (_, index) => (
                      <View
                        key={index}
                        style={[styles.row, catalogColumns === 2 ? styles.catalogCell : null]}
                      >
                        <View style={styles.logoPlaceholder} />
                        <View style={styles.grow}>
                          <View style={styles.titlePlaceholder} />
                        </View>
                        <View style={styles.pillPlaceholder} />
                      </View>
                    ))}
                  </View>
                ) : null}

                {filtering && !directReady && catalogReady && pluginsState !== "loading" ? (
                  <LoadingIndicator accessibilityLabel={t`Loading…`} />
                ) : null}
                {directPresets
                  .filter(
                    ({ url, directSignIn }) =>
                      directSignIn ||
                      !url ||
                      !(filtering
                        ? savedServerMatches.some(({ endpoint }) => endpoint === url)
                        : addedEndpoints.has(url)),
                  )
                  .map((preset) => (
                    <PresetRow
                      key={preset.id}
                      preset={preset}
                      added={Boolean(preset.url && addedEndpoints.has(preset.url))}
                      servers={serversQuery.data}
                      signingIn={pendingPresetId === preset.id}
                      disabled={pendingPresetId !== undefined}
                      onSignIn={() => signInToPreset(preset)}
                      onOpenForm={() =>
                        startAdding({ id: preset.id, label: preset.name, kind: "mcp", preset })
                      }
                    />
                  ))}
                {presetFailure && directPresets.some(({ id }) => id === presetFailure.id) ? (
                  <Text accessibilityRole="alert" style={styles.error}>
                    {presetFailure.message}
                  </Text>
                ) : null}

                {catalogReady && catalog.length > 0 && !category ? (
                  <View style={catalogColumns === 2 ? styles.catalogGrid : styles.catalogStack}>
                    {showFeatured
                      ? featuredTiles.map((tile) => {
                          const item = tile.item;
                          if (!item && directPresets.some(({ name }) => name === tile.label))
                            return null;
                          const key = item ? catalogItemKey(item) : tile.id;
                          const disabled = tile.missing || !item;
                          if (item && !tile.missing) {
                            if (itemConnected(item)) return null;
                            return renderCatalogTile(item, tile.label);
                          }
                          return (
                            <View
                              key={key}
                              style={[
                                styles.row,
                                catalogColumns === 2 ? styles.catalogCell : null,
                                disabled ? { opacity: 0.7 } : null,
                              ]}
                            >
                              <ConnectorIcon logo={item?.logo} name={tile.label} size={LOGO_SIZE} />
                              <View style={styles.grow}>
                                <Text numberOfLines={1} style={styles.title}>
                                  {tile.label}
                                </Text>
                                {disabled ? (
                                  <Text style={styles.secondary}>
                                    {t`Not in the plugin catalog`}
                                  </Text>
                                ) : null}
                              </View>
                            </View>
                          );
                        })
                      : null}
                    {renderedApps.map((item) => renderCatalogTile(item, item.name))}
                  </View>
                ) : null}

                {noMatch && category ? (
                  <EmptyState message={t`No apps match your search.`} />
                ) : null}
                {catalogsReady && directReady ? (
                  <IntegrationCatalogSearch
                    query={query}
                    hidden={Boolean(category)}
                    noLocalMatch={noMatch}
                    excludedNames={[...catalog, ...directPresets].map(({ name }) => name)}
                    excludedEndpoints={directPresets.map(({ url }) => url)}
                    addedEndpoints={addedEndpoints}
                    onOpenMcp={startCatalogMcp}
                    onChanged={(serverId) => {
                      if (serverId) setOauthServerId(serverId);
                      refresh();
                    }}
                  />
                ) : null}

                {!category && renderedApps.length < browseApps.length ? (
                  <NativeActionButton
                    label={t`Show more`}
                    onPress={() => setVisibleCount((count) => count + CONNECTION_CATALOG_PAGE_SIZE)}
                    prominence="secondary"
                  />
                ) : null}

                <PluginSection
                  pluginsState={pluginsState}
                  catalogReady={catalogReady}
                  onRetry={refresh}
                  filtering={filtering}
                  pluginMatches={pluginMatches}
                  brandMatches={brandMatches}
                  pluginCount={pluginCount}
                  onShowMore={() => setPluginCount((count) => count + PLUGIN_PAGE_SIZE)}
                  plugins={plugins}
                  categories={categories}
                  categoryLabel={pluginCategoryLabel}
                  onViewCategory={(name) => {
                    setCategory(name);
                    setPluginCount(PLUGIN_PAGE_SIZE);
                  }}
                  installedSources={installedSources}
                  columns={catalogColumns}
                  onOpenPlugin={openPlugin}
                  renderAppTile={(item) => renderCatalogTile(item, item.name)}
                />
                {pluginsState !== "loading" ? (
                  <NativeActionButton
                    fill={false}
                    label={t`Submit a plugin`}
                    onPress={() => void openExternalUrl(SUBMIT_PLUGIN_URL)}
                    prominence="quiet"
                    size="compact"
                    variant="text"
                  />
                ) : null}
              </>
            )}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
