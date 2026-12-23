import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const unpausedSpace = { findUnique: async () => null };

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

describe("ticket board off for the account", () => {
  it.each([[], ["unknown"]])(
    "refuses every route and stream after reading only the account's labs (%j)",
    async (...labs) => {
      const query = vi.fn(() => {
        throw new Error("Unexpected database access");
      });
      const findUnique = vi.fn(async () => ({ labs }));
      // Only the paused-Space check and the labs read reach the database.
      const prisma = new Proxy(
        { user: { findUnique }, space: unpausedSpace },
        {
          get: (target, key) =>
            key === "user" ? target.user : key === "space" ? target.space : query,
        },
      );
      const client = createRouterClient(
        createRouter({ prisma, env: {} } as unknown as RouterDeps),
        { context: { actor } },
      );
      const calls = [
        () => client.boards.list(),
        () => client.boards.get(),
        () => client.boards.rename({ name: "Launch" }),
        () => client.tickets.list({}),
        () => client.tickets.get({ id: "ticket-1" }),
        () => client.tickets.create({ title: "Launch", assigneeBotId: "bot-1" }),
        () => client.tickets.update({ id: "ticket-1", assigneeBotId: "bot-1" }),
        () => client.tickets.move({ id: "ticket-1", status: "doing" }),
        () => client.tickets.comment({ ticketId: "ticket-1", body: "Ready" }),
        () => client.tickets.comments({ ticketId: "ticket-1" }),
      ];
      for (const call of calls) await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: actor.userId },
        select: { labs: true },
      });
      expect(query).not.toHaveBeenCalled();
    },
  );
});

it("rejects an out-of-range ticket reference before querying tickets", async () => {
  const findFirst = vi.fn(async () => null);
  const prisma = {
    space: unpausedSpace,
    user: { findUnique: vi.fn(async () => ({ labs: ["board"] })) },
    board: { findUnique: vi.fn(async () => ({ id: "board-1", ticketPrefix: "RAK" })) },
    ticket: { findFirst },
  };
  const client = createRouterClient(createRouter({ prisma, env: {} } as unknown as RouterDeps), {
    context: { actor },
  });

  await expect(client.tickets.get({ ref: `RAK-${"9".repeat(115)}` })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Invalid ticket reference.",
  });
  expect(findFirst).not.toHaveBeenCalled();
});

it("refuses a signed-out caller before querying the board", async () => {
  const findUnique = vi.fn();
  const client = createRouterClient(
    createRouter({
      prisma: { board: { findUnique }, user: { findUnique } },
      env: {},
    } as unknown as RouterDeps),
    { context: { actor: null } },
  );
  await expect(client.boards.get()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(findUnique).not.toHaveBeenCalled();
});

it("serves the board to every account without reading labs when the deployment turns it on", async () => {
  const userLookup = vi.fn();
  const prisma = {
    space: unpausedSpace,
    user: { findUnique: userLookup },
    board: {
      findUnique: vi.fn(async () => ({
        id: "board-1",
        spaceId: actor.spaceId,
        name: "Board",
        ticketPrefix: "RAK",
        nextNumber: 1,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      })),
    },
  };
  const client = createRouterClient(
    createRouter({ prisma, env: { deploymentLabs: ["board"] } } as unknown as RouterDeps),
    { context: { actor } },
  );
  await expect(client.boards.get()).resolves.toBeDefined();
  expect(userLookup).not.toHaveBeenCalled();
});

function meDeps(labs: string[], deploymentLabs: string[] = []) {
  let saved = labs;
  const update = vi.fn(async ({ data }: { data: { labs?: string[] } }) => {
    if (data.labs) saved = data.labs;
    return {};
  });
  const prisma = {
    space: unpausedSpace,
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $queryRaw: vi.fn(async () => [{ labs: saved }]),
        user: { update },
      }),
    ),
    user: {
      findFirst: async () => null,
      findUniqueOrThrow: vi.fn(async () => ({
        email: "user@rakazo.test",
        name: "Test",
        avatarStyle: "robot",
        labs: saved,
        secrets: [],
      })),
      update,
    },
    spaceMember: { findUnique: vi.fn(async () => null) },
    userModelPreference: { findFirst: vi.fn(async () => null) },
    spaceSettingOverride: { findUnique: vi.fn(async () => null) },
    userModelRoleChoice: { findMany: vi.fn(async () => []) },
    deploymentSettings: { findUnique: vi.fn(async () => null) },
  };
  const deps = {
    prisma,
    events: { publishSpaceChange: vi.fn(async () => undefined) },
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      sandboxProvider: "fake",
      deploymentLabs,
    },
  } as unknown as RouterDeps;
  return { client: createRouterClient(createRouter(deps), { context: { actor } }), update };
}

it.each([
  [[], [], false],
  [["board"], ["board"], true],
  [["retired", "board"], ["board"], true],
])("reports the account's labs in me (%j)", async (stored, labs, ticketBoardEnabled) => {
  const { client } = meDeps(stored);
  await expect(client.me()).resolves.toMatchObject({
    labs,
    labsAvailable: ["mail", "calendar", "board", "collections"],
    ticketBoardEnabled,
  });
});

it("reports a feature the deployment turns on as on and not switchable", async () => {
  const { client } = meDeps([], ["board"]);
  await expect(client.me()).resolves.toMatchObject({
    labs: ["board"],
    labsAvailable: ["mail", "calendar", "collections"],
    ticketBoardEnabled: true,
  });
});

it("does not save a feature the deployment turns on as the account's choice", async () => {
  const { client, update } = meDeps([], ["board"]);
  await expect(
    client.preferences.update({ labToggle: { feature: "board", enabled: true } }),
  ).resolves.toMatchObject({ labs: ["board"] });
  expect(update).toHaveBeenCalledWith({ where: { id: actor.userId }, data: { labs: [] } });
});

it("labToggle updates one feature while preserving other and unknown stored lab keys", async () => {
  const { client, update } = meDeps(["future_mail", "brief_updates"]);
  await expect(
    client.preferences.update({ labToggle: { feature: "board", enabled: true } }),
  ).resolves.toMatchObject({
    labs: ["board"],
    ticketBoardEnabled: true,
  });
  expect(update).toHaveBeenCalledWith({
    where: { id: actor.userId },
    data: { labs: ["future_mail", "brief_updates", "board"] },
  });

  await expect(
    client.preferences.update({ labToggle: { feature: "board", enabled: false } }),
  ).resolves.toMatchObject({
    labs: [],
    ticketBoardEnabled: false,
  });
  expect(update).toHaveBeenLastCalledWith({
    where: { id: actor.userId },
    data: { labs: ["future_mail", "brief_updates"] },
  });
});

it("publishes a Board change only after suggestion settings are persisted", async () => {
  const input = { botId: "bot-1", connectionIds: ["account-1"], enabled: true };
  let saved: typeof input | null = null;
  const observed: Array<typeof input | null> = [];
  const notify = vi.fn(async () => {
    observed.push(saved && { ...saved });
  });
  const prisma = {
    space: unpausedSpace,
    boardSuggestionPlan: {
      findUnique: async () => saved && { id: "plan-1", ...saved },
      upsert: async () => {
        saved = { ...input };
        return saved;
      },
      update: async () => {
        saved = { ...input, enabled: false };
        return saved;
      },
    },
    bot: { findFirst: async () => ({ id: "bot-1" }) },
    connection: { count: async () => 1 },
  };
  const client = createRouterClient(
    createRouter({
      prisma,
      boardEvents: { notify },
      env: { deploymentLabs: ["board"], boardSuggestionsEnabled: true },
    } as unknown as RouterDeps),
    { context: { actor } },
  );
  await client.boards.configureSuggestions(input);
  await client.boards.configureSuggestions({ ...input, enabled: false });
  expect(observed).toEqual([input, { ...input, enabled: false }]);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify).toHaveBeenCalledWith(actor.spaceId);
});
