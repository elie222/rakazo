import type { ToolSearchRequest, ToolSearchResult } from "@rakazo/adapter-kit";
import { organizationPolicyForSpace } from "@rakazo/db";
import { mcpPresetCatalogItems } from "../../integrations/connect-app.js";
import { connectableApps, withAllowedConnections } from "../../integrations/connection-context.js";
import { PAID_SERVICE_SEARCH_LIMIT } from "../../payments/paid-service-tools.js";
import { appCatalogSource } from "../../tools/tool-search/app-catalog-source.js";
import { connectorCatalogSource } from "../../tools/tool-search/connector-catalog-source.js";
import { paidServiceSource } from "../../tools/tool-search/paid-service-source.js";
import { searchPublicMcpDirectoryHits } from "../../tools/tool-search/public-mcp-directory-source.js";
import type { ToolSearchSource } from "../../tools/tool-search/tool-search.js";
import { searchToolSources } from "../../tools/tool-search/tool-search.js";
import type { RunContext } from "../assembly/run-context.js";
import { recordOutsideText } from "../assembly/run-context.js";
import { modelCreditBillingEnabled } from "../turn/run-model.js";
import { locationInputRefusal } from "../turn/tool-refusal.js";

/**
 * find_tool's search beyond the listed tools, over what this run was offered: a connector's held
 * back tools, apps to connect when connect_app is offered, paid services when service_call is,
 * and first-party servers from the public MCP directory when add_mcp_server is offered and no
 * local tool or catalog app matched.
 */
export async function searchRunTools(
  ctx: RunContext,
  request: ToolSearchRequest,
): Promise<ToolSearchResult> {
  if (locationInputRefusal(ctx, request)) return { hits: [] };
  const sources = await runSearchSources(ctx, request.source);
  if (request.source === "paid_services" && !sources.length)
    return { hits: [], unavailableSources: ["paid services"] };
  const result = await searchToolSources(
    sources,
    request.source === "paid_services" && "query" in request
      ? { ...request, limit: PAID_SERVICE_SEARCH_LIMIT }
      : request,
  );
  const alongside = new Set("alongside" in request ? request.alongside : []);
  const hasLocalToolOrApp = result.hits.some(
    (hit) => hit.next === "use_tool" || hit.next === "connect_app",
  );
  if (
    !hasLocalToolOrApp &&
    request.source !== "paid_services" &&
    "query" in request &&
    ctx.deps.searchPublicMcpCatalog &&
    ctx.tools.offered.some((tool) => tool.name === "add_mcp_server") &&
    (await organizationPolicyForSpace(ctx.deps.prisma, ctx.context.spaceId)).allowPersonalMcp
  ) {
    const publicSearch = await searchPublicMcpDirectoryHits(
      ctx.deps.searchPublicMcpCatalog,
      request.query,
      request.limit,
      ctx.context.signal,
    );
    if (publicSearch.hits.length) {
      result.hits = [...result.hits, ...publicSearch.hits].slice(0, request.limit);
    } else if (publicSearch.unavailable) {
      result.unavailableSources = [...(result.unavailableSources ?? []), "public MCP directory"];
    }
  }
  // Held-back tool, service, and public MCP directory results come from outside. The app catalog
  // is the deployment's own, and hits the runtime passed alongside were already in front of the model.
  const outside = result.hits.filter((hit) => hit.next !== "connect_app" && !alongside.has(hit));
  if (outside.length) recordOutsideText(ctx, outside);
  // Directory results stay outside content even when presented as app connections.
  if (ctx.tools.offered.some((tool) => tool.name === "connect_app")) {
    for (const hit of result.hits) if (hit.next === "add_mcp_server") hit.next = "connect_app";
  }
  return result;
}

async function runSearchSources(
  ctx: RunContext,
  source: ToolSearchRequest["source"],
): Promise<ToolSearchSource[]> {
  const { deps, runId } = ctx;
  const context = await withAllowedConnections(deps.prisma, ctx.context);
  const offered = (name: string) => ctx.tools.offered.some((tool) => tool.name === name);
  const paid = ctx.providers.paidServices;
  const paidSource =
    paid && offered("service_call")
      ? paidServiceSource(paid, context, () => modelCreditBillingEnabled(deps))
      : undefined;
  if (source === "paid_services") return paidSource ? [paidSource] : [];

  const sources: ToolSearchSource[] = [];
  if (
    deps.connector &&
    (!ctx.source.nonOwnerMessagingRun || ctx.source.teamChatAccess === "knowledge_and_apps")
  )
    sources.push(
      connectorCatalogSource(deps.connector, context, ctx.tools.offered, `find-tool:${runId}`),
    );
  const apps = deps.connectors?.managedProviders?.() ?? [];
  const loadPresets = deps.mcpSourcePresets;
  if ((apps.length || loadPresets) && offered("connect_app"))
    sources.push(
      appCatalogSource(
        apps,
        context,
        await connectableApps(deps.prisma, context),
        loadPresets
          ? async () => mcpPresetCatalogItems(deps.prisma, context, await loadPresets())
          : undefined,
      ),
    );
  if (paidSource) sources.push(paidSource);
  return sources;
}
