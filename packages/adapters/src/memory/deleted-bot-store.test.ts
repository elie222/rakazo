import { createHash } from "node:crypto";
import { Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MemoryProviderId } from "./memory-providers.js";
import { memoryProviders } from "./memory-providers.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const hindsightBanks = "https://api.hindsight.vectorize.io/v1/default/banks";
const key = { apiKey: "test-memory-key" };

interface StoreFixture {
  settings: Record<string, string>;
  credentials: Record<string, string>;
  /** The bot's whole store and the Space's shared one; absent when the service cannot delete one. */
  stores?: { bot: string; space: string };
}

/** Keyed by every provider id, so a new provider has to say whether it can delete a bot's store. */
const fixtures: Record<MemoryProviderId, StoreFixture> = {
  supermemory: {
    settings: { mode: "cloud" },
    credentials: key,
    stores: {
      bot: "https://api.supermemory.ai/ns/rakazo%3Abot-1",
      space: "https://api.supermemory.ai/ns/rakazo%3Aworkspace%3Aspace-1",
    },
  },
  hindsight: {
    settings: { mode: "cloud" },
    credentials: key,
    stores: {
      bot: `${hindsightBanks}/rakazo-${sha256("space-1")}-${sha256("bot-1")}`,
      space: `${hindsightBanks}/rakazo-${sha256("space-1")}`,
    },
  },
  mnemoverse: {
    settings: {},
    credentials: key,
    stores: {
      bot: "https://core.mnemoverse.com/api/v1/memory/domain/rakazo%3Abot%3Abot-1",
      space: "https://core.mnemoverse.com/api/v1/memory/domain/rakazo%3Aspace%3Aspace-1",
    },
  },
  honcho: { settings: { mode: "cloud", workspaceId: "workspace-1" }, credentials: key },
  caura: {
    settings: { baseUrl: "https://memory.example.com", endpointTrust: "public" },
    credentials: key,
  },
  serenity: {
    settings: { endpoint: "https://memory.example.com/mcp", allowWrites: "true" },
    credentials: { token: "test-memory-token" },
  },
};

const context = {
  operationId: "delete-bot",
  traceId: "delete-bot",
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  signal: new AbortController().signal,
};
const clearedChat = { botId: "bot-1", threadId: "thread-1", generations: [0] };
const deletedBot = { ...clearedChat, botDeleted: true as const };

// The global fetch stub ends with each test. A request that outlives it must still reach nobody.
const connect = Socket.prototype.connect;
beforeAll(() => {
  Socket.prototype.connect = () => {
    throw new Error("This suite may not open a connection.");
  };
});
afterAll(() => {
  Socket.prototype.connect = connect;
});

/** Answers every request the same way and records what each DELETE named. */
function service(status = 200) {
  const deleted: string[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "DELETE") deleted.push(String(url));
    return Response.json({ items: [] }, { status });
  });
  vi.stubGlobal("fetch", fetch);
  return { deleted, fetch };
}

it("cannot reach a server without the stub", async () => {
  // An address reserved for documentation, in case the guard is ever broken.
  await expect(fetch("http://192.0.2.1/")).rejects.toMatchObject({
    cause: { message: "This suite may not open a connection." },
  });
});

describe.each(Object.keys(fixtures) as MemoryProviderId[])("%s after a bot is deleted", (id) => {
  const { settings, credentials, stores } = fixtures[id];
  const create = (version = "version-1") =>
    memoryProviders[id].create(settings, credentials, version);

  it("declares whether it deletes the bot's store", () => {
    expect(create().describe().capabilities.deletesBotStore ?? false).toBe(Boolean(stores));
  });

  it.runIf(!stores)("sends nothing", async () => {
    const { fetch } = service();
    await create().purgeHistory(deletedBot, context);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.runIf(stores)(
    "deletes the bot's store, also when repeated, and never the Space's",
    async () => {
      const { deleted } = service();
      await expect(create().purgeHistory(clearedChat, context)).resolves.toMatchObject({
        ok: true,
      });
      expect(deleted).not.toContain(stores!.bot);
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(create().purgeHistory(deletedBot, context)).resolves.toMatchObject({
          ok: true,
        });
      expect(deleted.filter((url) => url === stores!.bot)).toHaveLength(2);
      expect(deleted).not.toContain(stores!.space);
    },
  );

  it.runIf(stores)("reports a failure its queued retry can match to the connection", async () => {
    service(503);
    await expect(create().purgeHistory(deletedBot, context)).resolves.toMatchObject({ ok: false });
    expect(create().connectionIdentity).toBeTruthy();
    expect(create().connectionIdentity).toBe(create().connectionIdentity);
    expect(create("version-2").connectionIdentity).not.toBe(create().connectionIdentity);
  });
});
