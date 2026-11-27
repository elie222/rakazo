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

/** The lists the last read returned, which a connect or a disconnect names an app from. */
let catalog: ConnectionCatalogItem[] = [];
let connections: Connection[] = [];

export function forgetApps(): void {
  catalog = [];
  connections = [];
}

/** The accounts of an app this person may disconnect: their own, or shared ones they manage. */
function removable(item: ConnectionCatalogItem): Connection[] {
  return catalogItemAccounts(connections, item).filter((row) => row.manageable !== false);
}

async function read(store: Store): Promise<void> {
  // The catalog call reconciles connection rows, so they are listed after it answers.
  const items = await rpc(store, "connections/catalog", {});
  connections = await rpc(store, "connections/list", undefined);
  catalog = catalogWithOrganizationConnections(items, connections);
}

function shown(): Apps {
  const rows = catalog.map((item) => ({
    key: catalogItemKey(item),
    name: item.name,
    logo: item.logo ?? "",
    initial: initial(item.name),
    connected: isCatalogItemConnected(connections, item),
    removable: removable(item).length > 0,
  }));
  return {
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

function itemOf(key: string): ConnectionCatalogItem {
  const item = catalog.find((entry) => catalogItemKey(entry) === key);
  if (!item) throw new Refusal("This app is no longer in the catalog.");
  return item;
}

const NOT_STARTED = { error: "", connectionId: "", url: "" };

export const appsSources: Pick<Sources, "apps" | "connectApp" | "checkApp" | "disconnectApp"> = {
  apps: async ([signedIn, spaceId], store) => {
    if (!signedIn || !spaceId) return { loaded: false, rows: [], marks: [] };
    await read(store);
    return shown();
  },

  // Starts a connection. An app that needs a sign-in answers with the page to open; any other is
  // finished here, so it shows as connected when this returns.
  connectApp: async ([key], store) => {
    let started = NOT_STARTED;
    const result = await reply(async () => {
      const item = itemOf(key);
      const begun = await rpc(store, "connections/begin", {
        connectorId: item.connectorId,
        provider: item.slug,
        displayName: nextCatalogAccountLabel(connections, item),
      });
      const url = begun.authorizationUrl ?? "";
      if (!url) await rpc(store, "connections/complete", { connectionId: begun.connectionId });
      started = { error: "", connectionId: begun.connectionId, url };
    });
    return { ...started, ...result };
  },

  // Whether a sign-in opened in the browser has finished. A connection that was removed or
  // replaced meanwhile is "stopped": there is nothing left to wait for.
  checkApp: async ([connectionId], store) => {
    try {
      const row = await rpc(store, "connections/complete", { connectionId });
      if (row.status === "connected") return { status: "connected" };
      return { status: row.status === "revoked" ? "stopped" : "pending" };
    } catch (error) {
      const gone = error instanceof ApiError && error.code === "NOT_FOUND";
      return { status: gone ? "stopped" : "pending" };
    }
  },

  disconnectApp: ([key], store) =>
    reply(async () => {
      for (const row of removable(itemOf(key)))
        await rpc(store, "connections/revoke", { connectionId: row.id });
    }),
};
