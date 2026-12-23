import type * as db from "@rakazo/db";
import { appendEventInTransaction } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  chooseFocus,
  dismissFocus,
  managedAppCatalog,
  markAppConnected,
  promptFocus,
} from "./onboarding.js";

const posted = vi.hoisted(() => [] as Array<{ blocks: unknown[]; markUnread?: boolean }>);
vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof db>()),
  createThreadMessageInTransaction: vi.fn(async (_tx, input) => {
    posted.push(input);
    return { id: "posted" };
  }),
  appendEventInTransaction: vi.fn(async () => ({ seq: 1 })),
}));
// These transactions lock the thread row, which snapshot reads hold for up to 15s.
const budget = { timeout: 20_000 };
type ConnectionOrigin = Pick<db.Run, "id" | "botId" | "status" | "trigger"> & {
  sourceMessage: Pick<db.Message, "id" | "role" | "authorUserId" | "threadId"> | null;
};
function fixture(catalog: unknown[]) {
  posted.length = 0;
  const tx = {
    $executeRaw: vi.fn(),
    task: { create: vi.fn(async () => ({ id: "follow-up-task" })) },
    run: {
      findMany: vi.fn(async (): Promise<ConnectionOrigin[]> => []),
      create: vi.fn(async () => ({ id: "follow-up-run" })),
    },
    message: {
      findMany: vi.fn(async () => [{ id: "choice", blocks: [{ kind: "choice", answerId: null }] }]),
      update: vi.fn(),
    },
  };
  const deps = {
    prisma: {
      bot: { findFirst: vi.fn(async () => ({ id: "bot", thread: { id: "thread" } })) },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(tx)),
    },
    events: { notify: vi.fn() },
    jobs: { enqueue: vi.fn() },
    connectors: {
      defaultConnectorId: "first-connector",
      managedProviders: () => [{ catalog: async () => catalog }],
      managed: vi.fn(() => ({ catalog: async () => catalog })),
    },
  } as unknown as Parameters<typeof markAppConnected>[0];
  const actor = {
    userId: "user",
    spaceId: "space",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  };
  return { deps, actor, tx };
}
describe("onboarding connection suggestions", () => {
  it("does not invent authorization cards when no connector has an app catalog", async () => {
    const { deps, actor } = fixture([]);
    await chooseFocus(deps, actor, "bot", "day");
    expect(posted.flatMap((message) => message.blocks)).not.toContainEqual(
      expect.objectContaining({ kind: "app_connect" }),
    );
    expect(posted.length).toBeGreaterThan(0);
    // The reply to the user's pick is read; suggestions after the catalog wait stay unread.
    expect(posted[0]?.markUnread).toBe(false);
    expect(posted.slice(1).every((message) => message.markUnread === true)).toBe(true);
    expect(deps.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), budget);
  });
  it("uses the available connector and omits unavailable apps", async () => {
    const { deps, actor } = fixture([
      { connectorId: "pipedream", slug: "slack", name: "Slack", connected: false, logo: null },
    ]);
    await chooseFocus(deps, actor, "bot", "day");
    expect(
      posted
        .flatMap((message) => message.blocks)
        .filter((block) => (block as { kind: string }).kind === "app_connect"),
    ).toEqual([
      expect.objectContaining({ connectorId: "pipedream", provider: "slack", name: "Slack" }),
    ]);
  });
});

describe("promptFocus", () => {
  function focusFixture(options: { introRun?: boolean; blocks?: unknown[] } = {}) {
    const { deps, actor, tx } = fixture([]);
    tx.message.findMany = vi.fn(async () =>
      options.blocks ? [{ role: "bot", blocks: options.blocks }] : [],
    ) as never;
    const run = {
      findFirst: vi.fn(async () => (options.introRun ? { id: "intro" } : null)),
    };
    Object.assign(tx, { run });
    return { deps, actor, run };
  }

  it("posts the fixed focus card when the bot has no creation intro", async () => {
    const { deps, actor } = focusFixture();
    await promptFocus(deps, actor, "bot");
    expect(posted.flatMap((message) => message.blocks)).toContainEqual(
      expect.objectContaining({ kind: "choice" }),
    );
    expect(deps.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), budget);
  });

  it("leaves the question to a bot whose creation intro is queued or running", async () => {
    const { deps, actor, run } = focusFixture({ introRun: true });
    await promptFocus(deps, actor, "bot");
    expect(posted).toEqual([]);
    expect(run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ threadId: "thread", trigger: "created" }),
      }),
    );
  });

  it("does not post over a question the bot already asked", async () => {
    const { deps, actor } = focusFixture({
      blocks: [{ kind: "ask", text: "What do you want me for?", status: "answered" }],
    });
    await promptFocus(deps, actor, "bot");
    expect(posted).toEqual([]);
  });
});

it("marks only the authorized connector when provider slugs collide", async () => {
  const { deps, actor, tx } = fixture([
    { connectorId: "pipedream", slug: "slack", name: "Slack", connected: true },
  ]);
  const blocks = ["composio", "pipedream"].map((connectorId) => ({
    kind: "app_connect",
    connectorId,
    provider: "slack",
    name: "Slack",
    status: "pending",
  }));
  tx.message.findMany = vi.fn(async () => [{ id: "cards", blocks }]) as never;
  await markAppConnected(deps, actor, "bot", "slack", "pipedream");
  expect(tx.message.update).toHaveBeenCalledWith({
    where: { id: "cards" },
    data: { blocks: [blocks[0], { ...blocks[1], status: "connected" }] },
  });
  expect(deps.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), budget);
});

it("reads a request and a stored card that name no connector as the server's default", async () => {
  const { deps, actor, tx } = fixture([
    { connectorId: "first-connector", slug: "slack", name: "Slack", connected: true },
  ]);
  const card = { kind: "app_connect", provider: "slack", name: "Slack", status: "pending" };
  const other = { ...card, connectorId: "pipedream" };
  tx.message.findMany = vi.fn(async () => [{ id: "cards", blocks: [card, other] }]) as never;
  await markAppConnected(deps, actor, "bot", "slack", undefined);
  expect(deps.connectors.managed).toHaveBeenCalledWith("first-connector");
  expect(tx.message.update).toHaveBeenCalledWith({
    where: { id: "cards" },
    data: { blocks: [{ ...card, status: "connected" }, other] },
  });
});

it("marks an mcp_preset card connected only once the preset endpoint is connected", async () => {
  const { deps, actor, tx } = fixture([]);
  const installs: { source: string; secretId: string | null }[] = [];
  Object.assign(deps.prisma, {
    space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalMcp: true } }) },
    spacePolicy: { findUnique: async () => null },
    capabilityInstall: { findMany: vi.fn(async () => installs) },
    mcpServer: { findMany: vi.fn(async () => []) },
  });
  const card = {
    kind: "app_connect",
    connectorId: "mcp_preset",
    provider: "github",
    name: "GitHub",
    status: "pending",
  };
  tx.message.findMany = vi.fn(async () => [{ id: "cards", blocks: [card] }]) as never;

  await markAppConnected(deps, actor, "bot", "github", "mcp_preset");
  expect(tx.message.update).not.toHaveBeenCalled();

  installs.push({ source: "https://api.githubcopilot.com/mcp/", secretId: null });
  await markAppConnected(deps, actor, "bot", "github", "mcp_preset");
  expect(tx.message.update).not.toHaveBeenCalled();

  installs[0]!.secretId = "secret-1";
  await markAppConnected(deps, actor, "bot", "github", "mcp_preset");
  expect(tx.message.update).toHaveBeenCalledWith({
    where: { id: "cards" },
    data: { blocks: [{ ...card, status: "connected" }] },
  });
});

it("completes only the matching shared card when the personal account is also connected", async () => {
  const { deps, actor, tx } = fixture([
    { connectorId: "fixture", slug: "slack", name: "Slack", connected: true },
  ]);
  Object.assign(deps.prisma, { connection: { findFirst: vi.fn(async () => ({ id: "shared" })) } });
  const personal = {
    kind: "app_connect",
    connectorId: "fixture",
    provider: "slack",
    name: "Slack",
    status: "pending",
  };
  const shared = { ...personal, organizationConnectionId: "shared" };
  tx.message.findMany = vi.fn(async () => [{ id: "cards", blocks: [personal, shared] }]) as never;
  await markAppConnected(deps, actor, "bot", "slack", "fixture", undefined, undefined, "shared");
  expect(tx.message.update).toHaveBeenCalledWith({
    where: { id: "cards" },
    data: { blocks: [personal, { ...shared, status: "connected" }] },
  });
});

it("dismisses the pending focus card under the thread-lock budget", async () => {
  const { deps, actor, tx } = fixture([]);
  await dismissFocus(deps, actor, "bot");
  expect(tx.message.update).toHaveBeenCalledWith({
    where: { id: "choice" },
    data: { blocks: [{ kind: "choice", answerId: expect.any(String) }] },
  });
  expect(deps.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), budget);
});

it("does not trust a client's connected claim", async () => {
  const { deps, actor, tx } = fixture([
    { connectorId: "pipedream", slug: "slack", connected: false },
  ]);
  Object.assign(deps.prisma, {
    message: { findMany: vi.fn() },
    connection: { findFirst: vi.fn(async () => null) },
  });
  await markAppConnected(deps, actor, "bot", "slack", "pipedream", "thread");
  expect(deps.prisma.message.findMany).not.toHaveBeenCalled();
  expect(tx.message.update).not.toHaveBeenCalled();
});

it("rejects a thread from another user or space before reading its messages", async () => {
  const { deps, actor, tx } = fixture([
    { connectorId: "pipedream", slug: "slack", connected: true },
  ]);
  Object.assign(deps.prisma, { thread: { findFirst: vi.fn(async () => null) } });
  await expect(
    markAppConnected(deps, actor, "bot", "slack", "pipedream", "other-thread"),
  ).rejects.toThrow();
  expect(deps.prisma.thread.findFirst).toHaveBeenCalledWith({
    where: { id: "other-thread", spaceId: actor.spaceId },
  });
  expect(tx.message.update).not.toHaveBeenCalled();
});

it("updates an accessible group thread and emits its normal update event", async () => {
  const { deps, actor, tx } = fixture([
    { connectorId: "pipedream", slug: "slack", connected: true },
  ]);
  Object.assign(deps.prisma, {
    thread: {
      findFirst: vi.fn(async () => ({ id: "group-thread", groupId: "group" })),
    },
  });
  Object.assign(deps.prisma, {
    chatGroup: {
      findFirst: vi.fn(async () => ({
        id: "group",
        name: "Team",
        thread: { id: "group-thread" },
        members: ["bot", "peer"].map((id) => ({ bot: { id, name: id, runs: [] } })),
      })),
    },
  });
  tx.message.findMany = vi.fn(async () => [
    {
      id: "card",
      blocks: [
        { kind: "app_connect", connectorId: "pipedream", provider: "slack", status: "pending" },
      ],
    },
  ]) as never;
  await markAppConnected(deps, actor, "bot", "slack", "pipedream", "group-thread");
  expect(deps.prisma.chatGroup.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: "group", spaceId: actor.spaceId, archivedAt: null },
    }),
  );
  expect(tx.message.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { threadId: "group-thread" } }),
  );
  expect(tx.message.update).toHaveBeenCalledWith({
    where: { id: "card" },
    data: { blocks: [expect.objectContaining({ status: "connected" })] },
  });
  expect(appendEventInTransaction).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      threadId: "group-thread",
      spaceId: actor.spaceId,
      type: "thread.message.updated",
    }),
  );
  expect(deps.events.notify).toHaveBeenCalledWith("group-thread", 1);
});

it("rejects a group the space does not have", async () => {
  const { deps, actor, tx } = fixture([
    { connectorId: "pipedream", slug: "slack", connected: true },
  ]);
  Object.assign(deps.prisma, {
    thread: {
      findFirst: vi.fn(async () => ({ id: "other-thread", groupId: "other-group" })),
    },
  });
  Object.assign(deps.prisma, { chatGroup: { findFirst: vi.fn(async () => null) } });
  await expect(
    markAppConnected(deps, actor, "bot", "slack", "pipedream", "other-thread"),
  ).rejects.toThrow();
  expect(tx.message.update).not.toHaveBeenCalled();
  expect(deps.prisma.bot.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ id: "bot", spaceId: actor.spaceId }),
    }),
  );
});

it("updates the authorized card's own message even outside the bounded scan", async () => {
  const { deps, actor, tx } = fixture([
    { connectorId: "pipedream", slug: "slack", name: "Slack", connected: true },
  ]);
  const card = {
    kind: "app_connect",
    connectorId: "pipedream",
    provider: "slack",
    name: "Slack",
    status: "pending",
  };
  tx.message.findMany = vi.fn(async ({ where }: { where: { id?: string; threadId: string } }) =>
    where.id === "middle" && where.threadId === "thread" ? [{ id: "middle", blocks: [card] }] : [],
  ) as never;
  await markAppConnected(deps, actor, "bot", "slack", "pipedream", "thread", "middle");
  expect(tx.message.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: "middle", threadId: "thread" } }),
  );
  expect(tx.message.update).toHaveBeenCalledWith({
    where: { id: "middle" },
    data: { blocks: [{ ...card, status: "connected" }] },
  });
  expect(tx.run.create).not.toHaveBeenCalled();
});

function botConnectionFixture() {
  const f = fixture([
    { connectorId: "fixture", slug: "calendar", name: "Calendar", connected: true },
  ]);
  const card = {
    id: "requested-connection",
    seq: 1,
    runId: "origin-run",
    botId: "bot",
    blocks: [
      {
        kind: "app_connect",
        connectorId: "fixture",
        provider: "calendar",
        status: "pending",
      },
    ],
  };
  f.tx.message.findMany.mockResolvedValue([card] as never);
  f.tx.message.update.mockImplementation(async ({ data }) => {
    card.blocks = data.blocks;
  });
  return {
    ...f,
    card,
    complete: () =>
      markAppConnected(f.deps, f.actor, "bot", "calendar", "fixture", "thread", card.id),
  };
}

it("starts one follow-up for the same user and chat when a bot's card connects", async () => {
  const { complete, deps, tx, actor } = botConnectionFixture();
  tx.run.findMany.mockResolvedValue([
    {
      id: "origin-run",
      botId: "bot",
      status: "running",
      trigger: "user",
      sourceMessage: {
        id: "request",
        threadId: "thread",
        role: "user",
        authorUserId: actor.userId,
      },
    },
  ]);
  await complete();
  await complete();
  expect(tx.run.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        id: { in: ["origin-run"] },
        botId: { in: ["bot"] },
        bot: { archivedAt: null },
        threadId: "thread",
        spaceId: actor.spaceId,
        userId: actor.userId,
      },
    }),
  );
  expect(tx.run.create).toHaveBeenCalledExactlyOnceWith({
    data: {
      botId: "bot",
      threadId: "thread",
      spaceId: actor.spaceId,
      userId: actor.userId,
      taskId: "follow-up-task",
      trigger: "follow_up",
      status: "queued",
      clientNonce: "app-connected:requested-connection",
      sourceMessageId: "request",
    },
    select: { id: true },
  });
  expect(deps.jobs.enqueue).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ name: "run.continue", payload: { runId: "follow-up-run" } }),
  );
});

it("completes a card in the member's own chat with a private bot and follows up there", async () => {
  const { deps, tx, actor, card } = botConnectionFixture();
  const memberThread = { id: "member-thread", memberBotId: "bot", memberUserId: actor.userId };
  // The bot's shared chat is hidden from members while it is private.
  Object.assign(deps.prisma, {
    bot: {
      findFirst: vi.fn(async () => ({ id: "bot", conversationMode: "private", thread: null })),
    },
    thread: {
      findMany: vi.fn(async () => [memberThread]),
      createMany: vi.fn(),
      findUnique: vi.fn(async () => memberThread),
    },
  });
  tx.run.findMany.mockResolvedValue([
    {
      id: "origin-run",
      botId: "bot",
      status: "running",
      trigger: "user",
      sourceMessage: {
        id: "request",
        threadId: "member-thread",
        role: "user",
        authorUserId: actor.userId,
      },
    },
  ]);

  for (const threadId of ["member-thread", undefined])
    await markAppConnected(deps, actor, "bot", "calendar", "fixture", threadId, card.id);

  expect(tx.message.update).toHaveBeenCalled();
  expect(tx.message.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { threadId: "member-thread" } }),
  );
  expect(tx.run.create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      data: expect.objectContaining({ threadId: "member-thread", sourceMessageId: "request" }),
    }),
  );
});

it("does not use a bot-authored source as the user's request", async () => {
  const { complete, tx } = botConnectionFixture();
  tx.run.findMany.mockResolvedValue([
    {
      id: "origin-run",
      botId: "bot",
      status: "completed",
      trigger: "follow_up",
      sourceMessage: { id: "handoff", threadId: "thread", role: "bot", authorUserId: null },
    },
  ]);
  await complete();
  expect(tx.run.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ trigger: "follow_up", sourceMessageId: undefined }),
    }),
  );
});

it.each([false, true])(
  "resumes the correct request when authorizing an older card (account-specific: %s)",
  async (specific) => {
    const { complete, tx, card, actor } = botConnectionFixture();
    if (specific) Object.assign(card.blocks[0]!, { accountParentId: "parent" });
    const latest = { ...card, id: "latest-card", seq: 2, runId: "latest-run" };
    tx.message.findMany.mockImplementation(
      async (query?: { where: { id?: string } }) =>
        (query?.where.id ? [card] : [card, latest]) as never,
    );
    tx.run.findMany.mockResolvedValue(
      [card, latest].map((entry) => ({
        id: entry.runId,
        botId: "bot",
        status: "completed",
        trigger: "user",
        sourceMessage: {
          id: `source-${entry.runId}`,
          threadId: "thread",
          role: "user",
          authorUserId: actor.userId,
        },
      })),
    );

    await complete();

    if (specific) {
      expect(tx.message.update).not.toHaveBeenCalled();
      expect(tx.run.create).not.toHaveBeenCalled();
      return;
    }
    expect(tx.run.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceMessageId: "source-latest-run",
        }),
      }),
    );
  },
);

it("leaves another member's connection card pending", async () => {
  const { complete, tx } = botConnectionFixture();
  await complete();
  expect(tx.message.update).not.toHaveBeenCalled();
  expect(tx.run.create).not.toHaveBeenCalled();
});

it("clears the timeout timer once managedAppCatalog settles", async () => {
  vi.useFakeTimers();
  try {
    const { deps, actor } = fixture([
      { connectorId: "pipedream", slug: "slack", name: "Slack", connected: false, logo: null },
    ]);
    const items = await managedAppCatalog(deps.connectors, actor, "op-1", "bot", 15_000);
    expect(items).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
