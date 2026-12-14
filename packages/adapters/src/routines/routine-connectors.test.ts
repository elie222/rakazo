import { describe, expect, it, vi } from "vitest";
import type { McpOAuthSummary } from "../mcp/mcp-oauth.js";
import type { CheckRoutineConnectorsDeps } from "./routine-connectors.js";
import {
  checkRoutineConnectors,
  formatChatMissingConnectorsRefusal,
} from "./routine-connectors.js";

const actor = { spaceId: "space-1", userId: "user-1" };

function makeDeps(
  fixture: {
    catalog?: Array<Record<string, unknown>>;
    connections?: Array<Record<string, unknown>>;
    mcpServers?: Array<Record<string, unknown>>;
    botMcpServers?: Array<{ serverId: string }>;
    oauthSummary?: (server: { id: string; secretId: string | null }) => McpOAuthSummary;
    messaging?: { providers: string[]; linkedBotId?: string };
  } = {},
): CheckRoutineConnectorsDeps {
  const provider = fixture.catalog
    ? { describe: () => ({ id: "composio" }), catalog: vi.fn(async () => fixture.catalog) }
    : null;
  return {
    prisma: {
      space: { findFirst: vi.fn(async () => ({ organizationId: null })) },
      connection: { findMany: vi.fn(async () => fixture.connections ?? []) },
      mcpServer: { findMany: vi.fn(async () => fixture.mcpServers ?? []) },
      botMcpServer: { findMany: vi.fn(async () => fixture.botMcpServers ?? []) },
      capabilityInstall: { findMany: vi.fn(async () => []) },
      messagingIdentity: {
        findFirst: vi.fn(async ({ where }: { where: { botId: string; provider: string } }) =>
          fixture.messaging?.linkedBotId === where.botId &&
          fixture.messaging.providers.includes(where.provider)
            ? { id: "ident-1" }
            : null,
        ),
      },
      externalConversation: { findFirst: vi.fn(async () => null) },
    },
    connectors: { managedProviders: () => (provider ? [provider] : []) },
    mcpOAuth: {
      summaryFor: vi.fn(async (server: { id: string; secretId: string | null }) =>
        fixture.oauthSummary
          ? fixture.oauthSummary(server)
          : {
              status: "none",
              clientId: null,
              authorizationServer: null,
              credential: server.secretId !== null,
              hasBearerToken: false,
              defaultClient: false,
            },
      ),
    },
    ...(fixture.messaging ? { messaging: { providers: fixture.messaging.providers } } : {}),
  } as unknown as CheckRoutineConnectorsDeps;
}

describe("checkRoutineConnectors", () => {
  it("reports connected, pending, needs_reconnect, and missing states without false positives on generic words", async () => {
    const deps = makeDeps({
      catalog: [
        {
          connectorId: "composio",
          slug: "gmail",
          name: "Gmail",
          logo: null,
          connected: true,
          noAuth: false,
        },
        {
          connectorId: "composio",
          slug: "slack",
          name: "Slack",
          logo: null,
          connected: false,
          noAuth: false,
        },
        {
          connectorId: "composio",
          slug: "notion",
          name: "Notion",
          logo: null,
          connected: false,
          noAuth: false,
        },
        {
          connectorId: "composio",
          slug: "close",
          name: "Close",
          logo: null,
          connected: false,
          noAuth: false,
        },
      ],
      connections: [
        {
          id: "conn-gmail",
          connectorId: "composio",
          provider: "gmail",
          displayName: "Gmail",
          status: "connected",
        },
        {
          id: "conn-slack",
          connectorId: "composio",
          provider: "slack",
          displayName: "Slack",
          status: "error",
        },
        {
          id: "conn-cal",
          connectorId: "composio",
          provider: "google-calendar",
          displayName: "Google Calendar",
          status: "pending",
        },
      ],
    });
    const generic = await checkRoutineConnectors(deps, undefined, actor, "bot-1", {
      name: "Daily",
      prompt: "Check the inbox and close finished tasks.",
    });
    expect(generic).toEqual({ ready: true, connectors: [] });

    const result = await checkRoutineConnectors(deps, undefined, actor, "bot-1", {
      name: "Daily sync",
      prompt: "Check Gmail and Google Calendar, update Notion, and post to Slack.",
    });
    expect(result.ready).toBe(false);
    expect(result.connectors).toEqual([
      expect.objectContaining({ name: "Gmail", status: "connected" }),
      expect.objectContaining({ name: "Google Calendar", status: "pending" }),
      expect.objectContaining({
        name: "Slack",
        status: "needs_reconnect",
        connectableViaAppTool: true,
      }),
      expect.objectContaining({ name: "Notion", status: "missing", connectableViaAppTool: true }),
    ]);
  });

  it("checks MCP server assignment, OAuth health, and messaging trigger links", async () => {
    const server = {
      id: "srv-1",
      slug: "build-events",
      name: "Build events",
      transport: "streamable_http",
      endpoint: "https://builds.example/mcp",
      secretId: "sec-1",
      allBots: false,
      enabled: true,
      healthStatus: "ok",
      spaceId: "space-1",
      organizationId: null,
    };
    const watch = {
      kind: "mcp" as const,
      everyMinutes: 15,
      loud: false,
      mcpEvent: { serverId: "srv-1", name: "build.failed", arguments: {} },
    };

    const unassigned = await checkRoutineConnectors(
      makeDeps({ mcpServers: [server] }),
      undefined,
      actor,
      "bot-1",
      { watch },
    );
    expect(unassigned).toMatchObject({ ready: false, connectors: [{ status: "missing" }] });

    const reconnect = await checkRoutineConnectors(
      makeDeps({
        mcpServers: [server],
        botMcpServers: [{ serverId: "srv-1" }],
        oauthSummary: () => ({
          status: "reconnect",
          clientId: "c",
          authorizationServer: "https://auth.example",
          credential: true,
          hasBearerToken: false,
          defaultClient: false,
        }),
      }),
      undefined,
      actor,
      "bot-1",
      { watch },
    );
    expect(reconnect).toMatchObject({ ready: false, connectors: [{ status: "needs_reconnect" }] });

    const linkedMsg = await checkRoutineConnectors(
      makeDeps({ messaging: { providers: ["telegram"], linkedBotId: "bot-1" } }),
      undefined,
      actor,
      "bot-1",
      { messageProvider: "telegram" },
    );
    expect(linkedMsg).toMatchObject({
      ready: true,
      connectors: [{ name: "Telegram", status: "connected" }],
    });
  });
});

describe("checkRoutineConnectors bot and trigger scope", () => {
  const linearServer = {
    id: "srv-linear",
    slug: "linear",
    name: "Linear",
    transport: "http",
    endpoint: "https://mcp.linear.app/mcp",
    secretId: "secret-linear",
    allBots: false,
    enabled: true,
    healthStatus: "ok",
    spaceId: "space-1",
  };
  const linearRoutine = { name: "Issue triage", prompt: "Triage new Linear issues each morning" };

  it("counts an MCP app only when its server is on every bot or assigned to the routine's bot", async () => {
    const unassigned = await checkRoutineConnectors(
      makeDeps({ mcpServers: [linearServer] }),
      undefined,
      actor,
      "bot-1",
      linearRoutine,
    );
    expect(unassigned.ready).toBe(false);
    expect(unassigned.connectors).toEqual([
      expect.objectContaining({ name: "Linear", status: "missing" }),
    ]);

    const assigned = await checkRoutineConnectors(
      makeDeps({ mcpServers: [linearServer], botMcpServers: [{ serverId: "srv-linear" }] }),
      undefined,
      actor,
      "bot-1",
      linearRoutine,
    );
    expect(assigned.ready).toBe(true);

    const everyBot = await checkRoutineConnectors(
      makeDeps({ mcpServers: [{ ...linearServer, allBots: true }] }),
      undefined,
      actor,
      "bot-1",
      linearRoutine,
    );
    expect(everyBot.ready).toBe(true);
  });

  it("does not ask for the GitHub app when GitHub's webhook starts the routine", async () => {
    const routine = {
      name: "GitHub notifications",
      prompt: "Summarize each GitHub event I get",
    };
    const onWebhook = await checkRoutineConnectors(makeDeps(), undefined, actor, "bot-1", {
      ...routine,
      githubEnabled: true,
    });
    expect(onWebhook).toEqual({ ready: true, connectors: [] });

    const onSchedule = await checkRoutineConnectors(makeDeps(), undefined, actor, "bot-1", routine);
    expect(onSchedule.ready).toBe(false);
    expect(onSchedule.connectors).toEqual([expect.objectContaining({ name: "GitHub" })]);
  });

  it.each([
    "Add a triaged label to each new GitHub issue",
    "Comment on each new pull request with a checklist",
    "Close stale issues and tell me in Slack",
    "When a release is published, open an issue to update the docs",
    "Read each new issue and please label it as triaged",
    "Automatically close stale pull requests",
    "For each new GitHub issue, if it is spam then close it",
    "If an issue has no label then add a needs-triage label and assign it to me",
  ])("asks a webhook routine for GitHub when it acts there: %s", async (prompt) => {
    const check = await checkRoutineConnectors(makeDeps(), undefined, actor, "bot-1", {
      name: "Repo helper",
      prompt,
      githubEnabled: true,
    });
    expect(check.ready).toBe(false);
    expect(check.connectors).toContainEqual(expect.objectContaining({ name: "GitHub" }));
  });

  it.each([
    "Tell me when a pull request is merged or closed",
    "Summarize new GitHub issues and their labels",
    "Open a Linear issue for each new GitHub issue",
    "Summarize GitHub pull request merge events",
    "Tell me when they merge or close a pull request",
    "Ping me after someone reviews and merges a pull request",
    "List open issues and each push to main",
    "Summarize each comment on new pull requests",
  ])("does not ask a webhook routine for GitHub when it only reads events: %s", async (prompt) => {
    const check = await checkRoutineConnectors(makeDeps(), undefined, actor, "bot-1", {
      name: "Repo watcher",
      prompt,
      githubEnabled: true,
    });
    expect(check.connectors.map((c) => c.name)).not.toContain("GitHub");
  });
});

describe("formatChatMissingConnectorsRefusal", () => {
  it("guides connect_app for connectable apps and Integrations otherwise", () => {
    const appMsg = formatChatMissingConnectorsRefusal({
      ready: false,
      connectors: [
        {
          key: "app:gmail",
          name: "Gmail",
          status: "missing",
          connectableViaAppTool: true,
        },
      ],
    });
    expect(appMsg).toContain("Gmail");
    expect(appMsg).toContain("connect_app");

    const mcpMsg = formatChatMissingConnectorsRefusal({
      ready: false,
      connectors: [{ key: "mcp_server:srv-1", name: "Linear MCP", status: "missing" }],
    });
    expect(mcpMsg).toContain("Linear MCP");
    expect(mcpMsg).toContain("Integrations");
    expect(mcpMsg).not.toContain("connect_app");
  });
});
