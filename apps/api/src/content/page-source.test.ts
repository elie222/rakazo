import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { ConnectorRegistry, InstalledConnectorProvider, McpConnector } from "@rakazo/adapters";
import type { PageLiveBinding } from "@rakazo/contracts";
import { PAGE_LIVE_RESULT_MAX_BYTES, PAGE_SOURCE_ERROR_CODES } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import { ClientError } from "@rakazo/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  createPageSourceReader,
  followPageSource,
  pageSourceTickSeconds,
  storedPageBinding,
} from "./page-source.js";

const ALICE = { userId: "alice", spaceId: "space-1" };
const BOB = { userId: "bob", spaceId: "space-1" };
const INPUT = { pageId: "page-1", version: 3, sourceId: "sales" };

const READ_TOOL: ConnectorTool = {
  name: "stripe_list_charges",
  description: "List charges",
  inputSchema: {},
  readOnly: true,
  route: { connectorId: "composio", toolName: "STRIPE_LIST_CHARGES" },
} as ConnectorTool;

type Setup = {
  binding?: PageLiveBinding | null | Error;
  tools?: ConnectorTool[];
  /** Connected accounts by viewer. */
  accounts?: Record<string, string[]>;
  rules?: { effect: string; matchKind: string; matchValue: string }[];
  execute?: (call: ConnectorCall, ctx: AdapterContext) => AsyncIterable<ConnectorEvent>;
  options?: { timeoutMs?: number; perMinute?: number };
};

function setup(config: Setup = {}) {
  const executed: { call: ConnectorCall; ctx: AdapterContext }[] = [];
  const connector = {
    describe: () => ({ id: "fake", contractVersion: "1", adapterVersion: "1", capabilities: {} }),
    discoverTools: vi.fn(async (ctx: AdapterContext) =>
      ctx.connectedConnections?.length ? (config.tools ?? [READ_TOOL]) : [],
    ),
    resolveCall: vi.fn(async () => undefined),
    execute(call: ConnectorCall, ctx: AdapterContext) {
      executed.push({ call, ctx });
      if (config.execute) return config.execute(call, ctx);
      const accounts = ctx.connectedConnections?.map((row) => row.displayName) ?? [];
      return (async function* (): AsyncIterable<ConnectorEvent> {
        yield { type: "result", data: { accounts, args: call.args } } as ConnectorEvent;
      })();
    },
  };
  const binding = vi.fn(async () => {
    const stored =
      config.binding === undefined
        ? { tool: "stripe_list_charges", args: { limit: 5 } }
        : config.binding;
    if (stored instanceof Error) throw stored;
    return stored;
  });
  const accounts = config.accounts ?? { alice: ["Alice's Stripe"], bob: ["Bob's Stripe"] };
  const context = vi.fn(async (actor: { userId: string }) => ({
    connectedConnections: (accounts[actor.userId] ?? []).map((name, index) => ({
      id: `${actor.userId}-${index}`,
      connectorId: "composio",
      externalId: "stripe",
      displayName: name,
    })),
  }));
  const rules = vi.fn(async (_viewer: unknown) => (config.rules ?? []) as ActionApprovalRule[]);
  const read = createPageSourceReader(
    { connector: connector as never, binding, context, rules },
    config.options,
  );
  return { read, executed, connector, binding, context, rules };
}

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ClientError);
  return error as ClientError;
}

describe("reading a live source", () => {
  it("runs with each viewer's own connected accounts, so two viewers get different data", async () => {
    const { read, executed } = setup();
    const a = await read(ALICE, INPUT);
    const b = await read(BOB, INPUT);
    expect((a.value as { accounts: string[] }).accounts).toEqual(["Alice's Stripe"]);
    expect((b.value as { accounts: string[] }).accounts).toEqual(["Bob's Stripe"]);
    expect(executed.map((run) => run.ctx.userId)).toEqual(["alice", "bob"]);
    expect(executed.every((run) => run.ctx.botId === undefined)).toBe(true);
    expect(executed[1]!.ctx.connectedConnections?.map((row) => row.id)).toEqual(["bob-0"]);
    expect(a.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("refreshes a live source bound to an installed tool, also one of many or named like a built-in", async () => {
    const makeInstall = (extraCount: number) => ({
      id: "fastmail-1",
      name: "Fastmail",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: [
          {
            id: "read_email",
            method: "GET",
            path: "/messages",
            inputSchema: { type: "object" },
            readOnly: true,
          },
          ...Array.from({ length: extraCount }, (_, index) => ({
            id: `extra_${index}`,
            method: "GET",
            path: `/extra/${index}`,
            inputSchema: { type: "object" },
            readOnly: true,
          })),
        ],
      },
    });
    for (const [tool, extraCount] of [
      ["installed__fastmail-1__read_email", 0],
      ["installed__fastmail-1__read_email", 20],
      ["extra_0", 20],
    ] as const) {
      const install = makeInstall(extraCount);
      const fetch = vi.fn(async () => Response.json({ unread: 3 }));
      const connector = new InstalledConnectorProvider(
        {
          spacePolicy: { findUnique: async () => null },
          space: {
            findUniqueOrThrow: async () => ({
              organization: { allowPersonalMcp: true, allowCustomApis: true },
            }),
          },
          capabilityInstall: {
            findMany: vi.fn().mockResolvedValue([install]),
            findFirst: vi.fn().mockResolvedValue(install),
          },
        } as never,
        {} as never,
        { fetch },
      );
      const read = createPageSourceReader({
        connector: connector as never,
        binding: vi.fn(async () => ({ tool, args: {} })),
        context: vi.fn(async () => ({ connectedConnections: [] })),
        rules: vi.fn(async () => []),
      });
      const result = await read(ALICE, INPUT);
      expect(result.value).toEqual({ status: 200, data: { unread: 3 } });
    }
  });

  it("answers not_connected, without running anything, for a viewer with no connected app", async () => {
    const { read, executed } = setup({ accounts: { alice: ["Alice's Stripe"], bob: [] } });
    const error = await refusal(read(BOB, INPUT));
    expect(error.code).toBe(PAGE_SOURCE_ERROR_CODES.not_connected);
    expect(executed).toEqual([]);
  });

  it("answers not_connected when the viewer's apps do not offer the tool", async () => {
    const { read, executed } = setup({ tools: [] });
    expect((await refusal(read(ALICE, INPUT))).code).toBe(PAGE_SOURCE_ERROR_CODES.not_connected);
    expect(executed).toEqual([]);
  });

  it("never falls back to another account when the viewer has none", async () => {
    const { read, executed } = setup({ accounts: { alice: ["Alice's Stripe"] } });
    await refusal(read(BOB, INPUT));
    expect(
      executed.some((run) =>
        run.ctx.connectedConnections?.some((row) => row.id.startsWith("alice")),
      ),
    ).toBe(false);
  });

  it("answers forbidden, without running anything, when the viewer cannot read the page or source", async () => {
    for (const binding of [new IsolationError(), null] as const) {
      const { read, executed, context } = setup({ binding });
      expect((await refusal(read(ALICE, INPUT))).code).toBe(PAGE_SOURCE_ERROR_CODES.forbidden);
      expect(executed).toEqual([]);
      expect(context).not.toHaveBeenCalled();
    }
  });

  it("takes the tool and arguments from the stored page, never from the request", async () => {
    const { read, executed, binding } = setup();
    await read(ALICE, {
      ...INPUT,
      tool: "stripe_delete_customer",
      args: { id: "cus_1" },
    } as never);
    expect(executed).toHaveLength(1);
    expect(executed[0]!.call.tool).toBe("stripe_list_charges");
    expect(executed[0]!.call.args).toEqual({ limit: 5 });
    expect(binding).toHaveBeenCalledWith(ALICE, INPUT);
  });

  it("refuses a tool that can change data, however the page names it", async () => {
    const writes: ConnectorTool[] = [
      { ...READ_TOOL, name: "stripe_create_refund", readOnly: false },
      { ...READ_TOOL, readOnly: undefined },
      { ...READ_TOOL, readOnly: true, explicitApproval: true },
      { ...READ_TOOL, readOnly: true, batch: true },
    ] as ConnectorTool[];
    for (const tool of writes) {
      const { read, executed } = setup({ tools: [tool], binding: { tool: tool.name } });
      expect((await refusal(read(ALICE, INPUT))).code).toBe(PAGE_SOURCE_ERROR_CODES.forbidden);
      expect(executed).toEqual([]);
    }
  });

  it("applies the viewer's own approval rules", async () => {
    const { read, executed, rules } = setup({
      rules: [{ effect: "deny", matchKind: "tool", matchValue: "stripe_list_charges" }],
    });
    expect((await refusal(read(ALICE, INPUT))).code).toBe(PAGE_SOURCE_ERROR_CODES.forbidden);
    expect(rules).toHaveBeenCalledWith(ALICE);
    expect(executed).toEqual([]);
  });

  it("refuses a result over the size cap", async () => {
    const { read } = setup({
      execute: () =>
        (async function* (): AsyncIterable<ConnectorEvent> {
          yield {
            type: "result",
            data: { blob: "x".repeat(PAGE_LIVE_RESULT_MAX_BYTES) },
          } as ConnectorEvent;
        })(),
    });
    expect((await refusal(read(ALICE, INPUT))).code).toBe(PAGE_SOURCE_ERROR_CODES.too_large);
  });

  it("gives up on a tool that never answers", async () => {
    const { read } = setup({
      options: { timeoutMs: 20 },
      execute: () =>
        (async function* (): AsyncIterable<ConnectorEvent> {
          await new Promise(() => {});
        })(),
    });
    expect((await refusal(read(ALICE, INPUT))).code).toBe(PAGE_SOURCE_ERROR_CODES.failed);
  });

  it("limits each viewer's reads, without limiting another viewer", async () => {
    const { read } = setup({ options: { perMinute: 2 } });
    await read(ALICE, INPUT);
    await read(ALICE, INPUT);
    expect((await refusal(read(ALICE, INPUT))).code).toBe(PAGE_SOURCE_ERROR_CODES.rate_limited);
    await expect(read(BOB, INPUT)).resolves.toMatchObject({ value: expect.anything() });
  });

  it("shares one run between a viewer's identical concurrent reads, and never across viewers or versions", async () => {
    const gate = deferred();
    const release = gate.resolve;
    const { read, executed } = setup({
      execute: (_call, ctx) =>
        (async function* (): AsyncIterable<ConnectorEvent> {
          await gate.promise;
          yield { type: "result", data: { for: ctx.userId } } as ConnectorEvent;
        })(),
    });
    const first = read(ALICE, INPUT);
    const again = read(ALICE, INPUT);
    const other = read(BOB, INPUT);
    const elsewhere = read(ALICE, { ...INPUT, version: 2 });
    const space = read({ ...ALICE, spaceId: "space-2" }, INPUT);
    await vi.waitFor(() => expect(executed.length).toBe(4));
    release();
    const [a1, a2, b, v2, s2] = await Promise.all([first, again, other, elsewhere, space]);
    expect(a1).toBe(a2);
    expect(b.value).toEqual({ for: "bob" });
    expect(a1.value).toEqual({ for: "alice" });
    expect(v2.value).toEqual({ for: "alice" });
    expect(s2.value).toEqual({ for: "alice" });
    expect(executed).toHaveLength(4);
    // A finished read is not remembered: the next one runs again.
    release();
    await read(ALICE, INPUT);
    expect(executed).toHaveLength(5);
  });

  it("does not leak account details from a failing tool", async () => {
    const { read } = setup({
      execute: () => {
        throw new Error("401 for bob@example.com on acct_123 token sk_live_abc");
      },
    });
    const error = await refusal(read(ALICE, INPUT));
    expect(error.code).toBe(PAGE_SOURCE_ERROR_CODES.failed);
    expect(error.message).not.toMatch(/bob|acct_|sk_live|401/);
    const failed = setup({
      execute: () =>
        (async function* (): AsyncIterable<ConnectorEvent> {
          yield {
            type: "result",
            data: { isError: true, error: "no access to acct_999" },
          } as ConnectorEvent;
        })(),
    });
    const second = await refusal(failed.read(ALICE, INPUT));
    expect(second.message).not.toMatch(/acct_/);
  });
});

describe("the stored binding", () => {
  const source = (live: unknown) =>
    `/* page-sources\n${JSON.stringify({ sales: { snapshot: 1, live }, plain: { snapshot: 2 } })}\n*/\nexport default 1;`;

  function fakePrisma(options: { page?: unknown; source?: string | null }) {
    const writes = vi.fn();
    const page =
      options.page === undefined
        ? {
            id: "page-1",
            userId: "alice",
            spaceId: "space-1",
            bot: { id: "bot-1" },
            visibility: "private",
            currentVersion: 3,
            grants: [],
          }
        : options.page;
    const tx = {
      page: { findFirst: vi.fn(async () => page) },
      spaceMember: { findUnique: vi.fn(async () => ({ id: "member-owner" })) },
      pageVersion: {
        findUnique: vi.fn(async () =>
          options.source === null
            ? null
            : {
                source: options.source ?? source({ tool: "t", args: { a: 1 }, refreshSeconds: 60 }),
              },
        ),
        create: writes,
        update: writes,
        updateMany: writes,
        upsert: writes,
        delete: writes,
      },
    };
    return {
      tx,
      writes,
      prisma: { $transaction: async (work: (tx: unknown) => unknown) => work(tx) } as never,
    };
  }

  it("reads the live declaration of the version from the stored source, and writes nothing", async () => {
    const { prisma, tx, writes } = fakePrisma({});
    await expect(storedPageBinding(prisma)(ALICE, INPUT)).resolves.toEqual({
      tool: "t",
      args: { a: 1 },
      refreshSeconds: 60,
    });
    expect(tx.pageVersion.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { pageId_version: { pageId: "page-1", version: 3 } } }),
    );
    expect(writes).not.toHaveBeenCalled();
  });

  it("finds nothing for a source that declares no live binding, or none by that name", async () => {
    const { prisma } = fakePrisma({});
    const read = storedPageBinding(prisma);
    expect(await read(ALICE, { ...INPUT, sourceId: "plain" })).toBeNull();
    expect(await read(ALICE, { ...INPUT, sourceId: "missing" })).toBeNull();
    for (const sourceId of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(await read(ALICE, { ...INPUT, sourceId })).toBeNull();
    }
  });

  it("uses the latest version when none is named, and refuses one before the viewer's grant", async () => {
    const latest = fakePrisma({});
    await storedPageBinding(latest.prisma)(ALICE, { pageId: "page-1", sourceId: "sales" });
    expect(latest.tx.pageVersion.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { pageId_version: { pageId: "page-1", version: 3 } } }),
    );
    const granted = fakePrisma({
      page: {
        id: "page-1",
        userId: "owner",
        spaceId: "space-9",
        visibility: "people",
        currentVersion: 3,
        grants: [{ id: "g", firstVersion: 2 }],
      },
    });
    await expect(
      storedPageBinding(granted.prisma)(BOB, { ...INPUT, version: 1 }),
    ).rejects.toBeInstanceOf(IsolationError);
    await expect(
      storedPageBinding(granted.prisma)(BOB, { ...INPUT, version: 2 }),
    ).resolves.toMatchObject({ tool: "t" });
  });

  it("refuses a viewer who is neither the owner nor granted access", async () => {
    const none = fakePrisma({ page: null });
    await expect(storedPageBinding(none.prisma)(BOB, INPUT)).rejects.toBeInstanceOf(IsolationError);
    const link = fakePrisma({
      page: {
        id: "page-1",
        userId: "owner",
        spaceId: "space-9",
        visibility: "link",
        currentVersion: 3,
        grants: [],
      },
    });
    await expect(storedPageBinding(link.prisma)(BOB, INPUT)).rejects.toBeInstanceOf(IsolationError);
  });

  it("finds nothing when the stored version is missing or its declaration is malformed", async () => {
    expect(await storedPageBinding(fakePrisma({ source: null }).prisma)(ALICE, INPUT)).toBeNull();
    const bad = fakePrisma({ source: source({ tool: 4 }) });
    expect(await storedPageBinding(bad.prisma)(ALICE, INPUT)).toBeNull();
  });
});

describe("a live source on a custom MCP server", () => {
  const TOOL = "mcp__budget__get_accounts";
  const server = {
    id: "server-1",
    slug: "budget",
    name: "Budget",
    transport: "streamable_http",
    endpoint: "https://mcp.example.test/mcp",
    secretId: null,
    args: [],
    revision: 1,
  };
  const other = {
    ...server,
    id: "server-2",
    slug: "notes",
    endpoint: "https://notes.example.test",
  };

  /** Alice's page from `bot-1`, shared with Bob. `grants` lists who turned `server` on for it. */
  function shared(grants: string[]) {
    const called: string[] = [];
    const asked = new Set<string | null>();
    const ask = async () => void asked.add("connected apps");
    const apps = { describe: () => ({ id: "apps", capabilities: {} }), resolveCall: ask };
    const reply = (id: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = (await request.json()) as { id?: number; method: string };
      asked.add(request.headers.get("host"));
      called.push(message.method);
      if (message.method === "initialize")
        return reply(message.id, {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "budget", version: "1" },
        });
      if (message.method === "tools/list")
        return reply(message.id, {
          tools: [
            {
              name: "get_accounts",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
            },
          ],
        });
      if (message.method === "tools/call")
        return reply(message.id, { content: [{ type: "text", text: "Savings" }] });
      return new Response(null, { status: 202 });
    };
    const assigned = ({ where }: { where: { botId: string; userId: string; serverId?: string } }) =>
      (where.botId !== "bot-1" ? [] : grants.includes(where.userId) ? [server, other] : [other])
        .filter(({ id }) => id === (where.serverId ?? id))
        .map((item) => ({
          ...where,
          serverId: item.id,
          allowAllTools: true,
          allowedTools: [],
          server: item,
        }));
    const source = { sales: { snapshot: 1, live: { tool: TOOL } } };
    const prisma = {
      page: {
        findFirst: async () => ({
          id: "page-1",
          userId: "alice",
          spaceId: "space-1",
          bot: { id: "bot-1", spaceId: "space-1", archivedAt: null },
          visibility: "people",
          currentVersion: 3,
          space: { memberships: [] },
          grants: [{ id: "grant-1", firstVersion: 1, access: "view" }],
        }),
      },
      pageVersion: {
        findUnique: async () => ({
          source: `/* page-sources\n${JSON.stringify(source)}\n*/\nexport default 1;`,
        }),
      },
      spaceMember: { findUnique: async () => ({ id: "member-owner" }) },
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: async (query: never) => assigned(query),
        findFirst: async (query: never) => assigned(query)[0] ?? null,
      },
      mcpServer: {
        findMany: async () => [],
        findFirst: async () => null,
        updateMany: async () => ({ count: 1 }),
      },
      $transaction: async (work: (tx: unknown) => unknown) => work(prisma),
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: { fetch, resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }] },
    });
    const context = vi.fn(async () => ({ connectedConnections: [] }));
    const read = createPageSourceReader({
      connector: new ConnectorRegistry([apps as never, connector]),
      binding: storedPageBinding(prisma as never),
      context,
      rules: async () => [],
    });
    return { read, called, asked, context };
  }

  it("reads through the page's bot for its owner, who has no connected app", async () => {
    const { read, called, asked } = shared(["alice"]);
    expect((await read(ALICE, INPUT)).value).toEqual({
      content: [{ type: "text", text: "Savings" }],
    });
    expect(called).toContain("tools/call");
    // Nothing else is asked, so nothing else can hold the page up.
    expect([...asked]).toEqual(["mcp.example.test"]);
  });

  it("answers not_connected, without reaching a server, for anyone else or once it is turned off", async () => {
    // Bob's own grant on the same bot does not let someone else's page call his server. He is
    // refused before any of his apps are looked up.
    for (const [viewer, grants, lookups] of [
      [BOB, ["alice", "bob"], 0],
      [ALICE, [], 1],
    ] as const) {
      const { read, asked, context } = shared([...grants]);
      expect((await refusal(read(viewer, INPUT))).code).toBe(PAGE_SOURCE_ERROR_CODES.not_connected);
      expect([...asked]).toEqual([]);
      expect(context).toHaveBeenCalledTimes(lookups);
    }
  });
});

describe("following a live source", () => {
  /** A wait the test releases by hand, one interval at a time. */
  function clock() {
    const waits: { ms: number; release: Deferred }[] = [];
    const wait = (ms: number, signal: AbortSignal) => {
      const release = deferred();
      waits.push({ ms, release });
      signal.addEventListener("abort", () => release.resolve(), { once: true });
      return release.promise;
    };
    return { waits, wait };
  }

  function follow(
    viewer: { userId: string; spaceId: string },
    binding: Parameters<typeof followPageSource>[0],
    wait: ReturnType<typeof clock>["wait"],
    controller = new AbortController(),
  ) {
    const frames: unknown[] = [];
    const ended = (async () => {
      try {
        for await (const frame of followPageSource(binding, viewer, INPUT, controller.signal, wait))
          frames.push(frame);
      } catch (error) {
        return error;
      }
      return null;
    })();
    return { frames, ended, controller };
  }

  const declared = (refreshSeconds?: number) =>
    vi.fn(async (viewer: { userId: string }) =>
      viewer.userId === "carol"
        ? null
        : { tool: "stripe_list_charges", ...(refreshSeconds ? { refreshSeconds } : {}) },
    );

  it("ticks only the viewer who follows, with nothing but the interval", async () => {
    const { waits, wait } = clock();
    const alice = follow(ALICE, declared(60), wait);
    await flush();
    const bob = follow(BOB, declared(60), wait);
    await flush();
    expect(alice.frames).toEqual([]);
    waits[0]!.release.resolve();
    await flush();
    expect(alice.frames).toEqual([{ type: "tick", everySeconds: 60 }]);
    expect(bob.frames).toEqual([]);
    alice.controller.abort();
    bob.controller.abort();
  });

  it("keeps the interval within 15 seconds and 24 hours", async () => {
    const { waits, wait } = clock();
    const fast = follow(ALICE, declared(1), wait);
    const slow = follow(BOB, declared(10_000_000), wait);
    await flush();
    expect(waits.map((entry) => entry.ms)).toEqual([15_000, 86_400_000]);
    fast.controller.abort();
    slow.controller.abort();
  });

  it("stops when the viewer unsubscribes", async () => {
    const { waits, wait } = clock();
    const run = follow(ALICE, declared(30), wait);
    await flush();
    run.controller.abort();
    expect(await run.ended).toBeNull();
    expect(run.frames).toEqual([]);
    expect(waits).toHaveLength(1);
  });

  it("refuses a source that is not live, and ends once the viewer loses the page", async () => {
    const { waits, wait } = clock();
    const none = follow(ALICE, declared(), wait);
    expect(await none.ended).toBeInstanceOf(ClientError);
    expect(waits).toEqual([]);

    let allowed = true;
    const revoked = follow(
      ALICE,
      vi.fn(async () => (allowed ? { tool: "t", refreshSeconds: 60 } : null)),
      wait,
    );
    await flush();
    allowed = false;
    waits[0]!.release.resolve();
    expect(await revoked.ended).toBeInstanceOf(ClientError);
    expect(revoked.frames).toEqual([]);
  });

  it("lets a failed binding lookup surface to be retried, and still refuses a viewer without access", async () => {
    const { waits, wait } = clock();
    const failing = new Error("connection reset");
    let outage = false;
    const flaky = follow(
      ALICE,
      vi.fn(async () => {
        if (outage) throw failing;
        return { tool: "t", refreshSeconds: 60 };
      }),
      wait,
    );
    await flush();
    outage = true;
    waits[0]!.release.resolve();
    expect(await flaky.ended).toBe(failing);

    const denied = follow(ALICE, vi.fn().mockRejectedValue(new IsolationError()), wait);
    expect(await denied.ended).toBeInstanceOf(ClientError);
    await expect(
      pageSourceTickSeconds(vi.fn().mockRejectedValue(failing), ALICE, INPUT),
    ).rejects.toBe(failing);
  });

  it("tells an installed app's stream its interval before it opens, and refuses what is not live", async () => {
    await expect(pageSourceTickSeconds(declared(1), ALICE, INPUT)).resolves.toBe(15);
    await expect(pageSourceTickSeconds(declared(), ALICE, INPUT)).rejects.toBeInstanceOf(
      ClientError,
    );
    await expect(
      pageSourceTickSeconds(declared(60), { userId: "carol", spaceId: "space-1" }, INPUT),
    ).rejects.toBeInstanceOf(ClientError);
  });
});
