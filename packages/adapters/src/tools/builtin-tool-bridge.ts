import type {
  ConnectorTool,
  ToolSearchHit,
  ToolSearchRequest,
  ToolSearchResult,
} from "@rakazo/adapter-kit";
import { FLEET_TOOL_NAMES } from "@rakazo/contracts";
import { DEV_SANDBOX_TOOL } from "../computers/dev-sandboxes/dev-sandbox.tool-definition.js";
import { BUILTIN_AGENT_TOOL_NAMES } from "../runs/tools/run-tool-selection.js";
import { agentConnectionTools, bridgeToolDefinitions } from "./builtin.tool-definition.js";
import { connectRemoteApp } from "./builtin-computer.tool-definition.js";
import type { CatalogEntry } from "./lazy-tool-catalog.js";
import {
  catalogEntries,
  formatNameIndexText,
  groupedNames,
  isLazyCatalogControlRoute,
  rankCatalogEntries,
} from "./lazy-tool-catalog.js";
import {
  FIND_TOOL_LIMIT,
  rankToolSearchHits,
  shownToolSearchHit,
} from "./tool-search/tool-search.js";

const FIND_TOOL_LIMIT_PER_SOURCE = 3;

/**
 * Built-in tools the model always sees with full schemas: everyday work, and every tool the
 * runtime answers itself. Other built-ins offered to a run are reached through find_tool and
 * use_tool, so the listed tools stay small and never change mid-run. The user's computer tools
 * (user_computer_list and user_computer_shell) stay deferred too: some models read a listed tool
 * whose name starts with user_ as a message recipient and write the call as text instead of calling
 * the tool. Schedules, history, meeting transcripts and email are deferred because most model steps
 * never use them.
 */
export const CORE_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "shell",
  "read_file",
  "write_file",
  "list_files",
  "attach_file",
  "web_search",
  "web_fetch",
  "service_call",
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "browser_run",
  "ask_user",
  "message_user",
  "request_takeover",
  "request_secret",
  "connect_app",
  "run_subagent",
  "message_bot",
  "skill_read",
  "remember",
  "save_memory",
  "recall_memory",
  "task_catalog",
  "end_call",
]);

const FLEET_NAMES: ReadonlySet<string> = new Set(FLEET_TOOL_NAMES);

const DEFERRABLE_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...BUILTIN_AGENT_TOOL_NAMES,
  ...agentConnectionTools.map((tool) => tool.name),
]);

const AREAS: Array<[area: string, matches: (name: string) => boolean]> = [
  ["secrets", (name) => name.includes("secret") || name.includes("credential")],
  ["approvals", (name) => name.includes("approval")],
  [
    "bots",
    (name) =>
      FLEET_NAMES.has(name) ||
      name.endsWith("_bot") ||
      name.endsWith("_subagent") ||
      name.endsWith("_agent") ||
      name === "respond_agent_connection" ||
      name === "message_group",
  ],
  ["settings", (name) => name === "update_preferences"],
  ["tasks", (name) => name.startsWith("scratchpad_") || name === "task_catalog"],
  ["skills", (name) => name.startsWith("skill_")],
  ["collections", (name) => name.includes("collection")],
  ["calendar", (name) => /calendar|reminder/.test(name)],
  ["schedules", (name) => name.startsWith("schedule_") || name === "emit_event"],
  ["memory", (name) => name.includes("memory")],
  [
    "media",
    (name) =>
      name.startsWith("generate_") || ["render_plot", "show_products", "save_page"].includes(name),
  ],
  ["cloud agents", (name) => name.startsWith("cloud_agent_")],
  ["sandboxes", (name) => name === DEV_SANDBOX_TOOL],
  ["purchases", (name) => name.includes("purchase") || name === "paid_request"],
  ["email", (name) => name.includes("email")],
  ["phone calls", (name) => name === "place_call" || name === "read_phone_call"],
];

export function isDeferredTool(name: string): boolean {
  return DEFERRABLE_BUILTIN_TOOL_NAMES.has(name) && !CORE_BUILTIN_TOOL_NAMES.has(name);
}

/** Splits a run's offered tools into the ones listed to the model and the deferred built-ins. */
export function partitionTools(tools: readonly ConnectorTool[]): {
  listed: ConnectorTool[];
  deferred: ConnectorTool[];
} {
  const deferred: ConnectorTool[] = [];
  const listed: ConnectorTool[] = [];
  const unified =
    tools.some((tool) => tool.name === "connect_app") &&
    tools.some((tool) => tool.name === "add_mcp_server");
  for (const tool of tools) {
    if (unified && tool.name === "add_mcp_server") continue;
    if (unified && tool.name === "connect_app") {
      listed.push(connectRemoteApp);
      continue;
    }
    if (
      tool.deferred !== false &&
      (isDeferredTool(tool.name) || (tool.deferred && DEFERRABLE_BUILTIN_TOOL_NAMES.has(tool.name)))
    )
      deferred.push(tool);
    else listed.push(tool);
  }
  const canSearchPaid = listed.some((tool) => tool.name === "service_call");
  if (!deferred.length && !canSearchPaid) return { listed, deferred };

  const bridge = bridgeTools(canSearchPaid);
  const canUseFoundTool = deferred.length > 0 || listed.some((tool) => tool.route);
  return { listed: [...listed, ...(canUseFoundTool ? bridge : bridge.slice(0, 1))], deferred };
}

function searchEntries(deferred: readonly ConnectorTool[]): CatalogEntry[] {
  return catalogEntries(
    deferred.map((tool) => ({
      ...tool,
      // Parameter names rank like description words.
      description: `${tool.description} ${Object.keys(
        (tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {},
      ).join(" ")}`,
      route: {
        connectorId: "builtin",
        toolName: tool.name,
        catalogGroup: AREAS.find(([, matches]) => matches(tool.name))?.[0] ?? "other",
      },
    })),
  );
}

export function deferredToolsNameIndex(deferred: readonly ConnectorTool[]): string {
  return formatNameIndexText(groupedNames(searchEntries(deferred)));
}

function bridgeTools(paidServices: boolean) {
  return bridgeToolDefinitions("", paidServices);
}

/** Prototype-safe lookup for why a built-in tool was not offered to the run. */
export function unavailableToolReason(
  reasons: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!reasons || !Object.hasOwn(reasons, name)) return undefined;
  const reason = reasons[name];
  return typeof reason === "string" && reason.length > 0 ? reason : undefined;
}

/** The deferred built-ins named, or the best matches for a query, as find_tool hits. */
export function findBuiltinTools(
  deferred: readonly ConnectorTool[],
  args: Record<string, unknown>,
): ToolSearchHit[] {
  const { names, query } = findArguments(args);
  const found = names.length
    ? deferred.filter((tool) => names.includes(tool.name))
    : query
      ? rankCatalogEntries(searchEntries(deferred), query, FIND_TOOL_LIMIT_PER_SOURCE).hits.map(
          (entry) => deferred.find((tool) => tool.name === entry.id)!,
        )
      : [];
  return found.map(toolHit);
}

/** Connector tools the run lists directly, which use_tool also runs by name. */
function findListedTools(
  listed: readonly ConnectorTool[],
  args: Record<string, unknown>,
): ToolSearchHit[] {
  const tools = listed.filter((tool) => tool.route && !isLazyCatalogControlRoute(tool.route));
  const { names, query } = findArguments(args);
  if (names.length) return tools.filter((tool) => names.includes(tool.name)).map(toolHit);
  if (!query) return [];
  return rankCatalogEntries(catalogEntries([...tools]), query, FIND_TOOL_LIMIT_PER_SOURCE).hits.map(
    (entry) => toolHit(entry.tool),
  );
}

function toolHit({ name, description, inputSchema }: ConnectorTool): ToolSearchHit {
  return { id: name, name, description, inputSchema, next: "use_tool" };
}

function findArguments(args: Record<string, unknown>) {
  const names = Array.isArray(args.names) ? args.names.map(String) : [];
  const query = String(args.query ?? "")
    .trim()
    .toLowerCase();
  return { names, query };
}

/**
 * What find_tool answers: the deferred built-ins, the connector tools listed directly, and what
 * `search` finds beyond them (held-back connector tools, apps to connect, paid services), named
 * or best for a query, as one ranked list. `hits` keeps what use_tool needs to run each one.
 */
export async function findTools(
  tools: {
    deferred: readonly ConnectorTool[];
    listed?: readonly ConnectorTool[];
    search?: (request: ToolSearchRequest) => Promise<ToolSearchResult>;
  },
  args: Record<string, unknown>,
  unavailableToolReasons?: Readonly<Record<string, string>>,
) {
  const { names, query } = findArguments(args);
  const source = args.source === "paid_services" ? "paid_services" : undefined;
  const builtins = source ? [] : findBuiltinTools(tools.deferred, args);
  const local = source ? [] : [...builtins, ...findListedTools(tools.listed ?? [], args)];
  const localIds = new Set(local.map((hit) => hit.id));
  const missing = names.filter((name) => !localIds.has(name));
  const external = names.length
    ? missing.length
      ? await tools.search?.({ ids: missing, source })
      : undefined
    : query
      ? await tools.search?.({ query, limit: FIND_TOOL_LIMIT, alongside: local, source })
      : undefined;
  const hits = names.length
    ? [...local, ...(external?.hits ?? [])]
    : (external?.hits ?? rankToolSearchHits(local, query, FIND_TOOL_LIMIT));
  const unavailableSources = external?.unavailableSources;
  const foundNames = new Set(
    hits.flatMap(({ id, name, matchedName }) =>
      (matchedName ? [id, name, matchedName] : [id, name]).map((value) => value.toLowerCase()),
    ),
  );
  const unavailableEntries: Array<[string, string]> = [];
  const unavailableNames = new Set<string>();
  const unknown: string[] = [];
  if (names.length) {
    for (const name of names) {
      if (foundNames.has(name.toLowerCase())) continue;
      const reason = unavailableToolReason(unavailableToolReasons, name);
      if (reason !== undefined) {
        if (!unavailableNames.has(name)) {
          unavailableNames.add(name);
          unavailableEntries.push([name, reason]);
        }
      } else if (!unavailableSources?.length) {
        unknown.push(name);
      }
    }
  } else if (query && !foundNames.has(query)) {
    const reason = unavailableToolReason(unavailableToolReasons, query);
    if (reason !== undefined) unavailableEntries.push([query, reason]);
  }
  const unavailable = unavailableEntries.length
    ? Object.fromEntries(unavailableEntries)
    : undefined;
  return {
    hits,
    /** Every hit is one of the run's own built-in tools, whose text the deployment wrote. */
    builtinsOnly:
      hits.length > 0 &&
      hits.every(
        (hit) =>
          builtins.includes(hit) &&
          tools.deferred.some((tool) => tool.name === hit.id && !tool.route),
      ),
    result: {
      tools: hits.map(shownToolSearchHit),
      ...(unavailable ? { unavailable } : {}),
      ...(unknown.length ? { unknown } : {}),
      ...(unavailableSources?.length ? { unavailableSources } : {}),
      ...(hits.length || unavailableSources?.length || (unavailable && !unknown.length)
        ? {}
        : { hint: "Pass names from this tool's list or other words." }),
    },
  };
}
