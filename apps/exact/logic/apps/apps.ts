import type { Connection, ConnectionCatalogItem } from "@rakazo/contracts";
import type { CatalogConnectionTarget } from "@rakazo/core/app-catalog";
import {
  buildFeaturedConnectorTiles,
  catalogConnectionBegin,
  catalogItemAccounts,
  catalogItemKey,
  catalogWithOrganizationConnections,
  connectedAppMarks,
  isCatalogItemConnected,
  matchFeaturedConnectorId,
  nextCatalogAccountLabel,
} from "@rakazo/core/app-catalog";
import {
  activeOrganizationForSpace,
  connectionSharingOrganization,
} from "@rakazo/core/organizations";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rpc } from "../api/client.ts";
import { initial } from "../common/initial.ts";

type Apps = Result<"apps">;

export type Catalog = { catalog: ConnectionCatalogItem[]; connections: Connection[] };

/** The accounts of an app this person may disconnect: their own, or shared ones they manage. */
function removable(connections: Connection[], item: ConnectionCatalogItem): Connection[] {
  return catalogItemAccounts(connections, item).filter((row) => row.manageable !== false);
}

export async function readCatalog(store: Store, spaceId: string): Promise<Catalog> {
  const scope = { space: spaceId };
  // The catalog call reconciles connection rows, so they are listed after it answers.
  const items = await rpc(store, "connections/catalog", {}, scope);
  const connections = await rpc(store, "connections/list", undefined, scope);
  return { catalog: catalogWithOrganizationConnections(items, connections), connections };
}

/** The organization an app can be connected for: one this person manages with others in it. */
export async function sharingOrganization(store: Store, spaceId: string): Promise<string> {
  const list = await rpc(store, "organizations/list", undefined);
  return connectionSharingOrganization(activeOrganizationForSpace(list, spaceId)) ?? "";
}

function shown(spaceId: string, { catalog, connections }: Catalog, organization: string): Apps {
  const tiles = buildFeaturedConnectorTiles(catalog);
  const featuredNames = new Map(
    tiles.flatMap(({ item, label }) => (item ? [[catalogItemKey(item), label]] : [])),
  );
  const rows = catalog.map((item) => ({
    key: catalogItemKey(item),
    name: item.name,
    featuredName: featuredNames.get(catalogItemKey(item)) ?? "",
    logo: item.logo ?? "",
    initial: initial(item.name),
    connected: isCatalogItemConnected(connections, item),
    chatApp: item.chatApp === true,
    shared: catalogItemAccounts(connections, item).some((row) => row.organization),
    connectionIds: removable(connections, item).map(({ id }) => id),
  }));
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const featured = tiles.flatMap(({ id, item, label }) => {
    if (!item) return [];
    const row = byKey.get(catalogItemKey(item));
    if (!row || row.connected) return [];
    const alreadyConnected = catalog.some(
      (candidate) =>
        candidate.connectorId === item.connectorId &&
        (matchFeaturedConnectorId(candidate.slug) === id ||
          matchFeaturedConnectorId(candidate.name) === id) &&
        byKey.get(catalogItemKey(candidate))?.connected,
    );
    return alreadyConnected ? [] : [{ ...row, name: label, initial: initial(label) }];
  });
  return {
    spaceId,
    loaded: true,
    featured,
    // Connected apps lead; each part keeps the catalog's own order.
    rows: [...rows.filter((row) => row.connected), ...rows.filter((row) => !row.connected)],
    marks: connectedAppMarks(catalog, connections, { suggest: false }).map((mark) => ({
      name: mark.name,
      logo: mark.logo ?? "",
      initial: initial(mark.name),
    })),
    organization,
  };
}

export function itemOf(catalog: ConnectionCatalogItem[], key: string): ConnectionCatalogItem {
  const item = catalog.find((entry) => catalogItemKey(entry) === key);
  if (!item) throw new Refusal("This app is no longer in the catalog.");
  return item;
}

/** "me", "organization", or the id of an organization's account to sign in to again. */
function targetOf(target: string): CatalogConnectionTarget {
  return target === "me" || target === "organization" ? target : { reconnectId: target };
}

const NOT_STARTED = { error: "", connectionId: "", url: "" };

export const appsSources: Pick<
  Sources,
  | "apps"
  | "appMessagingAvailable"
  | "connectApp"
  | "checkApp"
  | "disconnectApp"
  | "renameConnection"
> = {
  apps: async ([signedIn, spaceId], store) => {
    if (!signedIn || !spaceId)
      return { spaceId: "", loaded: false, rows: [], featured: [], marks: [], organization: "" };
    const [catalog, organization] = await Promise.all([
      readCatalog(store, spaceId),
      // Without the organizations, an app is connected for this person alone.
      sharingOrganization(store, spaceId).catch(() => ""),
    ]);
    return shown(spaceId, catalog, organization);
  },

  appMessagingAvailable: async ([spaceId], store) =>
    !!spaceId && (await rpc(store, "messaging/status", {}, { space: spaceId })).enabled,

  // Starts a connection. An app that needs a sign-in answers with the page to open; any other is
  // finished here, so it shows as connected when this returns.
  connectApp: async ([spaceId, key, target], store) => {
    let started = NOT_STARTED;
    const result = await reply(async () => {
      const { catalog, connections } = await readCatalog(store, spaceId);
      const item = itemOf(catalog, key);
      const scope = { space: spaceId };
      const begin = catalogConnectionBegin(item, targetOf(target), {
        begin: (input) => rpc(store, "connections/begin", input, scope),
        beginForOrganization: (input) =>
          rpc(store, "connections/beginForOrganization", input, scope),
        reconnectOrganization: (input) =>
          rpc(store, "connections/reconnectOrganization", input, scope),
      });
      const begun = await begin({
        connectorId: item.connectorId,
        provider: item.slug,
        displayName: nextCatalogAccountLabel(connections, item),
      });
      const url = begun.authorizationUrl ?? "";
      if (!url)
        await rpc(store, "connections/complete", { connectionId: begun.connectionId }, scope);
      started = { error: "", connectionId: begun.connectionId, url };
    });
    return { ...started, ...result };
  },

  // Whether a sign-in opened in the browser has finished. A connection that was removed or
  // replaced meanwhile is "stopped": there is nothing left to wait for.
  checkApp: async ([spaceId, connectionId], store) => {
    let status = "stopped";
    const result = await reply(async () => {
      try {
        const row = await rpc(store, "connections/complete", { connectionId }, { space: spaceId });
        if (row.status === "error") throw new Refusal("The connection failed.");
        status = row.status;
      } catch (error) {
        if (error instanceof ApiError && error.code === "NOT_FOUND") return;
        throw error;
      }
    });
    return { ...result, connectionId, status };
  },

  disconnectApp: ([spaceId, connectionIds], store) =>
    reply(async () => {
      for (const connectionId of connectionIds)
        await rpc(store, "connections/revoke", { connectionId }, { space: spaceId });
    }),

  renameConnection: ([spaceId, connectionId, label], store) =>
    reply(async () => {
      const displayName = label.trim();
      if (!displayName) throw new Refusal("Give the account a name.");
      await rpc(store, "connections/rename", { connectionId, displayName }, { space: spaceId });
    }),
};
