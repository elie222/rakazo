import { describe, expect, it } from "vitest";
import { dismissDashboardCard, extractDashboardCardsFromMessage } from "./dashboard.js";

function makeMessage(
  overrides: Partial<Parameters<typeof extractDashboardCardsFromMessage>[0]> = {},
) {
  return {
    id: "msg-1",
    seq: 12,
    threadId: "thread-1",
    runId: "run-1",
    createdAt: new Date("2026-12-27T10:00:00.000Z"),
    blocks: [],
    run: { status: "waiting_input", trigger: "routine", userId: "user-1" },
    thread: {
      botId: "bot-1",
      groupId: null,
      group: null,
      bot: { id: "bot-1", name: "Ops Bot", color: "#3b82f6" },
    },
    ...overrides,
  };
}

describe("run-bound app connection cards", () => {
  const message = makeMessage({
    blocks: [
      {
        kind: "app_connect",
        provider: "files",
        name: "Files",
        description: "Read files",
        logo: null,
        status: "pending",
      },
    ],
  });

  it("keeps the pending card in the run owner's queue only", () => {
    expect(extractDashboardCardsFromMessage(message, "user-1")).toHaveLength(1);
    expect(extractDashboardCardsFromMessage(message, "user-2")).toEqual([]);
  });

  it.each(["initial", "locked"])(
    "checks ownership on the %s read before dismissal",
    async (read) => {
      const tx = {
        $queryRaw: async () => [],
        message: { findUnique: async () => message },
        run: { findFirst: async () => message.run },
      };
      const prisma = {
        message: { findFirst: async () => message },
        run: {
          findFirst: async () =>
            read === "initial" ? message.run : { ...message.run, userId: "user-2" },
        },
        $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
      };
      await expect(
        dismissDashboardCard(
          { prisma, events: {} } as unknown as Parameters<typeof dismissDashboardCard>[0],
          {
            userId: "user-2",
            spaceId: "space-1",
            email: "member@example.test",
            isDeploymentOwner: false,
          },
          { messageId: message.id, blockIndex: 0 },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );
});

describe("extractDashboardCardsFromMessage", () => {
  it("classifies pending and answered ask blocks and sets canAnswer by run owner and status", () => {
    const pending = extractDashboardCardsFromMessage(
      makeMessage({
        blocks: [
          { kind: "text", text: "Draft ready." },
          { kind: "ask", text: "Send the draft?", status: "pending" },
        ],
      }),
      "user-1",
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: "msg-1:1",
      kind: "ask",
      status: "pending",
      title: "Send the draft?",
      canAnswer: true,
    });

    const otherUser = extractDashboardCardsFromMessage(
      makeMessage({
        blocks: [{ kind: "ask", text: "Send the draft?", status: "pending" }],
      }),
      "user-2",
    );
    expect(otherUser).toEqual([]);

    const answered = extractDashboardCardsFromMessage(
      makeMessage({
        blocks: [{ kind: "ask", text: "Send the draft?", status: "answered", answer: "Approve" }],
      }),
      "user-1",
    );
    expect(answered[0]).toMatchObject({ status: "resolved", canAnswer: false });
  });

  it("extracts choice, mcp_approval, app_connect, and tool_question cards and skips dismissed choices", () => {
    const cards = extractDashboardCardsFromMessage(
      makeMessage({
        blocks: [
          {
            kind: "choice",
            question: "Pick a plan",
            options: [{ id: "a", letter: "A", label: "Basic" }],
          },
          {
            kind: "choice",
            question: "Dismissed",
            options: [{ id: "a", letter: "A", label: "Basic" }],
            answerId: "_dismissed",
          },
          {
            kind: "mcp_approval",
            name: "CRM Server",
            serverId: "srv-1",
            transport: "streamable_http",
            endpoint: "https://example.com/mcp",
            needsOAuth: true,
            status: "pending",
          },
          {
            kind: "app_connect",
            provider: "google",
            name: "Google Drive",
            description: "Read files",
            logo: null,
            status: "connected",
          },
          {
            kind: "app_connect",
            provider: "slack",
            name: "Slack",
            description: "Read messages",
            logo: null,
            status: "dismissed",
          },
          {
            kind: "tool_question",
            question: { message: "Enter region", fields: [] },
            status: "pending",
            expiresAt: "2026-12-27T11:00:00.000Z",
            publicKey: "pk",
          },
        ],
      }),
      "user-1",
      Date.parse("2026-12-27T10:30:00.000Z"),
    );

    expect(cards.map((c) => [c.kind, c.status, c.title, c.canAnswer])).toEqual([
      ["choice", "pending", "Pick a plan", true],
      ["mcp_approval", "pending", "CRM Server", true],
      ["app_connect", "resolved", "Google Drive", false],
      ["app_connect", "resolved", "Slack", false],
      ["tool_question", "pending", "Enter region", true],
    ]);
  });

  it("treats ask and tool_question cards as resolved once their run ends or expiresAt passes", () => {
    const endedAsk = extractDashboardCardsFromMessage(
      makeMessage({
        run: { status: "completed", trigger: "routine", userId: "user-1" },
        blocks: [{ kind: "ask", text: "Timed out approval", status: "pending" }],
      }),
      "user-1",
      Date.parse("2026-12-27T10:30:00.000Z"),
    );
    expect(endedAsk[0]).toMatchObject({ status: "resolved", canAnswer: false });

    const orphanAsk = extractDashboardCardsFromMessage(
      makeMessage({
        runId: null,
        run: null,
        blocks: [{ kind: "ask", text: "Orphaned ask", status: "pending" }],
      }),
      "user-1",
      Date.parse("2026-12-27T10:30:00.000Z"),
    );
    expect(orphanAsk[0]).toMatchObject({ status: "resolved", canAnswer: false });

    const expiredToolQuestion = extractDashboardCardsFromMessage(
      makeMessage({
        run: { status: "running", trigger: "user", userId: "user-1" },
        blocks: [
          {
            kind: "tool_question",
            question: { message: "Enter region", fields: [] },
            status: "pending",
            expiresAt: "2026-12-27T10:15:00.000Z",
            publicKey: "pk",
          },
        ],
      }),
      "user-1",
      Date.parse("2026-12-27T10:30:00.000Z"),
    );
    expect(expiredToolQuestion[0]).toMatchObject({ status: "resolved", canAnswer: false });

    const endedToolQuestion = extractDashboardCardsFromMessage(
      makeMessage({
        run: { status: "failed", trigger: "user", userId: "user-1" },
        blocks: [
          {
            kind: "tool_question",
            question: { message: "Enter region", fields: [] },
            status: "pending",
            expiresAt: "2026-12-27T11:00:00.000Z",
            publicKey: "pk",
          },
        ],
      }),
      "user-1",
      Date.parse("2026-12-27T10:30:00.000Z"),
    );
    expect(endedToolQuestion[0]).toMatchObject({ status: "resolved", canAnswer: false });
  });

  it("keeps another member's pending connection card out of the viewer's queue", () => {
    const extract = (
      viewerUserId: string,
      status: "pending" | "dismissed",
      overrides: Parameters<typeof makeMessage>[0] = {},
    ) =>
      extractDashboardCardsFromMessage(
        makeMessage({
          run: { status: "completed", trigger: "user", userId: "user-1" },
          blocks: [
            {
              kind: "mcp_approval",
              name: "CRM Server",
              serverId: "srv-1",
              transport: "streamable_http",
              endpoint: "https://example.com/mcp",
              needsOAuth: true,
              status,
            },
          ],
          ...overrides,
        }),
        viewerUserId,
      );

    expect(extract("user-2", "pending")).toEqual([]);
    expect(extract("user-1", "pending")[0]).toMatchObject({ status: "pending", canAnswer: true });
    expect(extract("user-2", "pending", { runId: null, run: null })[0]).toMatchObject({
      status: "pending",
    });
    expect(extract("user-2", "dismissed")[0]).toMatchObject({ status: "resolved" });
  });

  it("resolves bots on group threads (via run.bot) and private member chats (via memberBot)", () => {
    const groupCards = extractDashboardCardsFromMessage(
      makeMessage({
        blocks: [{ kind: "ask", text: "Post update to group?", status: "pending" }],
        run: {
          status: "waiting_input",
          trigger: "user",
          userId: "user-1",
          bot: { id: "bot-group", name: "Group Bot", color: "#10b981" },
        },
        thread: {
          botId: null,
          groupId: "group-1",
          group: { name: "Ops Room" },
          bot: null,
        },
      }),
      "user-1",
    );
    expect(groupCards).toHaveLength(1);
    expect(groupCards[0]).toMatchObject({
      botId: "bot-group",
      botName: "Group Bot",
      groupId: "group-1",
      groupName: "Ops Room",
      canAnswer: true,
    });

    const privateCards = extractDashboardCardsFromMessage(
      makeMessage({
        blocks: [{ kind: "ask", text: "Approve private action?", status: "pending" }],
        thread: {
          botId: null,
          memberBotId: "bot-private",
          groupId: null,
          group: null,
          bot: null,
          memberBot: { id: "bot-private", name: "Private Bot", color: "#f59e0b" },
        },
      }),
      "user-1",
    );
    expect(privateCards).toHaveLength(1);
    expect(privateCards[0]).toMatchObject({
      botId: "bot-private",
      botName: "Private Bot",
      canAnswer: true,
    });
  });
});
