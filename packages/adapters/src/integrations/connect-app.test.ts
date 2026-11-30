import type { AdapterContext, ManagedConnectorProvider } from "@rakazo/adapter-kit";
import type { ConnectionCatalogItem, MessageBlock } from "@rakazo/contracts";
import type * as db from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectApp } from "./connect-app.js";

const stored = vi.hoisted(
  () => [] as { blocks: MessageBlock[]; clientNonce: string; runId: string }[],
);
vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof db>()),
  createThreadMessageInTransaction: vi.fn(async (_tx, input) => {
    stored.push(input);
    return { id: "card" };
  }),
  appendEventInTransaction: vi.fn(async () => ({ seq: 1, firstResponse: true })),
}));
const entry: ConnectionCatalogItem = {
  connectorId: "fake",
  slug: "gmail",
  name: "Gmail",
  logo: null,
  connected: false,
  noAuth: false,
};
function fixture(items = [entry]) {
  const runOwners: Record<string, string> = { run: "user", "member-run": "member" };
  const tx = {
    $executeRaw: vi.fn(),
    run: {
      count: vi.fn(
        async ({ where }: { where: { id: { in: string[] }; userId: string } }) =>
          where.id.in.filter((id) => runOwners[id] === where.userId).length,
      ),
    },
    message: {
      findMany: vi.fn(async ({ where }: { where: { runId?: string } }) =>
        stored.filter((message) => !where.runId || message.runId === where.runId),
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { clientNonce: string } }) =>
          stored.find((message) => message.clientNonce === where.clientNonce) ?? null,
      ),
    },
  };
  const deps = {
    prisma: { $transaction: vi.fn(async (fn) => fn(tx)) },
    events: { notify: vi.fn() },
  } as unknown as Parameters<typeof connectApp>[0];
  const catalog = vi.fn(async () => items);
  const providers = [
    { describe: () => ({ id: items[0]?.connectorId }), catalog },
  ] as unknown as ManagedConnectorProvider[];
  const context = {
    spaceId: "space",
    userId: "user",
    botId: "bot",
    operationId: "test",
    traceId: "test",
    signal: new AbortController().signal,
  } as AdapterContext;
  const target = { id: "run", spaceId: "space", botId: "bot", threadId: "chat" };
  return {
    deps,
    providers,
    context,
    target,
    catalog,
    call: (app: unknown = "Gmail", effect = "effect") =>
      connectApp(deps, providers, context, target, app, effect),
  };
}
beforeEach(() => {
  stored.length = 0;
  vi.clearAllMocks();
});
describe("connect_app execution", () => {
  it("uses only catalog fields and actor context", async () => {
    const f = fixture();
    await f.call("GMAIL");
    expect(stored).toEqual([
      {
        threadId: "chat",
        botId: "bot",
        runId: "run",
        role: "bot",
        blocks: [
          {
            kind: "app_connect",
            connectorId: "fake",
            provider: "gmail",
            name: "Gmail",
            description: "Search, read, draft, and send email.",
            logo: null,
            status: "pending",
          },
        ],
        clientNonce: "connect-app:effect",
      },
    ]);
    expect(f.catalog).toHaveBeenCalledWith(f.context, "GMAIL");
    expect(f.deps.events.notify).toHaveBeenCalledWith("chat", 1, "run");
    expect(f.deps.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 20_000,
    });
  });
  it("does not accept model card objects or unknown apps", async () => {
    const f = fixture();
    await f.call({ app: "Gmail", name: "untrusted", logo: "untrusted" });
    expect(await f.call("unavailable")).toHaveProperty("error");
    expect(stored).toHaveLength(0);
  });
  it("returns connected state without posting", async () => {
    const f = fixture([{ ...entry, connected: true }]);
    expect(await f.call()).toMatchObject({ status: "connected" });
    expect(stored).toHaveLength(0);
  });
  it("dedupes replay even after the original card connects", async () => {
    const f = fixture();
    await f.call();
    stored[0]!.blocks = stored[0]!.blocks.map(
      (block) => ({ ...block, status: "connected" }) as MessageBlock,
    );
    await f.call();
    expect(stored).toHaveLength(1);
  });
  it("reuses a pending card from a different effect", async () => {
    const f = fixture();
    await f.call();
    await f.call("gmail", "another-effect");
    expect(stored).toHaveLength(1);
  });

  it("shows a new card for a later request by the same member and bot", async () => {
    const f = fixture();
    await f.call();
    await connectApp(
      f.deps,
      f.providers,
      f.context,
      { ...f.target, id: "later-run" },
      "Gmail",
      "other-effect",
    );
    expect(stored.map((message) => message.runId)).toEqual(["run", "later-run"]);
  });
});

it("falls back to the catalog when search does not recognize a featured alias", async () => {
  const f = fixture();
  f.catalog.mockImplementation(async (_context?: unknown, query?: string) =>
    query ? [] : [{ ...entry, slug: "googlecalendar", name: "Google Calendar" }],
  );
  await f.call("gcal");
  expect(stored[0]?.blocks[0]).toMatchObject({
    provider: "googlecalendar",
    name: "Google Calendar",
  });
});

it("treats an app connected through a later provider as connected", async () => {
  const f = fixture();
  const providers = [
    { describe: () => ({ id: "fake" }), catalog: async () => [entry] },
    {
      describe: () => ({ id: "other" }),
      catalog: async () => [{ ...entry, connectorId: "other", connected: true }],
    },
  ] as unknown as ManagedConnectorProvider[];
  const result = await connectApp(f.deps, providers, f.context, f.target, "Gmail", "effect");
  expect(result).toMatchObject({ status: "connected" });
  expect(stored).toHaveLength(0);
});

describe("connected apps that need reconnecting", () => {
  it.each([false, true])("handles provider reconnect requirement %s", async (reconnect) => {
    const f = fixture([{ ...entry, connected: true }]);
    const needsReconnect = vi.fn(async () => reconnect);
    f.providers[0]!.needsReconnect = needsReconnect;
    expect(await f.call()).toMatchObject({ status: reconnect ? "pending" : "connected" });
    expect(needsReconnect).toHaveBeenCalledWith(f.context, entry.slug);
    expect(stored.map((message) => message.blocks)).toEqual(
      reconnect ? [[expect.objectContaining({ connectorId: "fake", status: "pending" })]] : [],
    );
  });
  it("answers connected when the sign-in check fails", async () => {
    const f = fixture([{ ...entry, connected: true }]);
    f.providers[0]!.needsReconnect = async () => {
      throw new Error("provider down");
    };
    expect(await f.call()).toMatchObject({ status: "connected" });
    expect(stored).toEqual([]);
  });
  it("tells the bot to reconnect and reuses the pending card on replay", async () => {
    const f = fixture([{ ...entry, connected: true }]);
    f.providers[0]!.needsReconnect = async () => true;
    expect(await f.call()).toMatchObject({
      status: "pending",
      message:
        "Connection card shown. The saved connection gives this app no tools, so the user must reconnect it. Wait for them to do so.",
    });
    expect(await f.call("Gmail", "another-effect")).toMatchObject({
      status: "pending",
      message:
        "Connection card already shown. The saved connection gives this app no tools, so the user must reconnect it. Wait for them to do so.",
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.blocks[0]).toMatchObject({ status: "pending" });
  });
});

describe("a card for an app whose sign-in expired", () => {
  it("hands the shown card's app on, as it does when the card was already shown", async () => {
    const f = fixture([{ ...entry, connected: true }]);
    f.providers[0]!.needsReconnect = async () => true;
    const onCard = vi.fn(async () => undefined);
    await connectApp(f.deps, f.providers, f.context, f.target, "Gmail", "effect", { onCard });
    await connectApp(f.deps, f.providers, f.context, f.target, "Gmail", "other", { onCard });
    expect(onCard.mock.calls).toEqual([
      [expect.objectContaining({ connectorId: "fake", slug: "gmail", name: "Gmail" })],
      [expect.objectContaining({ connectorId: "fake", slug: "gmail", name: "Gmail" })],
    ]);
  });

  it("hands a saved card's app on when announcing it to open chats fails", async () => {
    const f = fixture([{ ...entry, connected: true }]);
    f.providers[0]!.needsReconnect = async () => true;
    vi.mocked(f.deps.events.notify).mockRejectedValueOnce(new Error("stream down"));
    const onCard = vi.fn(async () => undefined);
    const result = await connectApp(f.deps, f.providers, f.context, f.target, "Gmail", "effect", {
      onCard,
    });
    expect(result).toMatchObject({ status: "pending" });
    expect(stored).toHaveLength(1);
    expect(onCard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ slug: "gmail" }));
  });

  it("says when the card is for an organization's shared sign-in", async () => {
    const f = fixture([{ ...entry, connected: true }]);
    f.providers[0]!.listConnectedRefs = async () => [];
    const shared = {
      id: "shared-1",
      connectorId: "fake",
      externalId: "gmail",
      displayName: "Gmail",
      providerRef: "account-1",
      organizationId: "org",
    };
    const context = { ...f.context, connectedConnections: [shared] };
    const onCard = vi.fn(async () => undefined);
    await connectApp(f.deps, f.providers, context, f.target, "Gmail", "effect", { onCard });
    expect(onCard).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slug: "gmail", organizationConnectionId: "shared-1" }),
    );
  });

  it("shows one card across runs when asked to", async () => {
    const f = fixture();
    await f.call();
    const later = { ...f.target, id: "later-run" };
    await connectApp(f.deps, f.providers, f.context, later, "Gmail", "later", { acrossRuns: true });
    expect(stored.map((message) => message.runId)).toEqual(["run"]);
  });

  it("shows its own card across runs when the pending one is another member's", async () => {
    const f = fixture();
    await connectApp(
      f.deps,
      f.providers,
      f.context,
      { ...f.target, id: "member-run" },
      "Gmail",
      "m",
    );
    await connectApp(f.deps, f.providers, f.context, f.target, "Gmail", "own", {
      acrossRuns: true,
    });
    expect(stored.map((message) => message.runId)).toEqual(["member-run", "run"]);
  });
});
