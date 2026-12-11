import type { ConnectorApp } from "@rakazo/adapter-kit";
import { isBackgroundRunTrigger, redactSecrets } from "@rakazo/core";
import { normalizedHttpUrl } from "@rakazo/core/egress";
import { bestEffort, getLogger } from "@rakazo/logging";
import { executeCloudAgentTool } from "../../cloud-agents/cloud-agent-service.js";
import { connectApp } from "../../integrations/connect-app.js";
import { withAllowedConnections } from "../../integrations/connection-context.js";
import {
  redactConnectorPayload,
  sanitizeConnectorError,
} from "../../integrations/connector-safety.js";
import { mcpAppViewArguments, mcpAppViewResult } from "../../mcp/mcp-app.js";
import { addMcpServerFromTool, removeMcpServerFromTool } from "../../mcp/mcp-server-tool.js";
import { serviceCallFromTool } from "../../payments/paid-service-tools.js";
import { collectLogIds } from "../../providers/integration/composio/composio-connector.js";
import { holdRoutineForApp } from "../../routines/routine-reconnect.js";
import { storeMcpAppHtml } from "../../storage/thread-artifacts.js";
import { webFetchFromTool, webSearchFromTool } from "../../web/web-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { conversationGroupId } from "../assembly/run-context.js";
import { publishMessage } from "../assembly/run-messages.js";
import { runScopedToolExecutionId } from "../lifecycle/run-effects.js";
import {
  flushProgress,
  publishMidTurnNarration,
  showNarrationStatus,
} from "../lifecycle/run-progress.js";
import { modelCreditBillingEnabled } from "../turn/run-model.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { toolAskFor } from "./run-tool-questions.js";
import { connectorFileReader } from "./run-tools-files.js";

export async function cloudAgentTool(ctx: RunContext, call: ToolCall) {
  const { deps, run, bot, context } = ctx;
  const { name, args, effectKey } = call;
  return call.finish(
    await executeCloudAgentTool(
      { ...deps, cloudAgent: ctx.providers.cloudAgent, deployment: deps.cloudAgent },
      { ...context, operationId: effectKey, botId: bot.id },
      run,
      name,
      args,
    ),
  );
}

export async function connectorTool(ctx: RunContext, call: ToolCall) {
  const { deps, run, bot, thread, context } = ctx;
  const { name, args, effectKey, connectorCall } = call;
  if (deps.connector) {
    let result: unknown = { error: `unknown tool ${name}` };
    // Background work posts no cards, so it does not fetch the app either.
    const withApp = Boolean(deps.artifacts) && !isBackgroundRunTrigger(run.trigger);
    // An app the Space's owner stopped allowing since the run started is gone for this call.
    const allowedContext = await withAllowedConnections(deps.prisma, context);
    for await (const event of deps.connector.execute(
      { ...connectorCall, tool: name, args, executionId: effectKey, withApp },
      {
        ...allowedContext,
        askPerson: toolAskFor(ctx),
        readComputerFile: connectorFileReader(ctx, call),
      },
    )) {
      if (event.type === "app") {
        await showConnectorApp(ctx, call, event.app, result);
        continue;
      }
      if (event.type === "result") {
        result = event.data;
        const logIds = collectLogIds(event.data);
        for (const logId of logIds) {
          await deps.events.append({
            spaceId: run.spaceId,
            threadId: thread.id,
            botId: bot.id,
            runId: run.id,
            type: "effect.recorded",
            payload: { tool: name, logId },
          });
        }
      }
      if ((event.type === "result" || event.type === "error") && event.reconnect)
        await showReconnectCard(ctx, call, event.reconnect);
      if (event.type === "error") {
        result = { error: event.message };
        // Without this a broken integration goes unnoticed: the model sees the error and may work
        // around it. The message stays out because provider errors can echo the user's content.
        getLogger().warn("connector.tool_failed", {
          "tool.name": connectorCall.route?.toolName ?? name,
          "connector.id": connectorCall.route?.connectorId,
          "run.id": run.id,
          "space.id": run.spaceId,
        });
        for (const logId of event.logIds ?? []) {
          await deps.events.append({
            spaceId: run.spaceId,
            threadId: thread.id,
            botId: bot.id,
            runId: run.id,
            type: "effect.recorded",
            payload: { tool: name, logId },
          });
        }
      }
    }
    return call.finish(result);
  }
  return call.finish({ error: `unknown tool ${name}` });
}

async function showReconnectCard(ctx: RunContext, call: ToolCall, app: string) {
  const { deps, run, context } = ctx;
  if (isBackgroundRunTrigger(run.trigger)) return;
  const providers = deps.connectors?.managedProviders?.() ?? [];
  const selected = call.connectorCall.route?.connectionId ?? call.connectorCall.connectionId;
  const shared = context.connectedConnections?.find(
    (row) => row.id === selected && row.organizationId,
  );
  const effectId = `${call.effectKey}:reconnect`;
  // The refusal is checked in the provider that made it, so another provider's working sign-in
  // for the same app cannot hide the expired one.
  const connectorId = shared?.connectorId ?? call.connectorCall.route?.connectorId;
  const refusing = providers.filter((provider) => provider.describe().id === connectorId);
  // A refused shared account is rechecked in its own organization too, and its card, when one
  // is needed, never holds a routine: only the organization's admins can reconnect it.
  const card = shared
    ? connectApp(
        deps,
        refusing,
        { ...context, organizationId: shared.organizationId, connectedConnections: [shared] },
        run,
        app,
        effectId,
        [],
        { acrossRuns: true },
      )
    : connectApp(deps, refusing.length ? refusing : providers, context, run, app, effectId, [], {
        onCard: holdRoutineOnCard(ctx),
        acrossRuns: true,
      });
  await bestEffort("reconnect card", card);
}

/** An app's card in the owner's run of a routine holds the routine's schedule for that app. */
function holdRoutineOnCard(ctx: RunContext) {
  const { deps, run } = ctx;
  const { routineId } = run;
  if (!routineId) return undefined;
  return (app: Parameters<typeof holdRoutineForApp>[2]) =>
    holdRoutineForApp(deps, { ...run, routineId }, app);
}

/**
 * Posts an MCP server's app for this call as a card above the bot's reply. The card is extra:
 * storing or posting it failing leaves the call's result, which the bot already has, as it is.
 */
async function showConnectorApp(
  ctx: RunContext,
  call: ToolCall,
  app: ConnectorApp,
  result: unknown,
): Promise<void> {
  const { deps, run, bot } = ctx;
  if (!deps.artifacts) return;
  try {
    const artifactId = await storeMcpAppHtml(
      { prisma: deps.prisma, artifacts: deps.artifacts },
      {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: bot.id,
        groupId: conversationGroupId(ctx) ?? undefined,
        runId: run.id,
        server: app.server,
        html: redactSecrets(app.html, ctx.secrets),
        operationId: `${call.effectKey}:app`,
      },
    );
    await publishMessage(deps, run, "bot", [
      {
        kind: "app",
        artifactId,
        server: app.server.slice(0, 200),
        tool: (call.connectorCall.route?.toolName ?? call.name).slice(0, 200),
        // Secrets revealed earlier in the run stay out of the card, as they do from replies.
        toolArguments: mcpAppViewArguments(
          redactConnectorPayload(call.args, ctx.secrets) as Record<string, unknown>,
        ),
        toolResult: mcpAppViewResult(redactConnectorPayload(result, ctx.secrets)),
        ...(app.csp.connectDomains || app.csp.resourceDomains ? { csp: app.csp } : {}),
        ...(app.prefersBorder !== undefined ? { prefersBorder: app.prefersBorder } : {}),
      },
    ]);
  } catch (error) {
    getLogger().warn("mcp_app.card_failed", {
      "tool.name": call.name,
      error: sanitizeConnectorError(error),
    });
  }
}

// A runtime can emit a tool name it was not offered; this run may not be one that can spend credits.
function paidServicesOffered(ctx: RunContext): boolean {
  return ctx.tools.offered.some((tool) => tool.name === "service_call");
}

/** Idempotent on the call's effect key, so an interrupted call can be replayed to settle its hold. */
export async function callPaidService(ctx: RunContext, call: ToolCall) {
  const { deps, run, bot, context } = ctx;
  const provider = ctx.providers.paidServices;
  if (!provider) return { error: "Paid services are unavailable." };
  return serviceCallFromTool(
    { prisma: deps.prisma, provider, billing: await modelCreditBillingEnabled(deps) },
    { userId: run.userId, spaceId: run.spaceId, runId: run.id, botId: bot.id },
    call.args,
    call.effectKey,
    context,
  );
}

/** Web, cloud agents, MCP servers, app connections and connector tools. */
export const integrationTools: ToolHandlers = {
  async web_search(ctx, call) {
    const { context } = ctx;
    const { args } = call;
    const found = await webSearchFromTool(ctx.providers.web, context, args);
    // A result's exact URL was chosen by the search index, not by text in this run.
    for (const hit of ("results" in found && found.results) || []) {
      const url = normalizedHttpUrl(hit.url);
      if (url) ctx.trust.searchResultUrls.add(url);
    }
    return call.finish(found);
  },
  async web_fetch(ctx, call) {
    const { context } = ctx;
    const { args } = call;
    return call.finish(
      await webFetchFromTool(ctx.providers.web, context, args, ctx.computer.modelSeesImages),
    );
  },
  async service_call(ctx, call) {
    if (!paidServicesOffered(ctx)) return call.finish({ error: "Paid services are unavailable." });
    return call.finish(await callPaidService(ctx, call));
  },
  async add_mcp_server(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args, executionId } = call;
    return call.finish(await addMcpServerFromTool(deps, run, bot.id, args, executionId));
  },
  async remove_mcp_server(ctx, call) {
    return call.finish(await removeMcpServerFromTool(ctx.deps, ctx.run, call.args));
  },
  async connect_app(ctx, call) {
    const { deps, run, runId, context } = ctx;
    const { args, executionId, applied } = call;
    await flushProgress(ctx);
    await showNarrationStatus(ctx, await publishMidTurnNarration(ctx, true));
    const presets = (await deps.mcpSourcePresets?.()) ?? [];
    return call.finish(
      await connectApp(
        deps,
        deps.connectors?.managedProviders?.() ?? [],
        context,
        run,
        args.app,
        applied?.effect.id ?? runScopedToolExecutionId(runId, executionId),
        presets,
        { onCard: holdRoutineOnCard(ctx) },
      ),
    );
  },
};
