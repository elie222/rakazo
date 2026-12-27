import type { AgentRunRequest, MemoryReadRequest } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { createRunExecutor } from "./executor.js";
import { executorDeps, fakeRuntime } from "./executor.test-support.js";

vi.mock("../../computers/computer-lifecycle.js", async (importOriginal) =>
  (await import("./executor.test-support.js")).fakeComputerLifecycle(importOriginal, {
    fenced: ["screen"],
  }),
);

const OWNER_MEMORY = "Owner's door code is 4821";
const OWNER_NOTE = "Plan the owner's surprise party";
/** What an owner-only tool returned to an earlier reply, kept for the bot's own later turns. */
const OWNER_TOOL_RESULT = "Inbox: offer letter from the owner's new employer";
/** The earlier reply itself, part of the owner's private exchange in the thread. */
const PRIVATE_REPLY = "You have one new email.";
const CHANNEL_HISTORY = "Lunch at noon?";

type HistoryClause = {
  id?: string;
  role?: string;
  runId?: string;
  blocks?: { array_contains: [{ channelId: string }] };
};
/** The history loader's filter, applied the way the database applies it. */
function inHistory(
  row: {
    id: string;
    role: string;
    runId: string | null;
    blocks: { kind: string; channelId?: string }[];
  },
  where: { OR?: HistoryClause[] },
) {
  return (
    !where.OR ||
    where.OR.some((clause) =>
      clause.id
        ? row.id === clause.id
        : row.role === clause.role &&
          (clause.blocks
            ? row.blocks.some(
                (block) => block.channelId === clause.blocks?.array_contains[0].channelId,
              )
            : row.runId === clause.runId),
    )
  );
}

type Sender = { senderId: string; senderIsBot?: boolean };

/** One team-chat run through the executor, returning what the model was given. */
async function teamChatRun(input: {
  senders: Sender[];
  ownerAddress?: string | null;
  linkedAddresses?: string[];
  teamChatAccess?: "channel" | "knowledge" | "knowledge_and_apps";
  sharedChannel?: boolean;
  delegated?: "helper" | "helper_result";
  attachment?: boolean;
  /** The waking message's stored blocks, for a row that holds more than blocks. */
  sourceBlocks?: unknown;
}) {
  const [waking, ...batched] = input.senders.map((sender, index) => ({
    id: `external-${index}`,
    externalConversationId: "conversation-1",
    providerEventId: `event-${index}`,
    senderId: sender.senderId,
    senderIsBot: sender.senderIsBot ?? false,
    batchContext: null as string | null,
  }));
  if (!waking) throw new Error("a run needs a waking message");
  if (batched.length) {
    waking.batchContext = JSON.stringify({
      prompt: "Channel update",
      messageIds: [waking, ...batched].map((message) => message.id),
    });
  }
  const externalMessages = [waking, ...batched];
  const run = {
    id: "run-1",
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: "user-1",
    status: "queued",
    trigger: "messaging",
    sourceMessageId: "source-1",
    leaseFence: 0,
  };
  const original = {
    ...run,
    id: "original",
    sourceMessage: { id: "source-1", role: "user", blocks: [], threadId: "thread-1" },
    thread: { id: "thread-1", groupId: null, externalConversationId: "conversation-1" },
  };
  if (input.delegated)
    Object.assign(run, {
      id: "delegated",
      threadId: "hidden-thread",
      trigger: input.delegated,
      delegatedFromRunId: "original",
    });
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    space: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
    $queryRaw: vi.fn(async () => []),
    spaceMember: { findUnique: vi.fn(async () => ({ id: "member-1" })) },
    user: { findUnique: vi.fn(async () => null) },
    run: {
      findFirst: vi.fn(async () => original),
      findUnique: vi.fn(async () => run),
      findUniqueOrThrow: vi.fn(async (args?: { select?: { prompt?: boolean } }) =>
        args?.select?.prompt
          ? {
              id: run.taskId,
              prompt: "Use @Private recipe and @Rakazo and @Grill Me",
            }
          : run,
      ),
      // The earlier reply's run: started under the conversation's (owner's) user, as all are.
      findMany: vi.fn(async () => [{ id: "run-0", userId: run.userId }]),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(run, data);
        return { count: 1 };
      }),
    },
    chatGroup: { findMany: vi.fn(async () => []) },
    bot: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.botId,
        userId: run.userId,
        name: "Assistant",
        computerId: "computer-1",
        computer: { id: "computer-1", scope: "dedicated" },
      })),
      findMany: vi.fn(async () => []),
    },
    attempt: {
      create: vi.fn(async () => ({ id: "attempt-1" })),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
      count: vi.fn(async () => 1),
      findMany: vi.fn(async () => []),
    },
    thread: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.threadId,
        groupId: null,
        externalConversationId: input.delegated ? null : "conversation-1",
      })),
      update: vi.fn(async () => ({ nextMessageSeq: 2, nextEventSeq: 2 })),
    },
    message: {
      // The history loader selects steeringMessages (and toolHistory when replay is allowed);
      // an earlier reply read the owner's inbox.
      findMany: vi.fn(
        async (args: {
          select?: { steeringMessages?: unknown; toolHistory?: boolean };
          where: { threadId?: string; OR?: HistoryClause[] };
        }) => {
          if (input.attachment && args.where?.threadId === "hidden-thread" && !args.where.OR)
            return [
              {
                id: "helper-input",
                threadId: run.threadId,
                role: "user",
                runId: run.id,
                authorUserId: run.userId,
                botId: run.botId,
                seq: 1,
                createdAt: new Date(),
                steeringMessages: [],
                blocks: [
                  {
                    kind: "file",
                    artifactId: "fixture-file",
                    name: "notes.txt",
                    mimeType: "text/plain",
                    size: 5,
                  },
                ],
              },
            ];
          if (!args.select?.steeringMessages) return [];
          const row = {
            threadId: "thread-1",
            botId: null as string | null,
            runId: null as string | null,
            toolHistory: null as string | null,
            authorUserId: null,
            createdAt: new Date("2026-11-01T00:00:00Z"),
            replyToMessageId: null,
            replyQuote: null,
            replyTo: null,
            clientNonce: null,
            steeringMessages: [],
          };
          return [
            {
              ...row,
              id: "reply-0",
              seq: 1,
              role: "bot",
              botId: "bot-1",
              runId: "run-0",
              blocks: [
                { kind: "steps", steps: [{ label: "Read email", count: 1 }] },
                { kind: "text", text: PRIVATE_REPLY },
              ],
              toolHistory: JSON.stringify({
                steps: [
                  {
                    tool: "read_email",
                    calls: [{ arguments: "{}", result: OWNER_TOOL_RESULT }],
                  },
                ],
              }),
            },
            {
              ...row,
              id: "channel-0",
              seq: 0,
              role: "user",
              blocks: [
                {
                  kind: "channel_message",
                  provider: "slack",
                  channelId: "channel-1",
                  fromAddress: "T1:U-PAT",
                  fromLabel: "Pat",
                  text: CHANNEL_HISTORY,
                },
              ],
            },
          ]
            .filter((message) => inHistory(message, args.where))
            .map(({ toolHistory, ...rest }) =>
              args.select?.toolHistory ? { ...rest, toolHistory } : rest,
            );
        },
      ),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => ({
        id: "source-1",
        blocks:
          input.sourceBlocks ??
          (input.sharedChannel
            ? [{ kind: "channel_message", channelId: "channel-1" }]
            : [{ kind: "text", text: "Slack message from Pat:\n\nWhat do you remember?" }]),
        clientNonce: `teamchat:slack:${waking.providerEventId}`,
      })),
      create: vi.fn(async ({ data }: { data: object }) => ({ id: "message-1", ...data })),
    },
    event: { create: vi.fn(async () => ({ seq: 1 })) },

    connection: { findMany: vi.fn(async () => []) },
    userModelPreference: { findFirst: vi.fn(async () => null) },
    userModelRoleChoice: { findMany: vi.fn(async () => []) },
    userModelCredential: { findFirst: vi.fn(async () => null) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({
        defaultModelProvider: "openrouter",
        defaultModelId: "fixture-model",
      })),
    },
    spacePolicy: { findUnique: async () => null },
    taughtSkill: {
      findMany: vi.fn(async () => [
        {
          id: "taught-1",
          name: "Private recipe",
          goal: "PRIVATE_TAUGHT_GOAL",
          playbook: { whenToUse: "PRIVATE_TAUGHT_HINT", steps: [] },
        },
      ]),
    },
    secret: { findMany: vi.fn(async () => []) },
    vaultCredential: { findMany: vi.fn(async () => []) },
    agentSkill: {
      findMany: vi.fn(async () => [
        {
          id: "skill-1",
          name: "Private recipe",
          description: "PRIVATE_SKILL_DESCRIPTION",
          content: "PRIVATE_SKILL_BODY",
          source: "user",
        },
        {
          id: "shadow-1",
          name: "Grill Me",
          description: "PRIVATE_SKILL_SHADOW",
          content: "PRIVATE_SKILL_OVERRIDE",
          source: "user",
        },
      ]),
    },
    scratchpadItem: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => [
        {
          id: "scratch-1",
          spaceId: run.spaceId,
          botId: run.botId,
          userId: run.userId,
          title: OWNER_NOTE,
          status: "open",
          notes: "",
          createdAt: new Date("2026-11-01T00:00:00.000Z"),
          updatedAt: new Date("2026-11-01T00:00:00.000Z"),
        },
      ]),
    },
    spaceSettingOverride: { findUnique: async () => null },
    userActionApprovalRule: { findMany: vi.fn(async () => []) },
    userActionAutoReviewPreference: { findUnique: vi.fn(async () => ({ enabled: false })) },
    externalEffect: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
    },
    steeringMessage: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    externalConversation: {
      findUnique: vi.fn(async () => ({
        provider: "slack",
        workspaceId: "T1",
        userId: run.userId,
        botId: run.botId,
        teamChatAccess: input.teamChatAccess ?? "channel",
      })),
    },
    externalMessage: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: {
            externalConversationId_providerEventId?: { providerEventId: string };
          };
        }) => {
          // These rows link no run, so a lookup by run finds none.
          const key = where.externalConversationId_providerEventId;
          if (!key) return null;
          return (
            externalMessages.find((message) => message.providerEventId === key.providerEventId) ??
            null
          );
        },
      ),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        externalMessages.filter((message) => where.id.in.includes(message.id)),
      ),
    },
    messagingInstallation: {
      findUnique: vi.fn(async () =>
        input.ownerAddress === undefined
          ? null
          : { ownerAddress: input.ownerAddress, userId: run.userId, botId: run.botId },
      ),
    },
    messagingIdentity: {
      findMany: vi.fn(async ({ where }: { where: { address: { in: string[] } } }) =>
        (input.linkedAddresses ?? [])
          .filter((address) => where.address.in.includes(address))
          .map((address) => ({ address })),
      ),
    },
  };
  let request: AgentRunRequest | undefined;
  const runtimeRun = vi.fn(async function* (next: AgentRunRequest) {
    request = next;
    yield { type: "done" as const, text: "Done" };
  });
  const discoverTools = vi.fn(async () => [
    {
      name: "gmail_get_message",
      description: "Read an email from the owner's inbox",
      inputSchema: { type: "object", properties: {} },
      readOnly: true,
    },
  ]);
  const executor = createRunExecutor(
    executorDeps({
      deploymentModelKey: "fixture-model-key",
      prisma: {
        ...prisma,
        $transaction: async (work: (tx: typeof prisma) => Promise<unknown>) => work(prisma),
      },
      runtime: fakeRuntime(runtimeRun),
      connector: {
        discoverTools,
        resolveCall: async () => undefined,
        execute: async function* () {},
      },
      sandbox: { describe: () => ({ capabilities: { graphical: false } }) },
      memory: {
        describe: () => ({ capabilities: {} }),
        read: async (_request: MemoryReadRequest) => ({
          documents: [{ path: "MEMORY.md", content: OWNER_MEMORY, revision: "rev-1" }],
        }),
        search: async () => [],
        commit: vi.fn(async () => ({ revision: "rev-2" })),
        remove: vi.fn(async () => ({ removed: false })),
        exportMarkdown: async function* () {},
      },
      events: {
        append: vi.fn(async () => undefined),
        notify: vi.fn(async () => undefined),
        pauseRunForInput: vi.fn(async () => true),
        finalizeRun: vi.fn(async () => ({ continuationRunId: null })),
      },
    }),
  );
  await executor.continueRun(run.id, "worker-1");
  if (!request) throw new Error("the run never reached the model");
  const tools = request.tools.map((tool) => tool.name);
  const context = [request.instructions, request.prompt].join("\n");
  return {
    tools,
    discoverToolsCalls: discoverTools.mock.calls.length,
    history: request.history,
    context,
    sawOwnerState: context.includes(OWNER_MEMORY) || context.includes(OWNER_NOTE),
    sawOwnerToolResult: JSON.stringify(request.history).includes(OWNER_TOOL_RESULT),
    sawPrivateReply: JSON.stringify(request.history).includes(PRIVATE_REPLY),
    sawChannelHistory: JSON.stringify(request.history).includes(CHANNEL_HISTORY),
    toldNonOwner: context.includes("someone other than your owner"),
  };
}

const ownerOnlyTools = [
  "remember",
  "scratchpad_add",
  "read_file",
  "list_files",
  "shell",
  "save_page",
  "list_secrets",
  "gmail_get_message",
];

describe("team chat runs from people other than the owner", () => {
  it.each([
    ["a coworker", [{ senderId: "T1:U-COWORKER" }]],
    ["a guest from another organization", [{ senderId: "T-OTHER:U-GUEST" }]],
    ["another app", [{ senderId: "T1:U-OWNER", senderIsBot: true }]],
    ["a batch that mixes in a coworker", [{ senderId: "T1:U-OWNER" }, { senderId: "T1:U-PAT" }]],
  ])(
    "keep the owner's memory, computer, pages, apps, and profile from %s",
    async (_who, senders) => {
      const result = await teamChatRun({ senders, ownerAddress: "T1:U-OWNER" });
      expect(result.sawOwnerState).toBe(false);
      expect(result.sawOwnerToolResult).toBe(false);
      expect(result.toldNonOwner).toBe(true);
      expect(result.discoverToolsCalls).toBe(0);
      for (const tool of [...ownerOnlyTools, "update_bot"])
        expect(result.tools).not.toContain(tool);
      expect(result.tools).toContain("web_fetch");
    },
  );

  it("restricts a workspace connected before its installer was recorded", async () => {
    const result = await teamChatRun({
      senders: [{ senderId: "T1:U-OWNER" }],
      ownerAddress: null,
    });
    expect(result.sawOwnerState).toBe(false);
    expect(result.tools).not.toContain("remember");
  });

  it("shares knowledge and optionally connected apps when the room policy opts in", async () => {
    const knowledge = await teamChatRun({
      senders: [{ senderId: "T1:U-COWORKER" }],
      ownerAddress: "T1:U-OWNER",
      teamChatAccess: "knowledge",
    });
    expect(knowledge.sawOwnerState).toBe(true);
    expect(knowledge.discoverToolsCalls).toBe(0);
    expect(knowledge.tools).toContain("save_page");
    expect(knowledge.tools).toContain("scratchpad_list");
    expect(knowledge.tools).not.toContain("gmail_get_message");
    expect(knowledge.tools).not.toContain("read_file");
    expect(knowledge.tools).not.toContain("update_bot");

    const withApps = await teamChatRun({
      senders: [{ senderId: "T1:U-COWORKER" }],
      ownerAddress: "T1:U-OWNER",
      teamChatAccess: "knowledge_and_apps",
    });
    expect(withApps.sawOwnerState).toBe(true);
    expect(withApps.discoverToolsCalls).toBe(1);
    expect(withApps.tools).toContain("gmail_get_message");
    expect(withApps.tools).toContain("save_page");
    expect(withApps.tools).not.toContain("read_file");
    expect(withApps.tools).not.toContain("update_bot");
    expect(withApps.tools).not.toContain("list_secrets");
  });
});

describe("team chat runs from the owner", () => {
  it.each([
    ["the person who installed the workspace", { ownerAddress: "T1:U-OWNER" }],
    ["a sender the owner linked", { ownerAddress: null, linkedAddresses: ["T1:U-OWNER"] }],
  ])("keep full owner context for %s", async (_who, owner) => {
    const result = await teamChatRun({
      senders: [{ senderId: "T1:U-OWNER" }, { senderId: "T1:U-OWNER" }],
      ...owner,
    });
    expect(result.sawOwnerState).toBe(true);
    expect(result.sawOwnerToolResult).toBe(true);
    expect(result.toldNonOwner).toBe(false);
    for (const tool of ownerOnlyTools) expect(result.tools).toContain(tool);
  });
});

it.each(["T1:U-OWNER", "T1:U-COWORKER"])(
  "a team chat run from %s knows nothing of money cards, which never reach that chat",
  async (senderId) => {
    const result = await teamChatRun({ senders: [{ senderId }], ownerAddress: "T1:U-OWNER" });
    expect(result.tools).toContain("show_products");
    expect(result.tools).not.toContain("show_money");
    expect(result.context).not.toContain("show_money");
  },
);

describe("runs whose waking message is stored beside entries that are not blocks", () => {
  const owner = { senders: [{ senderId: "T1:U-OWNER" }], ownerAddress: "T1:U-OWNER" };
  const stray = [{ text: "no kind" }, null];

  it.each([
    ["still shows its channel message", [{ kind: "channel_message", channelId: "c-1" }, ...stray]],
    ["may have lost its channel message", [{ kind: "text", text: "What's new?" }, ...stray]],
    ["is not a list", { kind: "text", text: "What's new?" }],
  ])("get a channel's limits when the message %s", async (_case, sourceBlocks) => {
    const result = await teamChatRun({ ...owner, sourceBlocks });
    expect(result.sawOwnerState).toBe(false);
    expect(result.sawOwnerToolResult).toBe(false);
    for (const tool of ownerOnlyTools) expect(result.tools).not.toContain(tool);
  });

  it("read the channel their message still names, and nothing private", async () => {
    const result = await teamChatRun({
      ...owner,
      sourceBlocks: [{ kind: "channel_message", channelId: "channel-1" }, ...stray],
    });
    expect(result.sawChannelHistory).toBe(true);
    expect(result.sawPrivateReply).toBe(false);
    expect(result.tools).toContain("search_history");
  });

  it.each([
    ["may have lost its channel message", [{ kind: "text", text: "What's new?" }, ...stray]],
    ["is not a list", { kind: "text", text: "What's new?" }],
  ])("read none of the thread when the message %s", async (_case, sourceBlocks) => {
    const result = await teamChatRun({ ...owner, sourceBlocks });
    expect(result.sawPrivateReply).toBe(false);
    expect(result.sawChannelHistory).toBe(false);
    for (const tool of ["search_history", "read_history"]) expect(result.tools).not.toContain(tool);
  });
});

describe("what an intact waking message lets its run read", () => {
  it("gives the owner's private run the whole thread", async () => {
    const result = await teamChatRun({
      senders: [{ senderId: "T1:U-OWNER" }],
      ownerAddress: "T1:U-OWNER",
    });
    expect(result.sawPrivateReply).toBe(true);
    expect(result.sawChannelHistory).toBe(true);
    expect(result.tools).toContain("search_history");
  });

  it("gives a channel run its channel's messages only", async () => {
    const result = await teamChatRun({ senders: [{ senderId: "member" }], sharedChannel: true });
    expect(result.sawChannelHistory).toBe(true);
    expect(result.sawPrivateReply).toBe(false);
  });
});

describe("private skills in shared-channel prompts", () => {
  it("keeps private catalogs and expanded bodies out while retaining built-in skills", async () => {
    const result = await teamChatRun({ senders: [{ senderId: "member" }], sharedChannel: true });
    expect(result.context).not.toContain("PRIVATE_SKILL");
    expect(result.context).not.toContain("PRIVATE_TAUGHT");
    expect(result.context).toContain("Use skill: Rakazo");
    expect(result.context).toContain("Use skill: Grill Me");
  });

  it("keeps private skills available to the owner", async () => {
    const result = await teamChatRun({
      senders: [{ senderId: "T1:U-OWNER" }],
      ownerAddress: "T1:U-OWNER",
    });
    expect(result.context).toContain("PRIVATE_SKILL_BODY");
    expect(result.context).toContain("PRIVATE_TAUGHT_HINT");
  });
});

describe("delegation inherits connected chat privacy", () => {
  it("keeps the helper's own input while preserving the connected channel's privacy", async () => {
    const result = await teamChatRun({
      senders: [{ senderId: "coworker" }],
      sharedChannel: true,
      delegated: "helper",
      attachment: true,
    });
    expect(result.history.some((message) => message.content.includes("notes.txt"))).toBe(true);
    expect(result.sawOwnerState).toBe(false);
    for (const tool of ownerOnlyTools) expect(result.tools).not.toContain(tool);
  });

  it.each(["helper", "helper_result"] as const)(
    "keeps private state out of a %s in a shared channel",
    async (delegated) => {
      const result = await teamChatRun({
        senders: [{ senderId: "coworker" }],
        sharedChannel: true,
        delegated,
      });
      expect(result.sawOwnerState).toBe(false);
      expect(result.context).not.toContain("PRIVATE_SKILL");
      expect(result.context).not.toContain("PRIVATE_TAUGHT");
      for (const tool of ownerOnlyTools) expect(result.tools).not.toContain(tool);
      expect(result.tools).toContain("web_fetch");
    },
  );
  it.each(["helper", "helper_result"] as const)(
    "retains the owner's context in their %s",
    async (delegated) => {
      const result = await teamChatRun({
        senders: [{ senderId: "T1:U-OWNER" }],
        ownerAddress: "T1:U-OWNER",
        delegated,
      });
      expect(result.sawOwnerState).toBe(true);
      for (const tool of ownerOnlyTools) expect(result.tools).toContain(tool);
    },
  );
});
