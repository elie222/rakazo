import type { AppToolPermission } from "@rakazo/core/action-approval";
import {
  appToolPermissionChoices,
  appToolPermissionRequest,
  appToolRules,
  groupAppPermissionTools,
} from "@rakazo/core/action-approval";
import { appToolLabel, catalogItemAccounts, catalogItemKey } from "@rakazo/core/app-catalog";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { itemOf, readCatalog } from "./apps.ts";

const PERMISSION_TITLES: Record<AppToolPermission, string> = {
  default: "Default",
  always_allow: "Allow",
  require_approval: "Ask",
  deny: "Block",
};

const NO_DETAIL: Result<"appDetail"> = {
  loaded: false,
  found: false,
  key: "",
  name: "",
  adding: false,
  shared: false,
  accounts: [],
};

const NO_TOOLS: Result<"appTools"> = {
  loaded: false,
  failed: false,
  reads: [],
  other: [],
  note: "",
};

export const appDetailSources: Pick<Sources, "appDetail" | "appTools" | "setToolPermission"> = {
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

  // The tools a connected app gives bots, each with the approval rule set for it.
  appTools: async ([spaceId, key], store) => {
    if (!spaceId || !key) return NO_TOOLS;
    try {
      const scope = { space: spaceId };
      const { catalog } = await readCatalog(store, spaceId);
      const item = itemOf(catalog, key);
      const [tools, effective] = await Promise.all([
        rpc(
          store,
          "connections/tools",
          { connectorId: item.connectorId, provider: item.slug },
          scope,
        ),
        rpc(store, "approvalRules/effective", {}, scope),
      ]);
      const rules = appToolRules(effective.rules);
      const choices = appToolPermissionChoices(effective.mode).map(({ permission, disabled }) => ({
        key: permission,
        title: PERMISSION_TITLES[permission],
        off: disabled,
      }));
      const shown = (list: typeof tools) =>
        list.map((tool) => ({
          key: tool.approvalKey ?? "",
          label: appToolLabel(tool.name, item.slug),
          description: tool.description !== tool.name ? tool.description : "",
          permission: tool.approvalKey
            ? (rules.get(tool.approvalKey.toLowerCase())?.effect ?? "default")
            : "default",
          choices,
        }));
      const grouped = groupAppPermissionTools(tools);
      return {
        loaded: true,
        failed: false,
        reads: shown(grouped.reads),
        other: shown(grouped.other),
        note: effective.mode === "never" ? "Only Block rules apply in Never ask." : "",
      };
    } catch (error) {
      rethrowBake(error);
      return { ...NO_TOOLS, loaded: true, failed: true };
    }
  },

  setToolPermission: ([spaceId, key, permission], store) =>
    reply(async () => {
      if (!(permission in PERMISSION_TITLES)) throw new Refusal("Choose a permission.");
      const scope = { space: spaceId };
      const effective = await rpc(store, "approvalRules/effective", {}, scope);
      const request = appToolPermissionRequest(
        { key, permission: permission as AppToolPermission },
        appToolRules(effective.rules),
        effective.target,
      );
      if (request?.kind === "remove")
        await rpc(store, "approvalRules/remove", request.input, scope);
      if (request?.kind === "set") await rpc(store, "approvalRules/set", request.input, scope);
    }),
};
