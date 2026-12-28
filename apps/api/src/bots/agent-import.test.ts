import type { Actor, Bot } from "@rakazo/contracts";
import {
  AgentImportCreateInput,
  GROK_BOT_EXPORT_PATH,
  RAKAZO_BOT_EXPORT_PATH,
} from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { AgentImportServices } from "./agent-import.js";
import {
  agentImportSetupState,
  createImportedBot,
  createImportedBots,
  previewAgentImport,
} from "./agent-import.js";
import { requestDigest } from "./agent-import-digest.js";
import { createImportedGroups } from "./agent-import-groups.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "user@example.test",
  isDeploymentOwner: false,
};

/**
 * A Prisma stand-in: writes echo their data with an id and are kept; `findFirst` by id finds
 * a kept row, other reads find nothing.
 */
function fakeDb(allowPersonalMcp = true): never {
  let next = 0;
  const rows = new Map<string, Record<string, unknown>>();
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get:
          (_, method: string) =>
          async (args?: { data?: Record<string, unknown>; where?: { id?: unknown } }) => {
            if (name === "space" && method === "findUniqueOrThrow")
              return { organization: { allowPersonalMcp } };
            if (method === "findMany") return [];
            if (method === "findFirst" && typeof args?.where?.id === "string") {
              return rows.get(args.where.id) ?? null;
            }
            if (method.startsWith("find")) {
              return method === "findFirstOrThrow" ? { id: `${name}-thread` } : null;
            }
            next += 1;
            const row = {
              id: `${name}-${next}`,
              revision: 1,
              content: "",
              updatedAt: new Date(0),
              ...args?.data,
            };
            rows.set(row.id, row);
            return row;
          },
      },
    );
  // Raw statements (marking a chat unread for the Space's members) find nothing.
  return new Proxy(
    {},
    { get: (_, name: string) => (name.startsWith("$") ? async () => [] : model(name)) },
  ) as never;
}

const bot = { id: "bot-1", threadId: "thread-1", name: "Imported" } as Bot;

function services(overrides: Partial<AgentImportServices>): AgentImportServices {
  const db = fakeDb();
  return {
    prisma: db,
    createBot: async (_actor, input) => {
      await input.seed(db, bot.id);
      return bot;
    },
    hasModelConnection: async () => false,
    connectedProviders: async () => new Set(),
    mcpCredentialValues: async () => null,
    validateBotModel: async () => "Connect that model provider first",
    stdioAllowed: async () => () => false,
    prepareModelKey: async () => ({}),
    writeModelKey: async () => ({ id: "cred-1", secretId: "secret-1", provider: "openrouter" }),
    afterModelKey: () => undefined,
    prepareMcpServer: async () => null,
    insertMcpServer: async () => {
      throw new Error("not used");
    },
    findBot: async () => bot,
    routineTriggers: { messageProviders: [], email: false },
    assertRoutineSchedule: () => undefined,
    routineNextRunAt: () => null,
    routineRowData: (_actor, input) => ({ ...input }) as never,
    announceRoutine: async () => undefined,
    notifyThread: async () => undefined,
    ...overrides,
  };
}

const input = AgentImportCreateInput.parse({
  files: [
    { path: ".hermes/SOUL.md", content: "Direct.\n" },
    { path: ".hermes/.env", content: "OPENROUTER_API_KEY=placeholder-openrouter-key\n" },
    {
      path: ".hermes/cron/jobs.json",
      content: JSON.stringify({
        jobs: [
          {
            id: "a",
            name: "morning",
            prompt: "Summarise my day",
            schedule: { kind: "cron", expr: "0 9 * * *" },
          },
        ],
      }),
    },
  ],
  name: "Imported",
  includeSecrets: true,
  selection: {
    instructions: ["instructions:SOUL.md"],
    memory: [],
    skills: [],
    routines: ["routine:a"],
    apiKeys: ["key:openrouter"],
  },
});

describe("after the import commits", () => {
  it("reports success even when a notice or refresh fails", async () => {
    const announceRoutine = vi.fn(async () => {
      throw new Error("events are down");
    });
    const afterModelKey = vi.fn(() => {
      throw new Error("catalog is down");
    });
    await expect(
      createImportedBot(services({ announceRoutine, afterModelKey }), actor, input),
    ).resolves.toBe(bot);
    expect(announceRoutine).toHaveBeenCalledTimes(1);
    expect(afterModelKey).toHaveBeenCalledWith("openrouter");
  });

  it("records only keys it created, leaving a connection made meanwhile alone", async () => {
    const afterModelKey = vi.fn();
    const writeModelKey = vi.fn(async () => null);
    await expect(
      createImportedBot(services({ afterModelKey, writeModelKey }), actor, input),
    ).resolves.toBe(bot);
    expect(writeModelKey).toHaveBeenCalledTimes(1);
    expect(afterModelKey).not.toHaveBeenCalled();
  });
});

describe("Hermes routine models", () => {
  const files = [
    { path: ".hermes/SOUL.md", content: "Direct.\n" },
    {
      path: ".hermes/cron/jobs.json",
      content: JSON.stringify({
        jobs: [
          {
            id: "a",
            name: "morning",
            prompt: "Summarise my day",
            model: "cheap-model",
            provider: "openrouter",
            schedule: { kind: "cron", expr: "0 9 * * *" },
          },
        ],
      }),
    },
  ];
  const createInput = AgentImportCreateInput.parse({
    files,
    name: "Imported",
    includeSecrets: false,
    selection: {
      instructions: [],
      memory: [],
      skills: [],
      routines: ["routine:a"],
      apiKeys: [],
    },
  });

  it("uses the job model when the provider model is available", async () => {
    const routineRowData = vi.fn((_actor, routine) => ({ ...routine }));
    await createImportedBot(
      services({
        validateBotModel: async () => null,
        routineRowData,
      }),
      actor,
      createInput,
    );
    expect(routineRowData.mock.calls[0]?.[1]).toMatchObject({
      modelProvider: "openrouter",
      modelId: "cheap-model",
    });
  });

  it("names an unavailable job model in the preview and keeps the bot default", async () => {
    const plan = await previewAgentImport(
      services({ validateBotModel: async () => "Connect that model provider first" }),
      actor,
      { files, includeSecrets: false, skillFiles: {} },
    );
    expect(plan.routines[0]).toMatchObject({
      warnings: ["dropped_settings"],
      model: {
        title: "openrouter/cheap-model",
        provider: "openrouter",
        modelId: "cheap-model",
      },
    });
    expect(["needs_key", "unknown"]).toContain(plan.routines[0]?.model?.status);
  });

  const keyFiles = [
    ...files.filter((file) => file.path !== ".hermes/cron/jobs.json"),
    { path: ".hermes/.env", content: "OPENROUTER_API_KEY=placeholder-openrouter-key\n" },
    {
      path: ".hermes/cron/jobs.json",
      content: JSON.stringify({
        jobs: [
          {
            id: "a",
            name: "morning",
            prompt: "Summarise my day",
            model: "anthropic/claude-sonnet-4.6",
            provider: "openrouter",
            schedule: { kind: "cron", expr: "0 9 * * *" },
          },
        ],
      }),
    },
  ];

  it("previews a routine model that needs the imported key without a dropped warning", async () => {
    const plan = await previewAgentImport(
      services({ validateBotModel: async () => "Connect that model provider first" }),
      actor,
      { files: keyFiles, includeSecrets: true, skillFiles: {} },
    );
    expect(plan.apiKeys.map((key) => key.provider)).toEqual(["openrouter"]);
    expect(plan.routines[0]).toMatchObject({
      warnings: [],
      model: {
        title: "openrouter/anthropic/claude-sonnet-4.6",
        provider: "openrouter",
        modelId: "anthropic/claude-sonnet-4.6",
        status: "needs_key",
      },
    });
  });

  it("pins the routine model when its provider key is selected", async () => {
    const routineRowData = vi.fn((_actor, routine) => ({ ...routine }));
    const input = AgentImportCreateInput.parse({
      files: keyFiles,
      name: "Imported",
      includeSecrets: true,
      selection: {
        instructions: [],
        memory: [],
        skills: [],
        routines: ["routine:a"],
        apiKeys: ["key:openrouter"],
      },
    });
    await createImportedBot(
      services({
        validateBotModel: async () => "Connect that model provider first",
        routineRowData,
      }),
      actor,
      input,
    );
    expect(routineRowData.mock.calls[0]?.[1]).toMatchObject({
      modelProvider: "openrouter",
      modelId: "anthropic/claude-sonnet-4.6",
    });
  });

  it("leaves the routine on the bot model when the provider key is not selected", async () => {
    const routineRowData = vi.fn((_actor, routine) => ({ ...routine }));
    const input = AgentImportCreateInput.parse({
      files: keyFiles,
      name: "Imported",
      includeSecrets: true,
      selection: {
        instructions: [],
        memory: [],
        skills: [],
        routines: ["routine:a"],
        apiKeys: [],
      },
    });
    await createImportedBot(
      services({
        validateBotModel: async () => "Connect that model provider first",
        routineRowData,
      }),
      actor,
      input,
    );
    const routine = routineRowData.mock.calls[0]?.[1] as {
      modelProvider?: string;
      modelId?: string;
    };
    expect(routine.modelProvider ?? null).toBeNull();
    expect(routine.modelId ?? null).toBeNull();
  });
});

describe("a Grok Bot's event routines", () => {
  const event = (name: string, trigger: string) => ({ name, instruction: "Handle it.", trigger });
  const files = [
    {
      path: GROK_BOT_EXPORT_PATH,
      content: JSON.stringify({
        format: "grok-bot-export",
        version: 1,
        bots: [
          {
            name: "Bramble",
            routines: [
              event("Hooks", "webhook"),
              event("Pulls", "github"),
              event("Support", "slack"),
              event("Mail", "email"),
              event("Elsewhere", "other"),
            ],
          },
        ],
      }),
    },
  ];
  const routineTriggers = { messageProviders: ["slack"], email: true };

  it("become paused routines on the trigger this server receives, saying what each needs", async () => {
    const plan = await previewAgentImport(services({ routineTriggers }), actor, {
      files,
      includeSecrets: false,
      skillFiles: {},
    });
    expect(plan.routines.map((routine) => [routine.title, routine.status])).toEqual([
      ["Hooks", { kind: "needs_setup", needs: [{ kind: "turn_on" }, { kind: "webhook" }] }],
      ["Pulls", { kind: "needs_setup", needs: [{ kind: "turn_on" }, { kind: "webhook" }] }],
      [
        "Support",
        {
          kind: "needs_setup",
          needs: [{ kind: "turn_on" }, { kind: "chat_app", provider: "Slack" }],
        },
      ],
      ["Mail", { kind: "needs_setup", needs: [{ kind: "turn_on" }, { kind: "email_address" }] }],
    ]);
    expect(plan.routines[2]?.content).toBe("Trigger: slack\n\nHandle it.");
    // Only the routine nothing here can start is left over, and none of it goes to memory.
    expect(plan.leftovers.map((item) => item.title)).toEqual(["Elsewhere"]);
    expect(plan.memory).toEqual([]);

    const rows: unknown[] = [];
    const posted: string[] = [];
    await createImportedBot(
      services({
        routineTriggers,
        routineRowData: (_actor, routine) => {
          rows.push(routine);
          return { ...routine } as never;
        },
        notifyThread: async () => undefined,
        createBot: async (_actor, request) => {
          const db = fakeDb() as Record<string, Record<string, (args: unknown) => unknown>>;
          const tx = new Proxy(db, {
            get: (target, name: string) =>
              name === "message"
                ? new Proxy(target.message!, {
                    get: (model, method: string) => async (args: { data?: unknown }) => {
                      if (method === "create") posted.push(JSON.stringify(args.data));
                      return model[method]!(args);
                    },
                  })
                : target[name],
          });
          await request.seed(tx as never, bot.id);
          return bot;
        },
      }),
      actor,
      AgentImportCreateInput.parse({
        files,
        name: "Bramble",
        selection: {
          instructions: [],
          memory: [],
          skills: [],
          routines: plan.routines.map((routine) => routine.id),
          leftovers: plan.leftovers.map((item) => item.id),
        },
      }),
    );
    // The leftover is posted in the new bot's chat; no turn starts until the owner writes.
    expect(posted.filter((message) => message.includes("## Elsewhere"))).toHaveLength(1);
    expect(rows).toMatchObject([
      { name: "Hooks", active: false, crons: [], webhookEnabled: true },
      { name: "Pulls", active: false, githubEnabled: true },
      { name: "Support", active: false, messageProvider: "slack" },
      { name: "Mail", active: false, emailSenders: "owner" },
    ]);
  });
});

describe("importing several Grok Bots at once", () => {
  const exported = (bots: object[]) => [
    {
      path: GROK_BOT_EXPORT_PATH,
      content: JSON.stringify({ format: "grok-bot-export", version: 1, bots }),
    },
  ];

  it("imports allowed bot content while omitting personal servers blocked by the organization", async () => {
    const files = exported([
      {
        name: "Bramble",
        instructions: "Plan.",
        apps: [{ name: "Docs", mcp_url: "https://docs.example.test/mcp" }],
      },
    ]);
    const deps = services({ prisma: fakeDb(false) });
    const plan = await previewAgentImport(deps, actor, {
      files,
      skillFiles: {},
      includeSecrets: false,
    });
    expect(plan.mcpServers).toEqual([]);
    expect(plan.skipped).toContainEqual({
      path: "Docs",
      reason: "unsupported",
      blockedByOrganization: true,
    });
    await expect(
      createImportedBots(deps, actor, { agents: [{ importKey: "import-key-1", files }] }),
    ).resolves.toEqual([{ bot }]);
  });

  it("creates each with its own name, and one refused leaves the others", async () => {
    const names: string[] = [];
    const results = await createImportedBots(
      services({
        createBot: async (_actor, request) => {
          names.push(request.name);
          await request.seed(fakeDb(), bot.id);
          return { ...bot, name: request.name };
        },
      }),
      actor,
      {
        agents: [
          { importKey: "import-key-1", files: exported([{ name: "Bramble", memories: ["A"] }]) },
          { importKey: "import-key-2", files: exported([{ name: "Empty", memories: [] }]) },
          { importKey: "import-key-3", files: exported([{ name: "Wren", instructions: "Plan." }]) },
        ],
      },
    );
    expect(names).toEqual(["Bramble", "Wren"]);
    expect(results.map((result) => ("bot" in result ? result.bot.name : "refused"))).toEqual([
      "Bramble",
      "refused",
      "Wren",
    ]);
  });

  it("routes known preset MCP URLs to deduplicated managed app cards instead of raw MCP servers", async () => {
    const files = exported([
      {
        name: "Bramble",
        instructions: "Manage inbox and PRs.",
        apps: [
          { name: "GitHub", mcp_url: "https://api.githubcopilot.com/mcp/" },
          { name: "Gmail", mcp_url: "https://gmailmcp.googleapis.com/mcp/v1" },
          { name: "Gmail (Joanne)", mcp_url: "https://gmailmcp.googleapis.com/mcp/v1" },
          { name: "Gmail (xai)", mcp_url: "https://gmailmcp.googleapis.com/mcp/v1" },
          { name: "Google Calendar", mcp_url: "https://calendarmcp.googleapis.com/mcp/v1" },
          { name: "Internal Docs", mcp_url: "https://docs.example.test/mcp" },
        ],
      },
    ]);
    const insertedServers: string[] = [];
    const postedBlocks: unknown[][] = [];
    const baseDb = fakeDb() as Record<string, Record<string, (...args: unknown[]) => unknown>>;
    const trackingDb = new Proxy(baseDb, {
      get(target, prop: string) {
        if (prop === "message") {
          return new Proxy(target.message!, {
            get(msgTarget, method: string) {
              if (method === "create") {
                return async (args: { data: { blocks: unknown[] } }) => {
                  postedBlocks.push(args.data.blocks);
                  return (msgTarget.create as (a: unknown) => unknown)(args);
                };
              }
              return msgTarget[method];
            },
          });
        }
        return target[prop];
      },
    }) as never;
    const deps = services({
      prisma: trackingDb,
      createBot: async (_actor, request) => {
        await request.seed(trackingDb, bot.id);
        return bot;
      },
      managedAppCatalog: async () => [
        {
          connectorId: "composio",
          slug: "github",
          name: "GitHub",
          description: "Repositories and pull requests",
          logo: "https://logos.example.test/github.svg",
          connected: false,
          noAuth: false,
        },
        {
          connectorId: "composio",
          slug: "gmail",
          name: "Gmail",
          description: "Email",
          logo: "https://logos.example.test/gmail.svg",
          connected: false,
          noAuth: false,
        },
        {
          connectorId: "composio",
          slug: "googlecalendar",
          name: "Google Calendar",
          description: "Calendar",
          logo: "https://logos.example.test/gcal.svg",
          connected: true,
          noAuth: false,
        },
      ],
      insertMcpServer: async (_tx, _actor, config) => {
        insertedServers.push(config.name);
        return {
          id: `server-${insertedServers.length}`,
          name: config.name,
          slug: config.slug,
          transport: config.transport,
          endpoint: config.transport === "stdio" ? null : config.endpoint,
        } as never;
      },
    });
    const plan = await previewAgentImport(deps, actor, {
      files,
      skillFiles: {},
      includeSecrets: false,
    });
    expect(plan.mcpServers.map((server) => server.title)).toEqual([
      "GitHub",
      "Gmail",
      "Gmail (Joanne)",
      "Gmail (xai)",
      "Google Calendar",
      "Internal Docs",
    ]);
    await createImportedBots(deps, actor, { agents: [{ importKey: "import-key-managed", files }] });
    expect(insertedServers).toEqual(["Internal Docs"]);
    expect(postedBlocks).toContainEqual([
      expect.objectContaining({
        kind: "mcp_approval",
        name: "Internal Docs",
        endpoint: "https://docs.example.test/mcp",
        needsOAuth: false,
      }),
    ]);
    expect(postedBlocks).toContainEqual([
      expect.objectContaining({
        kind: "app_connect",
        connectorId: "composio",
        provider: "github",
        status: "pending",
      }),
      expect.objectContaining({
        kind: "app_connect",
        connectorId: "composio",
        provider: "gmail",
        status: "pending",
      }),
    ]);
  });

  it("marks fallback sign-in preset MCP approval cards as needsOAuth when no managed connector exists", async () => {
    const files = exported([
      {
        name: "Bramble",
        instructions: "Manage inbox.",
        apps: [{ name: "Gmail", mcp_url: "https://gmailmcp.googleapis.com/mcp/v1" }],
      },
    ]);
    const postedBlocks: unknown[][] = [];
    const baseDb = fakeDb() as Record<string, Record<string, (...args: unknown[]) => unknown>>;
    const trackingDb = new Proxy(baseDb, {
      get(target, prop: string) {
        if (prop === "message") {
          return new Proxy(target.message!, {
            get(msgTarget, method: string) {
              if (method === "create") {
                return async (args: { data: { blocks: unknown[] } }) => {
                  postedBlocks.push(args.data.blocks);
                  return (msgTarget.create as (a: unknown) => unknown)(args);
                };
              }
              return msgTarget[method];
            },
          });
        }
        return target[prop];
      },
    }) as never;
    const deps = services({
      prisma: trackingDb,
      createBot: async (_actor, request) => {
        await request.seed(trackingDb, bot.id);
        return bot;
      },
      managedAppCatalog: async () => [],
      insertMcpServer: async (_tx, _actor, config) =>
        ({
          id: "server-1",
          name: config.name,
          slug: config.slug,
          transport: config.transport,
          endpoint: config.transport === "stdio" ? null : config.endpoint,
        }) as never,
    });
    await createImportedBots(deps, actor, {
      agents: [{ importKey: "import-key-fallback", files }],
    });
    expect(postedBlocks).toContainEqual([
      expect.objectContaining({
        kind: "mcp_approval",
        name: "Gmail",
        endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
        needsOAuth: true,
      }),
    ]);
  });

  it("allows managed preset cards even when the organization disables personal MCP servers", async () => {
    const files = exported([
      {
        name: "Bramble",
        instructions: "Manage inbox.",
        apps: [
          { name: "Gmail", mcp_url: "https://gmailmcp.googleapis.com/mcp/v1" },
          { name: "Internal Docs", mcp_url: "https://docs.example.test/mcp" },
        ],
      },
    ]);
    const postedBlocks: unknown[][] = [];
    const baseDb = fakeDb(false) as Record<string, Record<string, (...args: unknown[]) => unknown>>;
    const trackingDb = new Proxy(baseDb, {
      get(target, prop: string) {
        if (prop === "message") {
          return new Proxy(target.message!, {
            get(msgTarget, method: string) {
              if (method === "create") {
                return async (args: { data: { blocks: unknown[] } }) => {
                  postedBlocks.push(args.data.blocks);
                  return (msgTarget.create as (a: unknown) => unknown)(args);
                };
              }
              return msgTarget[method];
            },
          });
        }
        return target[prop];
      },
    }) as never;
    const deps = services({
      prisma: trackingDb,
      createBot: async (_actor, request) => {
        await request.seed(trackingDb, bot.id);
        return bot;
      },
      managedAppCatalog: async () => [
        {
          connectorId: "composio",
          slug: "gmail",
          name: "Gmail",
          description: "Email",
          logo: "https://logos.example.test/gmail.svg",
          connected: false,
          noAuth: false,
        },
      ],
    });
    const plan = await previewAgentImport(deps, actor, {
      files,
      skillFiles: {},
      includeSecrets: false,
    });
    expect(plan.mcpServers.map((server) => server.title)).toEqual(["Gmail"]);
    expect(plan.skipped).toContainEqual({
      path: "Internal Docs",
      reason: "unsupported",
      blockedByOrganization: true,
    });
    await createImportedBots(deps, actor, {
      agents: [{ importKey: "import-key-org-managed", files }],
    });
    expect(postedBlocks).toContainEqual([
      expect.objectContaining({
        kind: "app_connect",
        connectorId: "composio",
        provider: "gmail",
        status: "pending",
      }),
    ]);

    // When the managed catalog is unavailable while personal MCP is disabled, hand over a
    // reconnect note instead of silently dropping the selected app.
    const unavailablePosted: unknown[][] = [];
    const unavailableDb = new Proxy(
      fakeDb(false) as Record<string, Record<string, (...args: unknown[]) => unknown>>,
      {
        get(target, prop: string) {
          if (prop === "message") {
            return new Proxy(target.message!, {
              get(msgTarget, method: string) {
                if (method === "create") {
                  return async (args: { data: { blocks: unknown[] } }) => {
                    unavailablePosted.push(args.data.blocks);
                    return (msgTarget.create as (a: unknown) => unknown)(args);
                  };
                }
                return msgTarget[method];
              },
            });
          }
          return target[prop];
        },
      },
    ) as never;
    const unavailableDeps = services({
      prisma: unavailableDb,
      createBot: async (_actor, request) => {
        await request.seed(unavailableDb, bot.id);
        return bot;
      },
      managedAppCatalog: async () => [],
    });
    await createImportedBots(unavailableDeps, actor, {
      agents: [{ importKey: "import-key-org-outage", files }],
    });
    expect(unavailablePosted).toContainEqual([
      expect.objectContaining({
        kind: "text",
        text: expect.stringContaining("Gmail"),
      }),
    ]);
  });
});

describe("a Rakazo bot's export", () => {
  it("keeps its color, avatar set and every schedule of a routine, paused", async () => {
    const createBot = vi.fn<AgentImportServices["createBot"]>(async (_actor, request) => {
      await request.seed(fakeDb(), bot.id);
      return bot;
    });
    const rows: unknown[] = [];
    const content = JSON.stringify({
      version: 1,
      bot: {
        name: "Juniper",
        description: "",
        instructions: "Check the forecast first.",
        color: "#22C55E::shape_2",
        avatarSet: "organic",
      },
      memory: [],
      routines: [
        {
          name: "Watering",
          prompt: "Plan the watering.",
          crons: ["0 7 * * 1-5", "0 9 * * 0,6"],
          timezone: "Europe/Lisbon",
        },
      ],
      leftOut: [],
    });
    const [result] = await createImportedBots(
      services({
        createBot,
        routineRowData: (_actor, routine) => {
          rows.push(routine);
          return { ...routine } as never;
        },
      }),
      actor,
      {
        agents: [{ importKey: "import-key-1", files: [{ path: RAKAZO_BOT_EXPORT_PATH, content }] }],
      },
    );
    expect(result).toEqual({ bot });
    expect(createBot.mock.calls[0]![1]).toMatchObject({
      name: "Juniper",
      color: "#22C55E::shape_2",
      avatarSet: "organic",
    });
    expect(rows).toMatchObject([
      {
        name: "Watering",
        active: false,
        crons: ["0 7 * * 1-5", "0 9 * * 0,6"],
        timezone: "Europe/Lisbon",
      },
    ]);
  });
});

describe("a batch of Rakazo exports", () => {
  it("refuses a bot with no name, as a single create would, and creates the others", async () => {
    const exported = (name: string) => [
      {
        path: RAKAZO_BOT_EXPORT_PATH,
        content: JSON.stringify({
          version: 1,
          bot: { name, description: "", instructions: "Check the forecast first." },
          memory: [],
          routines: [],
          leftOut: [],
        }),
      },
    ];
    const createBot = vi.fn<AgentImportServices["createBot"]>(async (_actor, request) => {
      await request.seed(fakeDb(), bot.id);
      return { ...bot, name: request.name };
    });
    const results = await createImportedBots(services({ createBot }), actor, {
      agents: [
        { importKey: "import-key-1", files: exported("   ") },
        { importKey: "import-key-2", files: exported("Juniper") },
      ],
    });
    expect(results[0]).toMatchObject({ data: { reason: "name_required" } });
    expect(results[1]).toMatchObject({ bot: { name: "Juniper" } });
    expect(createBot).toHaveBeenCalledTimes(1);
  });
});

describe("the request digest", () => {
  it("is the same for the same import in another order, and differs for other choices", () => {
    const reordered = {
      ...input,
      files: [...input.files].reverse(),
      selection: {
        ...input.selection,
        instructions: [...input.selection.instructions, "x"].reverse(),
      },
    };
    const extended = {
      ...input,
      selection: { ...input.selection, instructions: [...input.selection.instructions, "x"] },
    };
    expect(requestDigest(reordered)).toBe(requestDigest(extended));
    expect(requestDigest({ ...input, selection: { ...input.selection, routines: [] } })).not.toBe(
      requestDigest(input),
    );
  });

  it("returns the existing bot’s ID when a recorded import is retried with different choices", async () => {
    const importKey = "retry-import-1";
    const findFirst = vi.fn(async () => ({ botId: bot.id, requestDigest: requestDigest(input) }));
    const createBot = vi.fn(async () => bot);
    const prisma = { agentImport: { findFirst } } as never;
    await expect(
      createImportedBot(services({ prisma, createBot }), actor, {
        ...input,
        importKey,
        name: "A different name",
      }),
    ).rejects.toMatchObject({ data: { reason: "import_reused", botId: bot.id } });
    expect(createBot).not.toHaveBeenCalled();
  });
});

describe("reading an import's setup state", () => {
  it("reads each provider once, in one read of the actor's connections", async () => {
    const connectedProviders = vi.fn(async () => new Set(["openrouter"]));
    const hasModelConnection = vi.fn(async () => true);
    const state = await agentImportSetupState(
      services({ connectedProviders, hasModelConnection }),
      actor,
      {
        botId: "bot-1",
        providers: ["openrouter", "openrouter", "deepseek", "openrouter"],
        serverIds: [],
        routineIds: [],
      },
    );
    expect(state.providers).toEqual({ openrouter: true, deepseek: false });
    expect(connectedProviders).toHaveBeenCalledTimes(1);
    expect(connectedProviders).toHaveBeenCalledWith(actor, ["openrouter", "deepseek"]);
    expect(hasModelConnection).not.toHaveBeenCalled();
  });
});

describe("an imported stdio server's setup state", () => {
  it("cannot be verified when it needs a program, so it is never reported done", async () => {
    const created = {
      mcpServers: [
        { id: "files", credentials: [], env: [], unverifiable: true },
        { id: "docs", credentials: [], env: [] },
      ],
    };
    const prisma = {
      mcpServer: {
        findMany: async () => [
          { id: "files", secretId: null },
          { id: "docs", secretId: null },
        ],
      },
      botMcpServer: { findMany: async () => [{ serverId: "files" }, { serverId: "docs" }] },
      routine: { findMany: async () => [] },
      agentImport: { findMany: async () => [{ created }] },
    };
    const state = await agentImportSetupState(services({ prisma: prisma as never }), actor, {
      botId: "bot-1",
      providers: [],
      serverIds: ["files", "docs"],
      routineIds: [],
    });
    expect(state.serverIds).toEqual({ files: "unverifiable", docs: true });
  });
});

describe("an import whose stored checklist cannot be read", () => {
  it("leaves only that import's servers not set up, and judges the others", async () => {
    const prisma = {
      mcpServer: {
        findMany: async () => [
          { id: "files", secretId: null },
          { id: "docs", secretId: null },
        ],
      },
      botMcpServer: { findMany: async () => [{ serverId: "files" }, { serverId: "docs" }] },
      routine: { findMany: async () => [] },
      agentImport: {
        findMany: async () => [
          { id: "import-bad", created: { mcpServers: "files" } },
          {
            id: "import-good",
            created: { mcpServers: [{ id: "docs", credentials: [], env: [] }] },
          },
        ],
      },
    };
    const state = await agentImportSetupState(services({ prisma: prisma as never }), actor, {
      botId: "bot-1",
      providers: [],
      serverIds: ["files", "docs"],
      routineIds: [],
    });
    expect(state.serverIds).toEqual({ files: false, docs: true });
  });
});

describe("an imported server asked for twice", () => {
  it("is decrypted once", async () => {
    const created = {
      mcpServers: [{ id: "docs", credentials: ["Authorization"], env: [] }],
    };
    const prisma = {
      mcpServer: { findMany: async () => [{ id: "docs", secretId: "secret-docs" }] },
      botMcpServer: { findMany: async () => [{ serverId: "docs" }] },
      routine: { findMany: async () => [] },
      agentImport: { findMany: async () => [{ created }] },
    };
    const mcpCredentialValues = vi.fn(async () => ({
      headers: { Authorization: "Bearer placeholder" },
      env: {},
    }));
    const state = await agentImportSetupState(
      services({ prisma: prisma as never, mcpCredentialValues }),
      actor,
      { botId: "bot-1", providers: [], serverIds: ["docs", "docs", "docs"], routineIds: [] },
    );
    expect(state.serverIds).toEqual({ docs: true });
    expect(mcpCredentialValues).toHaveBeenCalledTimes(1);
  });
});

describe("portable avatar appearance on import", () => {
  it.each([undefined, "organic", "rakazo"] as const)(
    "preserves explicit sets and leaves the rest to the owner's default (set=%s)",
    async (avatarSet) => {
      const createBot = vi.fn<AgentImportServices["createBot"]>(async (_actor, request) => {
        await request.seed(fakeDb(), bot.id);
        return bot;
      });
      await createImportedBot(services({ createBot }), actor, {
        ...input,
        color: "#8B5CF6::shape_3",
        avatarSet,
      });
      expect(createBot.mock.calls[0]![1]).toMatchObject({ color: "#8B5CF6::shape_3" });
      expect(createBot.mock.calls[0]![1].avatarSet).toBe(avatarSet);
    },
  );
});

describe("Grok Bot workspace files and group restoration", () => {
  it("writes only explicitly selected workspace files and omits unselected ones", async () => {
    const writeWorkspaceFiles = vi.fn().mockResolvedValue(undefined);
    const grokFile = {
      path: GROK_BOT_EXPORT_PATH,
      content: JSON.stringify({
        format: "grok-bot-export",
        version: 1,
        bots: [
          {
            name: "Ada",
            instructions: "Lead ops.",
            workspace_files: [
              { path: "docs/runbook.md", content: "# Runbook" },
              { path: "notes/extra.md", content: "Extra" },
            ],
          },
        ],
      }),
    };
    const plan = await previewAgentImport(services({}), actor, {
      files: [grokFile],
      includeSecrets: false,
      skillFiles: {},
    });
    expect(plan.workspaceFiles.map((file) => file.path)).toEqual([
      "docs/runbook.md",
      "notes/extra.md",
    ]);

    await createImportedBot(services({ writeWorkspaceFiles }), actor, {
      ...input,
      files: [grokFile],
      selection: {
        instructions: ["instructions:instructions"],
        memory: [],
        skills: [],
        model: false,
        mcpServers: [],
        routines: [],
        apiKeys: [],
        leftovers: [],
        workspaceFiles: ["workspace:docs/runbook.md"],
      },
    });
    expect(writeWorkspaceFiles).toHaveBeenCalledTimes(1);
    expect(writeWorkspaceFiles).toHaveBeenCalledWith(actor, bot.id, [
      { path: "docs/runbook.md", content: "# Runbook" },
    ]);
  });

  it("rejects a file that is also a selected directory before creating the bot", async () => {
    const createBot = vi.fn();
    const paths = ["docs/a.md", "Docs"];
    const files = [
      {
        path: GROK_BOT_EXPORT_PATH,
        content: JSON.stringify({
          format: "grok-bot-export",
          version: 1,
          bots: [
            {
              name: "Ada",
              instructions: "Lead ops.",
              workspace_files: paths.map((path) => ({ path, content: "notes" })),
            },
          ],
        }),
      },
    ];
    await expect(
      createImportedBot(services({ createBot }), actor, {
        ...input,
        files,
        selection: {
          ...input.selection,
          routines: [],
          apiKeys: [],
          instructions: ["instructions:instructions"],
          workspaceFiles: paths.map((path) => `workspace:${path}`),
        },
      }),
    ).rejects.toMatchObject({ data: { reason: "workspace_file_blocked" } });
    expect(createBot).not.toHaveBeenCalled();
  });

  it("restores valid groups and reports partial failures without stopping other groups", async () => {
    const createGroup = vi.fn(async (_actor, req: { name: string; botIds: string[] }) => {
      if (req.name === "Failing") {
        throw new Error("unexpected");
      }
      return {
        id: `group-${req.name.toLowerCase()}`,
        spaceId: actor.spaceId,
        name: req.name,
        pinned: false,
        sectionId: null,
        archivedAt: null,
        members: [],
        threadId: "thread-g",
        preview: "",
        unread: false,
        updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      };
    });

    const results = await createImportedGroups(services({ createGroup }), actor, {
      groups: [
        { name: "Solo", botIds: ["bot-1"] },
        { name: "Ops", botIds: ["bot-1", "bot-2"] },
      ],
    });

    expect(results[0]).toMatchObject({
      error: "A group needs at least 2 imported bots.",
      data: { reason: "group_too_few_members" },
    });
    expect(results[1]).toMatchObject({
      group: { id: "group-ops", name: "Ops" },
    });
    expect(createGroup).toHaveBeenCalledTimes(1);
    expect(createGroup).toHaveBeenCalledWith(actor, { name: "Ops", botIds: ["bot-1", "bot-2"] });
  });
});
