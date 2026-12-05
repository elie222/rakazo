import { catalogItemAccounts, catalogItemKey } from "@rakazo/core/app-catalog";
import type { Result, Sources } from "../../app.contract.d.ts";
import { readCatalog } from "./apps.ts";

const NO_DETAIL: Result<"appDetail"> = {
  loaded: false,
  found: false,
  key: "",
  name: "",
  adding: false,
  chatApp: false,
  shared: false,
  accounts: [],
};

export const appDetailSources: Pick<Sources, "appDetail"> = {
  appDetail: async ([spaceId, key], store) => {
    if (!spaceId || !key) return NO_DETAIL;
    const { catalog, connections } = await readCatalog(store, spaceId);
    const item = catalog.find((entry) => catalogItemKey(entry) === key);
    if (!item) return { ...NO_DETAIL, loaded: true, key };
    const accounts = catalogItemAccounts(connections, item);
    return {
      loaded: true,
      found: true,
      key,
      name: item.name,
      adding: accounts.length === 0 && !item.connected,
      chatApp: item.chatApp === true,
      shared: accounts.some((row) => row.organization),
      accounts: accounts.map((row) => ({
        id: row.id,
        label: row.displayName,
        shared: Boolean(row.organization),
        manageable: row.manageable !== false,
        reconnect: Boolean(row.organization) && row.status !== "connected",
      })),
    };
  },
};
