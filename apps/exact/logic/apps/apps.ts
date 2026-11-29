import type { Connection, ConnectionCatalogItem } from "@rakazo/contracts";
import {
  catalogItemAccounts,
  catalogItemKey,
  catalogWithOrganizationConnections,
  connectedAppMarks,
  isCatalogItemConnected,
  nextCatalogAccountLabel,
} from "@rakazo/core/app-catalog";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rpc } from "../api/client.ts";
import { initial } from "../common/initial.ts";

type Apps = Result<"apps">;

type Catalog = { catalog: ConnectionCatalogItem[]; connections: Connection[] };

/** The accounts of an app this person may disconnect: their own, or shared ones they manage. */
function removable(connections: Connection[], item: ConnectionCatalogItem): Connection[] {
  return catalogItemAccounts(connections, item).filter((row) => row.manageable !== false);
}

async function read(store: Store, spaceId: string): Promise<Catalog> {
  const scope = { space: spaceId };
  // The catalog call reconciles connection rows, so they are listed after it answers.
  const items = await rpc(store, "connections/catalog", {}, scope);
  const connections = await rpc(store, "connections/list", undefined, scope);
  return { catalog: catalogWithOrganizationConnections(items, connections), connections };
}

function shown(spaceId: string, { catalog, connections }: Catalog): Apps {
  const rows = catalog.map((item) => ({
    key: catalogItemKey(item),
    name: item.name,
    logo: item.logo ?? "",
    initial: initial(item.name),
    connected: isCatalogItemConnected(connections, item),
    connectionIds: removable(connections, item).map(({ id }) => id),
  }));
  return {
    spaceId,
    loaded: true,
    // Connected apps lead; each part keeps the catalog's own order.
    rows: [...rows.filter((row) => row.connected), ...rows.filter((row) => !row.connected)],
    marks: connectedAppMarks(catalog, connections, { suggest: false }).map((mark) => ({
      name: mark.name,
      logo: mark.logo ?? "",
      initial: initial(mark.name),
    })),
  };
}

function itemOf(catalog: ConnectionCatalogItem[], key: string): ConnectionCatalogItem {
  const item = catalog.find((entry) => catalogItemKey(entry) === key);
  if (!item) throw new Refusal("This app is no longer in the catalog.");
  return item;
}

const NOT_STARTED = { error: "", connectionId: "", url: "" };

export const appsSources: Pick<Sources, "apps" | "connectApp" | "checkApp" | "disconnectApp"> = {
  apps: async ([signedIn, spaceId], store) => {
    if (!signedIn || !spaceId) return { spaceId: "", loaded: false, rows: [], marks: [] };
    return shown(spaceId, await read(store, spaceId));
  },

  // Starts a connection. An app that needs a sign-in answers with the page to open; any other is
  // finished here, so it shows as connected when this returns.
  connectApp: async ([spaceId, key], store) => {
    let started = NOT_STARTED;
    const result = await reply(async () => {
      const { catalog, connections } = await read(store, spaceId);
      const item = itemOf(catalog, key);
      const scope = { space: spaceId };
      const begun = await rpc(
        store,
        "connections/begin",
        {
          connectorId: item.connectorId,
          provider: item.slug,
          displayName: nextCatalogAccountLabel(connections, item),
        },
        scope,
      );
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
};
