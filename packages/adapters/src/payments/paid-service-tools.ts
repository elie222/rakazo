import { createHash } from "node:crypto";
import type {
  AdapterContext,
  AgentUsage,
  PaidService,
  PaidServiceCallResult,
  PaidServiceProvider,
} from "@autobots/adapter-kit";
import type { PrismaClient } from "@autobots/db";
import { recordUsage } from "@autobots/db";
import { getLogger } from "@autobots/logging";
import { z } from "zod";

/** Usage rows of these calls share this provider value; the model is the service id. */
const PAID_SERVICE_USAGE_PROVIDER = "services";
export const MAX_PAID_SERVICE_CALL_USD = 2;
const RESULT_MAX_CHARS = 50_000;
const BODY_MAX_CHARS = 20_000;
const QUERY_MAX_CHARS = 4_000;
export const PAID_SERVICE_SEARCH_LIMIT = 10;

const callArgs = z.object({
  service: z.string().trim().min(1).max(300),
  query: z
    .record(z.string().max(100), z.union([z.string().max(2_000), z.number(), z.boolean()]))
    .optional(),
  body: z.unknown().optional(),
  max_cost_usd: z.number().min(0.001).max(MAX_PAID_SERVICE_CALL_USD),
});

type Scope = { userId: string; spaceId: string; runId: string; botId: string };
type Deps = { prisma: PrismaClient; provider: PaidServiceProvider };

const roundUsd = (usd: number) => Math.round(usd * 1_000_000) / 1_000_000;
function shownService(service: PaidService) {
  return {
    id: service.id,
    name: service.name,
    description: service.description,
    price_usd: service.priceUsd === null ? null : roundUsd(service.priceUsd),
    ...(service.priceVaries ? { price_varies: true } : {}),
    params: service.params,
  };
}

/** The services a query finds that one call can afford, as the bot is shown them. */
export async function findPaidServices(
  provider: PaidServiceProvider,
  query: string,
  context: AdapterContext,
) {
  return affordable(await provider.search(query, context))
    .slice(0, PAID_SERVICE_SEARCH_LIMIT)
    .map(shownService);
}

/** One service by id, as the bot is shown it, or undefined when it cannot be called. */
export async function describePaidService(
  provider: PaidServiceProvider,
  serviceId: string,
  context: AdapterContext,
) {
  const service = await provider.describe(serviceId, context);
  return service && affordable([service]).length ? shownService(service) : undefined;
}

function affordable(services: PaidService[]) {
  return services.filter(
    (service) => service.priceUsd === null || service.priceUsd <= MAX_PAID_SERVICE_CALL_USD,
  );
}

function boundedResult(data: unknown) {
  const text = JSON.stringify(data) ?? "null";
  return text.length > RESULT_MAX_CHARS
    ? { result_truncated: true, result: text.slice(0, RESULT_MAX_CHARS) }
    : { result: data };
}

function refusal(result: Extract<PaidServiceCallResult, { outcome: "refused" }>, maxUsd: number) {
  if (result.reason === "over_max_cost")
    return {
      error: `This call would cost more than $${maxUsd}. Ask for fewer results, or raise max_cost_usd (at most $${MAX_PAID_SERVICE_CALL_USD}).`,
    };
  if (result.reason === "invalid_input")
    return { error: result.message ?? "The service refused this input. Check its params." };
  return { error: "This service is unavailable right now. Try another one." };
}

/** Run one paid service on the deployment's account, then record what it cost. */
export async function serviceCallFromTool(
  deps: Deps,
  scope: Scope,
  args: Record<string, unknown>,
  effectKey: string,
  context: AdapterContext,
) {
  const parsed = callArgs.safeParse(args);
  if (!parsed.success)
    return {
      error: `Pass service, max_cost_usd (at most ${MAX_PAID_SERVICE_CALL_USD}), then query and/or body as its params list them.`,
    };
  const { service: serviceId, query, body, max_cost_usd } = parsed.data;
  if (body !== undefined && (JSON.stringify(body)?.length ?? 0) > BODY_MAX_CHARS)
    return { error: "body is too large." };
  if (
    query &&
    new URLSearchParams(
      Object.entries(query).map(([key, value]) => [key, String(value)]),
    ).toString().length > QUERY_MAX_CHARS
  )
    return { error: "query is too large." };
  const service = await deps.provider.describe(serviceId, context).catch((error: unknown) => {
    context.signal.throwIfAborted();
    getLogger().warn("paid_services.describe_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  });
  if (service === undefined) return { error: "Service search is unavailable right now." };
  if (!service) return { error: "Unknown service. Use find_tool to find one." };

  const maxUsd = roundUsd(max_cost_usd);
  const key = createHash("sha256").update(effectKey).digest("hex");
  const callId = `service:${key}`;

  let result: PaidServiceCallResult;
  try {
    result = await deps.provider.call(
      service,
      { ...(query ? { query } : {}), ...(body !== undefined ? { body } : {}) },
      {
        idempotencyKey: key,
        customer: scope.spaceId,
        maxCostUsd: maxUsd,
      },
      context,
    );
  } catch (error) {
    getLogger().warn("paid_services.call_unfinished", {
      service: service.id,
      error: error instanceof Error ? error.message : String(error),
    });
    context.signal.throwIfAborted();
    return {
      error:
        "The call did not finish, and it may still be charged. Don't retry it automatically; tell the user.",
    };
  }

  // The agent agreed to at most maxUsd; a provider that settles above its ceiling is not passed on.
  const costUsd = result.outcome === "answered" ? Math.min(maxUsd, roundUsd(result.costUsd)) : 0;
  if (result.outcome === "answered") {
    const usage: AgentUsage = {
      providerRequestId: result.outcome === "answered" ? (result.providerCallId ?? null) : null,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd,
      costSource: "provider-reported",
      usageSource: result.outcome === "answered" ? "provider-reported" : "not-started",
    };
    try {
      await recordUsage(
        deps.prisma,
        {
          type: "usage",
          ...usage,
          provider: PAID_SERVICE_USAGE_PROVIDER,
          model: service.id,
          callId,
        },
        {
          spaceId: scope.spaceId,
          userId: scope.userId,
          botId: scope.botId,
          runId: scope.runId,
          operationId: callId,
        },
      );
    } catch (error) {
      getLogger().error("paid_services.usage_unrecorded", {
        service: service.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (result.outcome === "refused") return refusal(result, maxUsd);
  if (!result.ok)
    return {
      error: `The service answered ${result.status}.`,
      cost_usd: costUsd,
      ...boundedResult(result.data),
    };
  return { service: service.name, cost_usd: costUsd, ...boundedResult(result.data) };
}
