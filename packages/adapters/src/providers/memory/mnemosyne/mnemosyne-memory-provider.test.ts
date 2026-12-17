import { createHash } from "node:crypto";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  forgetMnemosyne,
  probeMnemosyne,
  recallMnemosyne,
  rememberMnemosyne,
} from "./mnemosyne-client.js";
import { mnemosyneMemory } from "./mnemosyne-memory.js";
import {
  createMnemosyneProvider,
  MnemosyneMemoryProvider,
  mnemosyneBank,
  prepareMnemosyneConnection,
} from "./mnemosyne-memory-provider.js";

const context: AdapterContext = {
  operationId: "op-1",
  traceId: "trace-1",
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  signal: new AbortController().signal,
};

const BOT = "rakazo-bot-bot-1";
const SPACE = "rakazo-space-space-1";

const probe = vi.fn<typeof probeMnemosyne>();
const recall = vi.fn<typeof recallMnemosyne>();
const remember = vi.fn<typeof rememberMnemosyne>();
const forget = vi.fn<typeof forgetMnemosyne>();
const client = { probe, recall, remember, forget };

afterEach(() => {
  vi.clearAllMocks();
});

function provider(recallBanks: string[] = []) {
  return new MnemosyneMemoryProvider(
    {
      endpoint: "http://127.0.0.1:8080/mcp",
      token: "mnemosyne-test-token",
      recallBanks,
    },
    client,
  );
}

/** What recall asked, as [bank, query] pairs. */
const asked = () => recall.mock.calls.map((call) => [call[2], call[1]]);

const hit = (id: string, content: string, score: number) => ({ id, content, score });

describe("Mnemosyne banks", () => {
  it("names a bank per bot and per Space, hashing what a bank name cannot hold", () => {
    expect(mnemosyneBank("bot", "bot-1")).toBe(BOT);
    expect(mnemosyneBank("space", "space-1")).toBe(SPACE);
    const odd = "a/b c";
    expect(mnemosyneBank("bot", odd)).toBe(
      `rakazo-bot-${createHash("sha256").update(odd).digest("hex")}`,
    );
  });
});

describe("Mnemosyne recall", () => {
  it("reads only the bot's own bank when isolated", async () => {
    recall.mockResolvedValue({ ok: true, value: [hit("m1", "Likes tea", 0.9)] });
    const result = await provider().recall(
      { query: "tea", scope: "isolated", botId: "bot-1", limit: 5 },
      context,
    );
    expect(result).toEqual({
      ok: true,
      value: [{ memory: "Likes tea", score: 0.9, id: "m1", provenance: "mnemosyne", entity: BOT }],
    });
    expect(asked()).toEqual([[BOT, "tea"]]);
  });

  it("reads the Space's bank and the bot's own when shared, one copy of a repeated fact", async () => {
    recall.mockImplementation(async (_config, _query, bank) => ({
      ok: true,
      value:
        bank === SPACE
          ? [hit("s1", "Team uses UTC", 0.7), hit("s2", "Space only", 0.4)]
          : [hit("b1", "Team uses UTC", 0.9)],
    }));
    const result = await provider().recall(
      { query: "q", scope: "shared", botId: "bot-1", limit: 2 },
      context,
    );
    expect(asked().map(([bank]) => bank)).toEqual([SPACE, BOT]);
    expect(result.ok && result.value.map((item) => item.id)).toEqual(["b1", "s2"]);
  });

  it("reads the extra banks only on an explicit read, marked as outside memory", async () => {
    recall.mockImplementation(async (_config, _query, bank) => ({
      ok: true,
      value: bank === "team" ? [hit("t1", "Office is in Lima", 0.8)] : [],
    }));
    const request = { query: "office", scope: "isolated", botId: "bot-1", limit: 5 } as const;
    const automatic = await provider(["team"]).recall(
      { ...request, includeExternal: false },
      context,
    );
    expect(automatic).toEqual({ ok: true, value: [] });
    expect(asked().map(([bank]) => bank)).toEqual([BOT]);

    recall.mockClear();
    const explicit = await provider(["team"]).recall(
      { ...request, includeExternal: true },
      context,
    );
    expect(asked().map(([bank]) => bank)).toEqual([BOT, "team"]);
    expect(explicit).toEqual({
      ok: true,
      value: [
        {
          memory: "Office is in Lima",
          score: 0.8,
          id: "t1",
          provenance: "mnemosyne",
          entity: "team",
          external: true,
        },
      ],
    });
  });

  it("answers a blank query without calling the server", async () => {
    const result = await provider().recall(
      { query: "  ", scope: "shared", botId: "bot-1", limit: 5 },
      context,
    );
    expect(result).toEqual({ ok: true, value: [] });
    expect(recall).not.toHaveBeenCalled();
  });

  it("still recalls when one bank fails, and fails when all do", async () => {
    recall.mockImplementation(async (_config, _query, bank) =>
      bank === BOT
        ? { ok: false, error: "Mnemosyne recall failed: down" }
        : { ok: true, value: [hit("s1", "Shared fact", 0.5)] },
    );
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const partial = await provider().recall(
      { query: "q", scope: "shared", botId: "bot-1", limit: 5 },
      context,
    );
    installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    expect(partial.ok && partial.value.map((item) => item.id)).toEqual(["s1"]);
    expect(sink.events.map((event) => event.level)).toEqual(["warn"]);

    recall.mockResolvedValue({ ok: false, error: "Mnemosyne recall failed: down" });
    const failed = await provider().recall(
      { query: "q", scope: "shared", botId: "bot-1", limit: 5 },
      context,
    );
    expect(failed).toEqual({ ok: false, error: expect.stringContaining("down") });
  });

  it("fails when the bot's own bank fails and an extra bank has nothing", async () => {
    recall.mockImplementation(async (_config, _query, bank) =>
      bank === BOT
        ? { ok: false, error: "Mnemosyne recall failed: down" }
        : { ok: true, value: [] },
    );
    const result = await provider(["team"]).recall(
      { query: "q", scope: "isolated", botId: "bot-1", limit: 5 },
      context,
    );
    expect(result).toEqual({ ok: false, error: expect.stringContaining("down") });
  });

  it("keeps the bot's own copy of a repeated fact so it can still be forgotten", async () => {
    recall.mockImplementation(async (_config, _query, bank) => ({
      ok: true,
      value: [bank === BOT ? hit("own-1", "Likes tea", 0.5) : hit("ext-1", "Likes tea", 0.9)],
    }));
    const recalled = await provider(["team"]).recall(
      { query: "tea", scope: "isolated", botId: "bot-1", limit: 5 },
      context,
    );
    expect(recalled.ok && recalled.value).toEqual([
      { memory: "Likes tea", score: 0.5, id: "own-1", provenance: "mnemosyne", entity: BOT },
    ]);
    forget.mockResolvedValue({ ok: true, value: { deleted: true } });
    const [item] = recalled.ok ? recalled.value : [];
    await provider(["team"]).forget(
      { id: item!.id!, entity: item!.entity, scope: "isolated", botId: "bot-1" },
      context,
    );
    expect(forget.mock.calls.map((call) => [call[1], call[2]])).toEqual([["own-1", BOT]]);
  });
});

describe("Mnemosyne save and forget", () => {
  it("saves to the bot's bank, or to the Space's when shared", async () => {
    remember.mockResolvedValue({ ok: true, value: undefined });
    const source = { kind: "durable" } as const;
    await provider().save({ content: "A", scope: "isolated", botId: "bot-1", source }, context);
    await provider().save({ content: "B", scope: "shared", botId: "bot-1", source }, context);
    expect(remember.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ["A", BOT],
      ["B", SPACE],
    ]);
  });

  it("keeps compaction summaries in Rakazo", async () => {
    const saved = await provider().save(
      {
        content: "Summary",
        scope: "isolated",
        botId: "bot-1",
        source: { kind: "history", generation: 1 },
      },
      context,
    );
    const purged = await provider().purgeHistory(
      { botId: "bot-1", threadId: "t", generations: [1] },
      context,
    );
    expect([saved, purged]).toEqual([
      { ok: true, value: undefined },
      { ok: true, value: undefined },
    ]);
    expect(remember).not.toHaveBeenCalled();
  });

  it("forgets only inside the banks the bot writes to", async () => {
    forget.mockImplementation(async (_config, _id, bank) => ({
      ok: true,
      value: { deleted: bank === SPACE },
    }));
    const request = { id: "m1", scope: "shared", botId: "bot-1" } as const;
    const done = await provider(["team"]).forget(request, context);
    expect(done).toEqual({ ok: true, value: { id: "m1", expired: true, reason: null } });
    expect(forget.mock.calls.map((call) => call[2])).toEqual([SPACE]);

    forget.mockClear();
    await provider().forget({ ...request, scope: "isolated" }, context);
    expect(forget.mock.calls.map((call) => call[2])).toEqual([BOT]);
  });

  it("refuses a memory from another bot, another Space or a read-only bank", async () => {
    for (const entity of ["rakazo-bot-bot-2", "rakazo-space-space-2", "team"]) {
      const result = await provider(["team"]).forget(
        { id: "m1", scope: "shared", botId: "bot-1", entity },
        context,
      );
      expect(result.ok).toBe(false);
    }
    expect(forget).not.toHaveBeenCalled();
  });

  it("reports a failed delete instead of a done one", async () => {
    forget.mockResolvedValue({ ok: false, error: "Mnemosyne forget failed: down" });
    const result = await provider().forget(
      { id: "m1", scope: "isolated", botId: "bot-1" },
      context,
    );
    expect(result).toEqual({ ok: false, error: expect.stringContaining("down") });
  });
});

describe("Mnemosyne connection", () => {
  it("probes the server and keeps the token out of the saved settings", async () => {
    probe.mockResolvedValue({ ok: true, value: undefined });
    const prepared = await prepareMnemosyneConnection(
      { endpoint: "https://127.0.0.1:8080", recallBanks: "team, docs" },
      { token: "mnemosyne-test-token" },
      undefined,
      undefined,
      client,
    );
    expect(prepared).toEqual({
      settings: {
        endpoint: "https://127.0.0.1:8080/mcp",
        endpointTrust: "private",
        recallBanks: "team,docs",
      },
      credentials: { token: "mnemosyne-test-token" },
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("works without a token for a server that needs none", async () => {
    probe.mockResolvedValue({ ok: true, value: undefined });
    const prepared = await prepareMnemosyneConnection(
      { endpoint: "http://127.0.0.1:8080" },
      {},
      undefined,
      undefined,
      client,
    );
    expect(prepared.credentials).toEqual({});
  });

  it("refuses a private server the operator has not approved, before any request", async () => {
    await expect(
      prepareMnemosyneConnection(
        { endpoint: "https://192.168.1.20" },
        { token: "mnemosyne-test-token" },
        undefined,
        { allowPrivateEndpoint: false },
      ),
    ).rejects.toThrow();
    expect(probe).not.toHaveBeenCalled();
  });

  it("reports an unreachable or incomplete server", async () => {
    probe.mockResolvedValue({ ok: false, error: "Mnemosyne is unreachable: refused" });
    await expect(
      prepareMnemosyneConnection(
        { endpoint: "http://127.0.0.1:8080" },
        {},
        undefined,
        undefined,
        client,
      ),
    ).rejects.toThrow("unreachable");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("rejects extra banks that Rakazo owns or cannot name", () => {
    for (const recallBanks of ["rakazo-bot-x", "RAKAZO-space-x", "a b", "a/b"]) {
      expect(() =>
        createMnemosyneProvider({ endpoint: "http://127.0.0.1:8080/mcp", recallBanks }, {}),
      ).toThrow();
    }
  });

  it("ties the saved key to the server and the banks it can read", () => {
    const target = (settings: Record<string, string>) => mnemosyneMemory.credentialTarget(settings);
    const base = { endpoint: "https://mem.example.com/mcp" };
    expect(target({ ...base, recallBanks: "b,a" })).toBe(target({ ...base, recallBanks: "a, b" }));
    expect(target(base)).not.toBe(target({ ...base, recallBanks: "a" }));
    expect(target(base)).not.toBe(target({ endpoint: "https://other.example.com/mcp" }));
  });
});
