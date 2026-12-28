import type { AdapterContext } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  creditAccount,
  customerPriceUsd,
  reconcileCreditPurchase,
  reconcileWebSearchHold,
  reserveWebSearch,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KeylessHttpWebProvider } from "../providers/web/keyless-http/keyless-http-web.js";
import { webWithJsonSearch } from "./json-web-search.js";
import { webWithProviderFallbacks } from "./web-fetch-fallback.js";
import { webSearchWithCredits } from "./web-search-billing.js";

const context = { signal: new AbortController().signal } as AdapterContext;
const args = { query: "rakazo" };
const HIT = [{ url: "https://example.com/", title: "Example" }];

/** A JSON search API at `searchCostUsd` a search, answering with `status`. */
function searchApi(searchCostUsd: number | undefined, status = 200) {
  const fetch = vi.fn(
    async () => new Response(JSON.stringify(HIT), { status, headers: { "retry-after": "60" } }),
  );
  const direct = new KeylessHttpWebProvider();
  const provider = webWithJsonSearch(
    { id: searchCostUsd ? "paid" : "free", keyless: !searchCostUsd, searchCostUsd },
    direct,
    async () => async (_query, _max, request) =>
      (await request("https://search.example.test/")) as typeof HIT,
    { fetch },
  );
  return { provider, direct, fetch };
}

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
dbTests("web search billing", () => {
  let db: ReturnType<typeof createDb>, prisma: PrismaClient;
  const fixtures: Array<{ organizationId: string; userId: string }> = [];
  const deps = () => ({ prisma, billing: async () => true });
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
  });
  afterEach(async () => {
    for (const f of fixtures.splice(0)) {
      await prisma.organization.deleteMany({ where: { id: f.organizationId } });
      await prisma.user.deleteMany({ where: { id: f.userId } });
    }
  });
  afterAll(async () => {
    await db.prisma.$disconnect();
    await db.pool.end();
  });
  async function fixture(amountCents: number) {
    const id = `web-search-${process.pid}-${crypto.randomUUID()}`;
    const organizationId = `${id}-org`,
      userId = `${id}-user`,
      spaceId = `${id}-space`;
    fixtures.push({ organizationId, userId });
    await prisma.user.create({ data: { id: userId, name: "Search", email: `${id}@example.test` } });
    await prisma.organization.create({
      data: { id: organizationId, name: "Search", slug: organizationId, createdAt: new Date() },
    });
    await prisma.member.create({
      data: { id: `${id}-member`, organizationId, userId, role: "owner", createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Search" } });
    await creditAccount(prisma, organizationId);
    if (amountCents)
      await reconcileCreditPurchase(prisma, organizationId, { id: `${id}-purchase`, amountCents });
    const balance = async () => (await creditAccount(prisma, organizationId)).balanceMicros;
    const entries = () =>
      prisma.billingEntry.findMany({ where: { organizationId, kind: "web_search" } });
    return {
      organizationId,
      balance,
      entries,
      scope: { userId, spaceId, runId: `${id}-run`, botId: `${id}-bot` },
    };
  }

  it("charges a hosted search its provider price times the multiple, once across a replay", async () => {
    const f = await fixture(100);
    const { provider } = searchApi(0.000123);
    for (let attempt = 0; attempt < 2; attempt++)
      expect(
        await webSearchWithCredits(deps(), f.scope, provider, context, args, "effect-1"),
      ).toMatchObject({ results: [{ url: "https://example.com/" }] });
    const charged = BigInt(Math.round(customerPriceUsd("web_search", 0.000123) * 1_000_000));
    expect(await f.balance()).toBe(1_000_000n - charged);
    expect(await f.entries()).toMatchObject([
      {
        provider: "paid",
        botId: f.scope.botId,
        amountMicros: -charged,
        pending: false,
        reconciliationState: "complete",
      },
    ]);
  });

  it("returns the hold when the search fails or a free fallback answers it", async () => {
    const f = await fixture(100);
    const failing = searchApi(0.005, 500);
    expect(
      await webSearchWithCredits(deps(), f.scope, failing.provider, context, args, "effect-2"),
    ).toHaveProperty("error");

    const busy = searchApi(0.005, 429);
    const free = searchApi(undefined);
    const chain = webWithProviderFallbacks(
      [busy.provider, free.provider],
      [busy.direct],
      busy.direct,
    );
    expect(chain.describe().capabilities.searchCostUsd).toBe(0.005);
    expect(
      await webSearchWithCredits(deps(), f.scope, chain, context, args, "effect-3"),
    ).toMatchObject({ results: [{ url: "https://example.com/" }] });
    expect(free.fetch).toHaveBeenCalledOnce();
    expect(await f.balance()).toBe(1_000_000n);
    expect(await f.entries()).toMatchObject([
      { amountMicros: 0n, pending: false },
      { amountMicros: 0n, pending: false },
    ]);
  });

  it("never touches the ledger for a search the deployment does not pay for", async () => {
    const f = await fixture(0);
    const { provider } = searchApi(undefined);
    expect(
      await webSearchWithCredits(deps(), f.scope, provider, context, args, "effect-4"),
    ).toMatchObject({ results: [{ url: "https://example.com/" }] });
    expect(await f.entries()).toEqual([]);
  });

  it("refuses a hosted search the organization cannot fund, without sending it", async () => {
    const f = await fixture(0);
    const { provider, fetch } = searchApi(0.005);
    expect(
      await webSearchWithCredits(deps(), f.scope, provider, context, args, "effect-5"),
    ).toEqual({ error: "Not enough credits for web search. Add credits in Billing." });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("charges a hold its process never settled at the hold, once", async () => {
    const f = await fixture(100);
    const id = await reserveWebSearch(prisma, f.organizationId, "orphan", 0.000123, {
      ...f.scope,
      provider: "paid",
    });
    const charged = BigInt(Math.round(customerPriceUsd("web_search", 0.000123) * 1_000_000));
    await reconcileWebSearchHold(prisma, id);
    await reconcileWebSearchHold(prisma, id);
    expect(await f.balance()).toBe(1_000_000n - charged);
    expect(await f.entries()).toMatchObject([
      { amountMicros: -charged, pending: false, reconciliationState: "complete" },
    ]);
  });
});
