import { describe, expect, it, vi } from "vitest";
import { serializeModelSecret } from "../models/model-secret.js";
import {
  AntigravityPlanLimitsReader,
  parseAntigravityPlanLimits,
} from "./antigravity-plan-limits.js";
import { PlanLimitsReader, readMemberPlanLimits } from "./plan-limits.js";

const NOW = Date.parse("2026-12-14T14:35:00Z");

const agyUsagePayload = {
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.35489869117736816,
              reset_time: "2026-12-18T14:43:35Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.956211507320404,
              reset_time: "2026-12-14T15:25:56Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-19T11:37:51Z",
            },
            {
              id: "3p-5h",
              window: "5h",
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
};

describe("parseAntigravityPlanLimits", () => {
  it("parses each quota pool with session before weekly windows", () => {
    expect(parseAntigravityPlanLimits(agyUsagePayload)).toEqual([
      {
        slug: "gemini-models",
        label: "Gemini Models",
        windows: [
          { period: "session", usedPercent: 4.38, resetsAt: "2026-12-14T15:25:56.000Z" },
          { period: "week", usedPercent: 64.51, resetsAt: "2026-12-18T14:43:35.000Z" },
        ],
      },
      {
        slug: "claude-and-gpt-models",
        label: "Claude and GPT models",
        windows: [
          { period: "session", usedPercent: 0, resetsAt: null },
          { period: "week", usedPercent: 50, resetsAt: "2026-12-19T11:37:51.000Z" },
        ],
      },
    ]);
  });

  it("rejects failed or empty responses", () => {
    expect(() =>
      parseAntigravityPlanLimits({ status: "ERROR", command: { data: { groups: [] } } }),
    ).toThrow();
    expect(() =>
      parseAntigravityPlanLimits({ status: "SUCCESS", command: { data: { groups: [] } } }),
    ).toThrow();
  });
});

describe("AntigravityPlanLimitsReader", () => {
  it("caches readings for 60s, cools down manual refreshes for 15s, and marks stale on failure", async () => {
    let now = NOW;
    const groups = parseAntigravityPlanLimits(agyUsagePayload);
    const loader = vi
      .fn()
      .mockResolvedValueOnce(groups)
      .mockRejectedValueOnce(new Error("cli failed"))
      .mockResolvedValueOnce(groups);
    const reader = new AntigravityPlanLimitsReader(
      loader,
      () => now,
      () => true,
    );

    const first = await reader.readSnapshot("k");
    expect(first?.status).toBe("ok");
    expect(first?.groups).toHaveLength(2);
    expect(loader).toHaveBeenCalledTimes(1);

    now += 30_000;
    const cached = await reader.readSnapshot("k");
    expect(cached?.status).toBe("ok");
    expect(loader).toHaveBeenCalledTimes(1);

    // Explicit refresh after 15s bypasses the 60s cache; failure keeps last good reading as stale.
    const failed = await reader.readSnapshot("k", { refresh: true });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(failed?.status).toBe("stale");
    expect(failed?.groups).toHaveLength(2);

    // Within 15s failure cooldown, does not re-run CLI.
    now += 5_000;
    const cooling = await reader.readSnapshot("k", { refresh: true });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cooling?.status).toBe("stale");

    // After 15s cooldown, recovers to ok.
    now += 15_000;
    const recovered = await reader.readSnapshot("k", { refresh: true });
    expect(loader).toHaveBeenCalledTimes(3);
    expect(recovered?.status).toBe("ok");
  });

  it("returns null on ineligible hosts without running the CLI", async () => {
    const loader = vi.fn();
    const reader = new AntigravityPlanLimitsReader(
      loader,
      () => NOW,
      () => false,
    );
    expect(await reader.readSnapshot("k")).toBeNull();
    expect(loader).not.toHaveBeenCalled();
  });
});

describe("readMemberPlanLimits with antigravity-cli", () => {
  it("expands quota pools into separate cards and refreshes both when either card refreshes", async () => {
    let now = NOW;
    const groups = parseAntigravityPlanLimits(agyUsagePayload);
    const loader = vi.fn(async () => groups);
    const rows = [
      {
        id: "c-agy",
        provider: "antigravity-cli",
        label: "Gemini (Antigravity CLI)",
        secretId: "s-agy",
      },
    ];
    const secretText = serializeModelSecret({ kind: "cli", enabledModelIds: ["gemini-4-neon"] });
    const prisma = {
      userModelCredential: { findMany: vi.fn(async () => rows) },
      secret: { findMany: vi.fn(async () => [{ id: "s-agy", ciphertext: "cipher" }]) },
    };
    const reader = new PlanLimitsReader(vi.fn() as never, () => now, loader);

    const plans = await readMemberPlanLimits(
      prisma as never,
      { load: async () => secretText },
      "u1",
      reader,
      vi.fn(),
    );
    expect(plans).toEqual([
      {
        credentialId: "c-agy:gemini-models",
        name: "Antigravity",
        label: "Gemini Models",
        status: "ok",
        fetchedAt: new Date(NOW).toISOString(),
        windows: groups[0]!.windows,
      },
      {
        credentialId: "c-agy:claude-and-gpt-models",
        name: "Antigravity",
        label: "Claude and GPT models",
        status: "ok",
        fetchedAt: new Date(NOW).toISOString(),
        windows: groups[1]!.windows,
      },
    ]);
    expect(loader).toHaveBeenCalledTimes(1);

    // Refreshing via one pool card synthetic credentialId refreshes the shared CLI reader.
    now += 20_000;
    await readMemberPlanLimits(
      prisma as never,
      { load: async () => secretText },
      "u1",
      reader,
      vi.fn(),
      { refresh: true, credentialId: "c-agy:gemini-models" },
    );
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("reports unavailable card when CLI fails and includeUnavailable is true", async () => {
    const loader = vi.fn(async () => {
      throw new Error("boom");
    });
    const rows = [
      {
        id: "c-agy",
        provider: "antigravity-cli",
        label: "Gemini (Antigravity CLI)",
        secretId: "s-agy",
      },
    ];
    const secretText = serializeModelSecret({ kind: "cli" });
    const prisma = {
      userModelCredential: { findMany: vi.fn(async () => rows) },
      secret: { findMany: vi.fn(async () => [{ id: "s-agy", ciphertext: "cipher" }]) },
    };
    const reader = new PlanLimitsReader(vi.fn() as never, () => NOW, loader);

    expect(
      await readMemberPlanLimits(
        prisma as never,
        { load: async () => secretText },
        "u1",
        reader,
        vi.fn(),
      ),
    ).toEqual([]);

    expect(
      await readMemberPlanLimits(
        prisma as never,
        { load: async () => secretText },
        "u1",
        reader,
        vi.fn(),
        { includeUnavailable: true },
      ),
    ).toEqual([
      {
        credentialId: "c-agy",
        name: "Antigravity",
        label: "Gemini (Antigravity CLI)",
        status: "unavailable",
        fetchedAt: null,
        windows: [],
      },
    ]);
  });
});
