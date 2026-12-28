import type { AppPermissionTool, AppToolPermission } from "@rakazo/core/action-approval";
import {
  appToolPermissionChoices,
  appToolPermissionRequest,
  appToolRules,
  groupAppPermissionTools,
} from "@rakazo/core/action-approval";
import { appToolLabel, mcpToolAccess } from "@rakazo/core/app-catalog";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { itemOf, readCatalog } from "./apps.ts";
import { serverOf } from "./mcp-servers.ts";

const PERMISSION_TITLES: Record<AppToolPermission, string> = {
  default: "Default",
  always_allow: "Allow",
  require_approval: "Ask",
  deny: "Block",
};

// A stdio server may need to install its package, start and finish discovery before replying.
const MCP_DISCOVERY_TIMEOUT_MS = 240_000;

const NO_CATALOG: Result<"discoverAppTools"> = { loaded: false, error: "", reads: [], other: [] };
const NO_TOOLS: Result<"appTools"> = {
  loaded: false,
  error: "",
  scope: "",
  spaceId: "",
  reads: [],
  other: [],
  note: "",
};

async function connectedAppTools(store: Store, spaceId: string, key: string) {
  const { catalog } = await readCatalog(store, spaceId);
  const item = itemOf(catalog, key);
  const tools = await rpc(
    store,
    "connections/tools",
    { connectorId: item.connectorId, provider: item.slug },
    { space: spaceId },
  );
  return { tools, slug: item.slug };
}

async function serverTools(store: Store, spaceId: string, id: string) {
  const tools = await rpc(
    store,
    "mcp/servers/tools",
    { id },
    { space: spaceId, timeout: MCP_DISCOVERY_TIMEOUT_MS },
  );
  const server = await serverOf(store, spaceId, id);
  return mcpToolAccess(server, tools).personal;
}

export const toolPermissionSources: Pick<
  Sources,
  "discoverAppTools" | "appTools" | "setToolPermission"
> = {
  discoverAppTools: async ([spaceId, sourceId, serverSlug, server], store) => {
    if (!spaceId || !sourceId) return NO_CATALOG;
    try {
      const { tools, slug } = server
        ? { tools: await serverTools(store, spaceId, sourceId), slug: serverSlug }
        : await connectedAppTools(store, spaceId, sourceId);
      const shown = (list: AppPermissionTool[]) =>
        list.map((tool) => ({
          name: tool.name,
          key: tool.approvalKey ?? "",
          label: appToolLabel(tool.name, slug),
          description: tool.description !== tool.name ? tool.description : "",
        }));
      const grouped = groupAppPermissionTools(tools);
      return { loaded: true, error: "", reads: shown(grouped.reads), other: shown(grouped.other) };
    } catch (error) {
      rethrowBake(error);
      return {
        ...NO_CATALOG,
        loaded: true,
        error: error instanceof ApiError ? error.message : "Could not load permissions",
      };
    }
  },

  appTools: async ([spaceId, catalog], store) => {
    if (!spaceId || !catalog.loaded || catalog.error) return NO_TOOLS;
    if (!catalog.reads.length && !catalog.other.length) return { ...NO_TOOLS, loaded: true };
    try {
      const effective = await rpc(store, "approvalRules/effective", {}, { space: spaceId });
      const rules = appToolRules(effective.rules);
      const choices = appToolPermissionChoices(effective.mode, effective.awayMode).map(
        ({ permission, disabled }) => ({
          key: permission,
          title: PERMISSION_TITLES[permission],
          off: disabled,
        }),
      );
      const shown = (list: typeof catalog.reads) =>
        list.map((tool) => ({
          ...tool,
          permission: rules.get(tool.key.toLowerCase())?.effect ?? "default",
          choices,
        }));
      return {
        loaded: true,
        error: "",
        scope: effective.target.scope,
        spaceId: effective.target.spaceId,
        reads: shown(catalog.reads),
        other: shown(catalog.other),
        note: effective.mode === "never" ? "Only Block rules apply in Never ask." : "",
      };
    } catch (error) {
      rethrowBake(error);
      return { ...NO_TOOLS, loaded: true, error: "Could not load permissions" };
    }
  },

  setToolPermission: ([spaceId, key, permission, shownScope, shownSpaceId], store) =>
    reply(async () => {
      if (!Object.hasOwn(PERMISSION_TITLES, permission)) throw new Refusal("Choose a permission.");
      const scope = { space: spaceId };
      const effective = await rpc(store, "approvalRules/effective", {}, scope);
      if (effective.target.scope !== shownScope || effective.target.spaceId !== shownSpaceId) {
        throw new Refusal("Approval settings changed. Try again.");
      }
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
