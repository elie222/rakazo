import type { AdapterContext, PaidServiceProvider } from "@autobots/adapter-kit";
import { recordUsage } from "@autobots/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findPaidServices, serviceCallFromTool } from "./paid-service-tools.js";
import { FakePaidServiceProvider } from "./paid-services-factory.js";

vi.mock("@autobots/db", () => ({ recordUsage: vi.fn() }));

const context = { signal: new AbortController().signal } as AdapterContext;
const scope = { userId: "user-1", spaceId: "space-1", runId: "run-1", botId: "bot-1" };
const prisma = {} as never;

beforeEach(() => {
  vi.resetAllMocks();
});

describe("paid service search", () => {
  it("shows prices at cost", async () => {
    const provider = new FakePaidServiceProvider();
    expect(await findPaidServices(provider, "email", context)).toEqual([
      expect.objectContaining({ id: "people.email", price_usd: 0.005 }),
    ]);
  });

  it("leaves out services whose price is over the per-call cap", async () => {
    const provider = new FakePaidServiceProvider();
    const [email] = await provider.search("email");
    vi.spyOn(provider, "search").mockResolvedValue([{ ...email!, priceUsd: 2.5 }]);
    expect(await findPaidServices(provider, "email", context)).toEqual([]);
  });

  it("fills its ten results from affordable services further down the list", async () => {
    const provider = new FakePaidServiceProvider();
    const [email] = await provider.search("email");
    const expensive = Array.from({ length: 10 }, (_, i) => ({
      ...email!,
      id: `pricey.${i}`,
      priceUsd: 5,
    }));
    vi.spyOn(provider, "search").mockResolvedValue([...expensive, email!]);
    expect(await findPaidServices(provider, "email", context)).toMatchObject([
      { id: "people.email" },
    ]);
  });
});

describe("service_call", () => {
  it("rejects an oversized query before calling the provider", async () => {
    const query = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`k${i}`, "x".repeat(2_000)]),
    );
    expect(
      await serviceCallFromTool(
        { prisma, provider: new FakePaidServiceProvider() },
        scope,
        { service: "people.email", query, max_cost_usd: 0.05 },
        "run-1:service_call:big",
        context,
      ),
    ).toEqual({ error: "query is too large." });
  });

  it("records the provider's charge as usage", async () => {
    const provider = new FakePaidServiceProvider();
    const result = await serviceCallFromTool(
      { prisma, provider },
      scope,
      {
        service: "people.email",
        query: { full_name: "Ada Example", domain: "example.test" },
        max_cost_usd: 0.05,
      },
      "run-1:service_call:abc",
      context,
    );
    expect(result).toMatchObject({ service: "Find a work email", cost_usd: 0.005 });
    const callId = vi.mocked(recordUsage).mock.calls[0]?.[1].callId;
    expect(callId).toMatch(/^service:[0-9a-f]{64}$/);
    expect(provider.calls[0]?.idempotencyKey).toBe(callId?.slice("service:".length));
    expect(recordUsage).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        type: "usage",
        provider: "services",
        model: "people.email",
        callId,
        costUsd: 0.005,
        totalTokens: 0,
      }),
      expect.objectContaining({ spaceId: "space-1", userId: "user-1", botId: "bot-1" }),
    );
  });

  it("passes the agent's ceiling to the provider", async () => {
    const call = vi.fn(async () => ({
      outcome: "answered" as const,
      ok: true,
      status: 200,
      data: {},
      costUsd: 0.5,
    }));
    const provider: PaidServiceProvider = new FakePaidServiceProvider();
    provider.call = call;
    await serviceCallFromTool(
      { prisma, provider },
      scope,
      { service: "maps.places", body: { q: "coffee" }, max_cost_usd: 1.2 },
      "key",
      context,
    );
    expect(call.mock.calls[0]).toEqual([
      expect.objectContaining({ id: "maps.places" }),
      { body: { q: "coffee" } },
      expect.objectContaining({ maxCostUsd: 1.2, customer: "space-1" }),
      context,
    ]);
  });

  it("never charges more than the ceiling the agent agreed to", async () => {
    const provider = new FakePaidServiceProvider();
    provider.call = vi.fn(async () => ({
      outcome: "answered" as const,
      ok: true,
      status: 200,
      data: {},
      costUsd: 5,
    }));
    const result = await serviceCallFromTool(
      { prisma, provider },
      scope,
      { service: "people.email", max_cost_usd: 0.1 },
      "key",
      context,
    );
    expect(result).toMatchObject({ cost_usd: 0.1 });
    expect(recordUsage).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ costUsd: 0.1 }),
      expect.anything(),
    );
  });

  it("records nothing for a refused call", async () => {
    const provider = new FakePaidServiceProvider();
    provider.call = vi.fn(async () => ({
      outcome: "refused" as const,
      reason: "unavailable" as const,
    }));
    const result = await serviceCallFromTool(
      { prisma, provider },
      scope,
      { service: "people.email", max_cost_usd: 0.05 },
      "key",
      context,
    );
    expect(result).toEqual({ error: "This service is unavailable right now. Try another one." });
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("records nothing when the call may still be charged", async () => {
    const provider = new FakePaidServiceProvider();
    provider.call = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    const result = await serviceCallFromTool(
      { prisma, provider },
      scope,
      { service: "people.email", max_cost_usd: 0.05 },
      "key",
      context,
    );
    expect(result).toMatchObject({ error: expect.stringContaining("may still be charged") });
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("refuses unknown services and bad arguments before calling the provider", async () => {
    const provider = new FakePaidServiceProvider();
    const deps = { prisma, provider };
    expect(
      await serviceCallFromTool(
        deps,
        scope,
        { service: "nope", max_cost_usd: 0.05 },
        "key",
        context,
      ),
    ).toMatchObject({ error: expect.stringContaining("Unknown service") });
    expect(
      await serviceCallFromTool(
        deps,
        scope,
        { service: "people.email", max_cost_usd: 50 },
        "key",
        context,
      ),
    ).toMatchObject({ error: expect.any(String) });
  });
});
