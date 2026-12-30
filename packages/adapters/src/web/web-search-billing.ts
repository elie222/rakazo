import { createHash } from "node:crypto";
import type { AdapterContext, WebSearchProvider } from "@rakazo/adapter-kit";
import {
  BillingKindLimitError,
  MODEL_CREDIT_CAP_REACHED_ERROR,
  MODEL_CREDITS_EXHAUSTED_ERROR,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  billingConfiguration,
  organizationForMember,
  reserveWebSearch,
  settleWebSearch,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { webSearchFromTool } from "./web-tools.js";

const CREDITS_REFUSAL = "Not enough credits for web search. Add credits in Billing.";

/**
 * Runs the `web_search` tool. A search the deployment pays for holds its price from the
 * organization's credits first, then settles at what the provider charged, or returns the hold
 * when the search failed or a free fallback answered. Free providers never touch the ledger.
 */
export async function webSearchWithCredits(
  deps: { prisma: PrismaClient; billing: () => Promise<boolean> },
  scope: { userId: string; spaceId: string; runId: string; botId: string },
  search: WebSearchProvider,
  context: AdapterContext,
  args: Record<string, unknown>,
  effectKey: string,
) {
  const { id: provider, capabilities } = search.describe();
  const cost = capabilities.searchCostUsd;
  if (
    !cost ||
    !billingConfiguration() ||
    !String(args.query ?? "").trim() ||
    !(await deps.billing())
  )
    return webSearchFromTool(search, context, args);
  const membership = await organizationForMember(deps.prisma, scope);
  if (!membership) return { error: "Credits are unavailable for this space." };
  const key = createHash("sha256").update(effectKey).digest("hex");
  try {
    await reserveWebSearch(deps.prisma, membership.organizationId, key, cost, {
      ...scope,
      provider,
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (
      !(error instanceof BillingKindLimitError) &&
      error.message !== MODEL_CREDITS_EXHAUSTED_ERROR &&
      error.message !== MODEL_CREDIT_CAP_REACHED_ERROR
    )
      throw error;
    if (search.searchFree)
      return webSearchFromTool({ search: search.searchFree.bind(search) }, context, args);
    return {
      error: error.message === MODEL_CREDITS_EXHAUSTED_ERROR ? CREDITS_REFUSAL : error.message,
    };
  }
  let charged = 0;
  const result = await webSearchFromTool(search, context, args, (usd) => {
    charged += usd;
  });
  try {
    await settleWebSearch(deps.prisma, key, charged);
  } catch (error) {
    // The reconciler settles the hold.
    getLogger().error("web_search.settle_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}
