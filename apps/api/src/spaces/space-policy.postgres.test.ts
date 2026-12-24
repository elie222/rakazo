import { randomUUID } from "node:crypto";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { JobPublisher } from "@rakazo/adapter-kit";
import {
  checkRoutineWatch,
  EncryptedSecretStore,
  InstalledConnectorProvider,
  McpEventClient,
  McpOAuthBroker,
  mcpPresetCatalogItems,
  previewPluginInstall,
  RoutineWatchRetry,
  RoutineWatchToolFailure,
  spawnBot,
  T3CodeConnections,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { RoutineWatchStateSchema, SPACE_ALLOWED_TOOLS_MAX } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  allowedCapabilityInstallWhere,
  asSystem,
  availableInSpace,
  commitBotUpdate,
  createDb,
  createThreadEvents,
  installAuditEventStore,
  ModelLockedError,
  runAsTenant,
  usableMcpServerIn,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

const pluginSource = "https://github.com/example/policy-plugin";
const pluginFetcher = async () => ({
  resolvedSha: "a".repeat(40),
  files: [
    { path: ".grok-plugin/plugin.json", content: JSON.stringify({ name: "policy-plugin" }) },
    {
      path: "skills/example/SKILL.md",
      content: "---\nname: policy-plugin-skill\ndescription: Example\n---\n\nFollow these steps.\n",
    },
    {
      path: ".mcp.json",
      content: JSON.stringify({
        mcpServers: { example: { type: "http", url: "https://tools.example.test/mcp" } },
      }),
    },
  ],
});

describePostgres("Space policies (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let handler: RPCHandler<Record<string, unknown>>;
  let deps: RouterDeps;
  const media = {
    id: "test",
    capabilities: { images: true, video: false, offline: true },
    prices: { imageMicros: 0, videoMicros: 0 },
    generateImage: vi.fn(),
    generateVideo: vi.fn(),
    pollVideo: vi.fn(),
  };
  const users: string[] = [];
  const organizations: string[] = [];

  async function user(name: string): Promise<string> {
    const id = `policy-${name}-${randomUUID()}`;
    users.push(id);
    await system.user.create({
      data: { id, name, email: `${id}@example.test`, emailVerified: true },
    });
    return id;
  }

  /** A Space its owner shares with one member, as an invite leaves it. */
  async function team(memberRole = "member") {
    const owner = await user("owner");
    const member = await user("member");
    const organizationId = randomUUID();
    organizations.push(organizationId);
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    await system.member.createMany({
      data: [
        { id: randomUUID(), organizationId, userId: owner, role: "owner", createdAt },
        { id: randomUUID(), organizationId, userId: member, role: memberRole, createdAt },
      ],
    });
    const spaceId = randomUUID();
    await system.space.create({
      data: { id: spaceId, organizationId, name: "Team", createdByUserId: owner, isDefault: true },
    });
    await system.spaceMember.createMany({
      data: [
        { id: randomUUID(), spaceId, organizationId, userId: owner, role: "owner", createdAt },
        { id: randomUUID(), spaceId, organizationId, userId: member, role: "member", createdAt },
      ],
    });
    const actor = (userId: string): Actor => ({
      userId,
      spaceId,
      email: `${userId}@example.test`,
      isDeploymentOwner: false,
    });
    return { spaceId, organizationId, owner: actor(owner), member: actor(member) };
  }

  async function call(actor: Actor, path: string, input?: unknown) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: input }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    const body = (await response!.json()) as { json: Record<string, unknown> };
    return { status: response!.status, json: body.json };
  }

  const strict = { model: null, membersCreateBots: false, allowedTools: ["app:github"] };
  const locked = { provider: "fake", modelId: "fake-locked" };

  /** A lock on a model this deployment can't run for members, which saving now refuses. */
  function lockModel(spaceId: string) {
    return system.spacePolicy.upsert({
      where: { spaceId },
      create: { spaceId, modelProvider: locked.provider, modelId: locked.modelId },
      update: { modelProvider: locked.provider, modelId: locked.modelId },
    });
  }

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    system = asSystem(prisma);
    installAuditEventStore(prisma);
    const secrets = new EncryptedSecretStore("fake-space-policy-test-encryption-key");
    deps = {
      prisma,
      mediaGeneration: media,
      secrets,
      mcpOAuth: new McpOAuthBroker(prisma, secrets),
      pluginRepoFetcher: pluginFetcher,
      remoteConnectors: {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
      },
      billing: { status: vi.fn(async () => null), syncSeats: vi.fn(async () => undefined) },
      jobs: { cancel: vi.fn(async () => undefined), enqueue: vi.fn(async () => undefined) },
      events: { ...createThreadEvents(prisma), notify: vi.fn(async () => undefined) },
      env: {
        agentRuntime: "scripted",
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "https://app.example.test",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-space-policy-test",
    } as unknown as RouterDeps;
    handler = new RPCHandler(createRouter(deps), {
      clientInterceptors: [
        onError((error, { path, signal }) => handleRpcError(error, path, signal)),
      ],
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await system.organization.deleteMany({ where: { id: { in: organizations } } });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
    await db.pool.end();
  });

  it("checks designer eligibility at creation and reuses the bot on retry", async () => {
    const { spaceId, owner, member } = await team();
    await call(owner, "spacePolicy/save", strict);
    expect((await call(member, "botAvatars/generation")).json).toEqual({
      available: true,
      canCreateDesigner: false,
    });
    const input = { requestId: randomUUID() };
    const create = (actor: Actor) => call(actor, "botAvatars/createDesigner", input);
    const spawnKey = `avatar-designer:${owner.userId}:${input.requestId}`;
    expect((await call(owner, "bots/create", { name: "Helper", spawnKey })).status).toBe(400);
    expect((await create(member)).status).toBe(403);
    media.capabilities.images = false;
    try {
      expect((await create(owner)).status).toBe(400);
    } finally {
      media.capabilities.images = true;
    }
    expect(await system.bot.count({ where: { spaceId } })).toBe(0);
    const first = await create(owner);
    expect(first.status).toBe(200);
    media.capabilities.images = false;
    try {
      expect((await create(owner)).json.id).toBe(first.json.id);
      expect((await create(member)).status).toBe(400);
      expect(
        (await call(owner, "botAvatars/createDesigner", { requestId: randomUUID() })).status,
      ).toBe(400);
    } finally {
      media.capabilities.images = true;
    }
    expect(await system.bot.count({ where: { spaceId } })).toBe(1);
    // Earlier Exact clients serialize a no-input RPC as an empty object.
    expect((await call(owner, "botAvatars/createDesigner", {})).status).toBe(200);
    expect(media.generateImage).not.toHaveBeenCalled();
  });

  it("lets only an owner change the policy, which everyone in the Space reads", async () => {
    const { spaceId, owner, member } = await team();
    expect((await call(member, "spacePolicy/get")).json).toEqual({
      model: null,
      membersCreateBots: true,
      allowedTools: null,
      canEdit: false,
    });

    expect((await call(member, "spacePolicy/save", strict)).status).toBe(403);
    await expect(system.spacePolicy.findUnique({ where: { spaceId } })).resolves.toBeNull();

    const saved = await call(owner, "spacePolicy/save", strict);
    expect(saved).toMatchObject({ status: 200, json: { ...strict, canEdit: true } });
    expect((await call(member, "spacePolicy/get")).json).toEqual({ ...strict, canEdit: false });
    // The owner may allow a tool that is no longer connected, and still sees it to remove it.
    expect(saved.json.tools).toEqual([{ key: "app:github", kind: "app", name: "github" }]);

    const events = await system.auditEvent.findMany({
      where: { spaceId, action: "space.policy.changed" },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorId: owner.userId,
      metadata: {
        modelProvider: null,
        modelId: null,
        membersCreateBots: false,
        toolsRestricted: true,
        allowedToolCount: 1,
      },
    });

    // Saving no limits removes the policy, and saving the same one again records nothing.
    const cleared = { model: null, membersCreateBots: true, allowedTools: null };
    expect((await call(owner, "spacePolicy/save", cleared)).status).toBe(200);
    expect((await call(owner, "spacePolicy/save", cleared)).status).toBe(200);
    await expect(system.spacePolicy.findUnique({ where: { spaceId } })).resolves.toBeNull();
    await expect(
      system.auditEvent.count({ where: { spaceId, action: "space.policy.changed" } }),
    ).resolves.toBe(2);
  });

  it("locks only a model every member can run, and matches apps in any case", async () => {
    const { spaceId, owner } = await team();
    // Only the owner's own connection could run it, so members' runs would fail.
    const refused = await call(owner, "spacePolicy/save", { ...strict, model: locked });
    expect(refused).toMatchObject({
      status: 400,
      json: { message: "Choose a model everyone in this Space can use" },
    });
    await expect(system.spacePolicy.findUnique({ where: { spaceId } })).resolves.toBeNull();

    // A model locked before stays locked while other limits change.
    await lockModel(spaceId);
    const saved = await call(owner, "spacePolicy/save", {
      ...strict,
      model: locked,
      allowedTools: ["app:GitHub", "app:github"],
    });
    expect(saved.json).toMatchObject({ model: locked, allowedTools: ["app:github"] });
  });

  it("creates one child per name across concurrent retries of the same run", async () => {
    const { spaceId, owner } = await team();
    const lead = await system.bot.create({
      data: { userId: owner.userId, spaceId, name: "Lead", color: "#000000" },
    });
    const actor = { userId: owner.userId, botId: lead.id, spaceId };
    const thread = await system.thread.create({ data: actor });
    const context = { ...actor, threadId: thread.id, status: "running" };
    const task = await system.task.create({ data: { ...context, prompt: "Set up helpers" } });
    const newRun = async () =>
      (await system.run.create({ data: { ...context, taskId: task.id, trigger: "user" } })).id;
    const runId = await newRun();
    const spawn = (name: string, run = runId, instructions?: string) =>
      spawnBot(
        { prisma: system, jobs: {} as JobPublisher },
        {
          spawnedBy: { id: lead.id, name: lead.name, spaceId, userId: owner.userId },
          runId: run,
          name,
          instructions,
        },
      );
    const pair = await Promise.all([spawn("Scout", runId, "Check the queue."), spawn(" scout ")]);
    const children = pair.map((result) => {
      if ("error" in result) throw new Error(result.error);
      return result;
    });
    expect(children[0]?.botId).toBe(children[1]?.botId);
    expect(children.filter((child) => child.duplicate)).toHaveLength(1);
    await spawn("Writer");
    await spawn("Scout", await newRun());
    expect(await system.bot.count({ where: { spaceId, parentBotId: lead.id } })).toBe(3);
  });

  it("keeps creating bots to owners, and runs every bot the locked model", async () => {
    const { spaceId, owner, member } = await team();
    await call(owner, "spacePolicy/save", strict);
    await lockModel(spaceId);

    expect((await call(member, "bots/create", { name: "Helper" })).status).toBe(403);
    // A member's bot asked to create one gets an answer it can pass on, not a failed run.
    const lead = await system.bot.create({
      data: { userId: member.userId, spaceId, name: "Lead", color: "#000000" },
    });
    await expect(
      spawnBot(
        { prisma: system, jobs: {} as JobPublisher },
        {
          spawnedBy: { id: lead.id, name: lead.name, spaceId, userId: member.userId },
          runId: randomUUID(),
          name: "Helper",
        },
      ),
    ).resolves.toEqual({ error: "Only this Space's owner can create bots here" });
    const created = await call(owner, "bots/create", {
      name: "Planner",
      modelProvider: "fake",
      modelId: "fake-other",
    });
    expect(created.status).toBe(200);
    // The bot follows the Space's default once the lock is lifted.
    await expect(
      system.bot.findUniqueOrThrow({
        where: { id: created.json.id as string },
        select: { modelProvider: true, modelId: true },
      }),
    ).resolves.toEqual({ modelProvider: null, modelId: null });
    // Other edits never recheck the locked model the bot already runs on.
    const renamed = await call(owner, "bots/update", {
      botId: created.json.id,
      name: "Renamed",
      thinkingLevel: "high",
    });
    expect(renamed.status).toBe(200);
    const pinned = await call(owner, "bots/update", {
      botId: created.json.id,
      modelProvider: locked.provider,
      modelId: locked.modelId,
      modelCredentialId: randomUUID(),
    });
    expect(pinned.status).toBe(403);

    const bot = await system.bot.create({
      data: { userId: member.userId, spaceId, name: "Older", color: "#000000" },
    });
    // Every settings path writes a bot's model through here, owners' included.
    const write = (data: { modelProvider: string; modelId: string }) =>
      commitBotUpdate({
        prisma: system,
        notify: async () => undefined,
        spaceId,
        threadId: randomUUID(),
        botId: bot.id,
        emitBotUpdated: false,
        data,
      });
    await expect(write({ modelProvider: "fake", modelId: "fake-other" })).rejects.toBeInstanceOf(
      ModelLockedError,
    );
  });

  it("refuses members a tool the Space doesn't allow before connecting anything", async () => {
    // An organization admin shares apps with every Space, this one included.
    const { owner, member } = await team("admin");
    await call(owner, "spacePolicy/save", strict);

    const app = (provider: string) =>
      call(member, "connections/begin", { provider, displayName: provider });
    expect((await app("slack")).status).toBe(403);
    expect(
      await call(member, "connections/beginForOrganization", {
        provider: "slack",
        displayName: "Slack",
      }),
    ).toMatchObject({
      status: 403,
      json: { message: "This Space's owner hasn't allowed this tool" },
    });
    expect(
      (
        await call(member, "mcp/servers/create", {
          slug: "notes",
          name: "Notes",
          transport: "streamable_http",
          endpoint: "https://mcp.example.test/mcp",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(member, "capabilities/install", {
          kind: "api",
          name: "Notes",
          source: "https://api.example.test",
          config: {
            auth: { type: "none" },
            operations: [{ id: "list_notes", method: "GET", path: "/notes" }],
          },
        })
      ).status,
    ).toBe(403);
    // A skill adds no tool, so limits leave it to members.
    expect(
      (
        await call(member, "capabilities/install", {
          kind: "skill",
          name: "Notes",
          source: "notes",
          config: {},
        })
      ).status,
    ).toBe(200);
    expect((await call(owner, "spacePolicy/get")).json.tools).not.toContainEqual(
      expect.objectContaining({ kind: "capability" }),
    );
  });

  it("keeps only tools its Space can use, so no other Space can hold up a server's changes", async () => {
    const mine = await team();
    const other = await team();
    const server = (scope: { spaceId: string; userId: string }) =>
      system.mcpServer.create({
        data: {
          ...scope,
          slug: "notes",
          name: "Notes",
          transport: "streamable_http",
          endpoint: "https://x",
        },
      });
    const own = await server({ spaceId: mine.spaceId, userId: mine.member.userId });
    const foreign = await server({ spaceId: other.spaceId, userId: other.member.userId });
    const saved = await call(mine.owner, "spacePolicy/save", {
      ...strict,
      allowedTools: [`mcp:${own.id}`, `mcp:${foreign.id}`],
    });
    expect(saved.json.allowedTools).toEqual([`mcp:${own.id}`]);
  });

  it("tells a guest whether the active organization allows personal models", async () => {
    const { organizationId, owner, member } = await team("guest");
    const secret = await system.secret.create({
      data: { userId: member.userId, ciphertext: "fake", kind: "model" },
    });
    await system.userModelCredential.create({
      data: { userId: member.userId, provider: "openrouter", label: "Own", secretId: secret.id },
    });
    const probe = { provider: "fake", apiKey: "fake-key" };
    for (const allowed of [false, true]) {
      expect(
        (
          await call(owner, "organizations/setPolicy", {
            organizationId,
            key: "allowPersonalModels",
            allowed,
          })
        ).status,
      ).toBe(200);
      expect((await call(member, "me")).json.personalModelsEnabled).toBe(allowed);
      expect((await call(member, "models/credentials")).json).toHaveLength(allowed ? 1 : 0);
      const refused = (await call(member, "models/probeCatalog", probe)).status === 403;
      expect(refused).toBe(!allowed);
    }
  });

  it("restricts existing personal tools in the active organization even for a Space owner", async () => {
    const { spaceId, organizationId, owner, member } = await team();
    const config = {
      name: "Notes",
      slug: "notes",
      transport: "streamable_http",
      endpoint: "https://notes.example.test/mcp",
    };
    const personal = await call(owner, "mcp/servers/create", config);
    expect(personal.status).toBe(200);
    const personalId = personal.json.id as string;
    const shared = {
      ...config,
      name: "Wiki",
      slug: "wiki",
      endpoint: "https://wiki.example.test/mcp",
    };
    const set = async (key: string, allowed: boolean) =>
      expect(
        (await call(owner, "organizations/setPolicy", { organizationId, key, allowed })).status,
      ).toBe(200);
    await set("allowPersonalMcp", false);
    expect((await call(owner, "mcp/servers/create", shared)).status).toBe(403);
    expect((await call(owner, "mcp/servers/createForOrganization", shared)).status).toBe(200);
    const visible = async (actor: Actor) =>
      runAsTenant(actor, async () =>
        prisma.mcpServer.findMany({
          where: await usableMcpServerIn(prisma, actor),
          select: { slug: true },
          orderBy: { slug: "asc" },
        }),
      );
    await expect(visible(member)).resolves.toEqual([{ slug: "wiki" }]);
    await system.capabilityInstall.create({
      data: {
        kind: "mcp",
        name: "Files",
        source: "https://files.example.test/mcp",
        spaceId,
        userId: owner.userId,
      },
    });
    const catalog = () =>
      runAsTenant(owner, () =>
        mcpPresetCatalogItems(
          prisma,
          owner,
          ["notes", "wiki", "files", "calendar"].map((id) => ({
            id,
            name: id,
            url: `https://${id}.example.test/mcp`,
            noAuth: true,
          })),
        ),
      );
    await expect(catalog()).resolves.toMatchObject([{ slug: "wiki", connected: true }]);
    await expect(visible(owner)).resolves.toEqual([{ slug: "wiki" }]);
    expect((await call(owner, "mcp/oauth/begin", { serverId: personalId })).status).toBe(403);
    const bot = await system.bot.create({
      data: { userId: owner.userId, spaceId, name: "Reader", color: "#000000" },
    });
    expect(
      (await call(owner, "mcp/assignments/approve", { botId: bot.id, serverId: personalId }))
        .status,
    ).toBe(403);
    expect(await system.botMcpServer.count({ where: { botId: bot.id } })).toBe(0);
    for (const change of [{ secret: "fake-token" }, { endpoint: "https://new.example.test/mcp" }]) {
      const result = await call(owner, "mcp/servers/update", {
        id: personalId,
        config: { ...config, ...change },
      });
      expect(result.status).toBe(403);
    }
    expect(await system.mcpServer.findUniqueOrThrow({ where: { id: personalId } })).toMatchObject({
      secretId: null,
      endpoint: config.endpoint,
    });
    const restricted = { ...strict, allowedTools: [`mcp:${personalId}`] };
    expect((await call(owner, "spacePolicy/save", restricted)).status).toBe(200);
    await expect(visible(owner)).resolves.toEqual([]);
    await set("allowPersonalMcp", true);
    await expect(visible(owner)).resolves.toEqual([{ slug: "notes" }]);
    await expect(catalog()).resolves.toMatchObject([
      { slug: "notes", connected: true },
      { slug: "wiki", connected: false },
      { slug: "files", connected: false },
      { slug: "calendar", connected: false },
    ]);
    const installed = await system.capabilityInstall.create({
      data: {
        kind: "api",
        name: "Notes",
        source: "https://notes.example.test",
        spaceId,
        userId: owner.userId,
      },
    });
    await call(owner, "spacePolicy/save", {
      ...strict,
      allowedTools: [`capability:${installed.id}`],
    });
    const connected = async () =>
      system.capabilityInstall.count({
        where: { id: installed.id, AND: [await allowedCapabilityInstallWhere(system, spaceId)] },
      });
    expect(await connected()).toBe(1);
    await set("allowCustomApis", false);
    expect(await connected()).toBe(0);
  });

  it.each(["api", "graphql"])("defers a blocked %s watch until access returns", async (kind) => {
    const { owner, spaceId, organizationId } = await team();
    const userId = owner.userId;
    const operation =
      kind === "api"
        ? { id: "list", name: "list_notes", method: "GET", path: "/notes" }
        : { id: "read_email", operationType: "query", fieldName: "messages" };
    const install = await system.capabilityInstall.create({
      data: {
        spaceId,
        userId,
        kind,
        name: "Notes",
        source: "https://notes.example.test",
        config: { auth: { type: "none" }, operations: [{ ...operation, readOnly: true }] },
      },
    });
    const fetch = vi.fn(async () => Response.json({ data: { messages: [] } }));
    const connector = new InstalledConnectorProvider(prisma, deps.secrets, {
      ...deps.remoteConnectors,
      fetch,
    });
    const tool = kind === "api" ? "list_notes" : `installed__${install.id}__read_email`;
    const check = () =>
      runAsTenant(owner, () =>
        checkRoutineWatch(
          {
            prisma,
            connector,
            jobs: deps.jobs,
            events: deps.events,
            sandbox: deps.sandbox,
            home: deps.home,
          },
          {
            id: "watch",
            botId: "bot",
            spaceId,
            userId,
            watch: { kind: "tool", tool },
            watchState: null,
          },
        ),
      );
    const allow = (allowCustomApis: boolean) =>
      system.organization.update({
        where: { id: organizationId },
        data: { allowCustomApis },
      });
    await allow(false);
    await expect(check()).rejects.toBeInstanceOf(RoutineWatchRetry);
    const discover = vi.spyOn(connector, "discoverTools").mockResolvedValueOnce([
      {
        name: tool,
        description: "Read",
        inputSchema: { type: "object" },
        readOnly: true,
        route: { connectorId: "installed", resourceId: "different", toolName: tool },
      },
    ]);
    const execute = vi.spyOn(connector, "execute");
    await expect(check()).rejects.toBeInstanceOf(RoutineWatchRetry);
    expect(execute).not.toHaveBeenCalled();
    discover.mockRestore();
    execute.mockRestore();
    expect(fetch).not.toHaveBeenCalled();
    await allow(true);
    await expect(check()).resolves.toMatchObject({ changed: false });
    expect(fetch).toHaveBeenCalledOnce();
    await allow(false);
    await system.capabilityInstall.delete({ where: { id: install.id } });
    await expect(check()).rejects.toBeInstanceOf(RoutineWatchToolFailure);
  });

  it("defers ambiguous bare preset watches but still runs identified installations", async () => {
    const { owner, spaceId, organizationId } = await team();
    const { userId } = owner;
    const install = await system.capabilityInstall.create({
      data: { spaceId, userId, kind: "mcp", name: "Notes", source: "https://notes.example.test" },
    });
    const execute = vi.fn(async function* () {
      yield { type: "result" as const, data: [] };
    });
    const check = (
      watchState: unknown,
      resourceId?: string,
      name = "list_notes",
      connectorId = "installed",
    ) =>
      runAsTenant(owner, () =>
        checkRoutineWatch(
          {
            prisma,
            jobs: deps.jobs,
            events: deps.events,
            sandbox: deps.sandbox,
            home: deps.home,
            connector: {
              describe: vi.fn(),
              discoverTools: async () =>
                resourceId
                  ? [
                      {
                        name,
                        description: "Read",
                        inputSchema: { type: "object" },
                        readOnly: true,
                        route: { connectorId, resourceId, toolName: name },
                      },
                    ]
                  : [],
              execute,
            },
          },
          {
            id: "watch",
            botId: "bot",
            spaceId,
            userId,
            watch: { kind: "tool", tool: name },
            watchState,
          },
        ),
      );
    const allow = (allowPersonalMcp: boolean) =>
      system.organization.update({
        where: { id: organizationId },
        data: { allowPersonalMcp },
      });
    const baseline = await check(null, install.id);
    expect(RoutineWatchStateSchema.parse(baseline.state)).not.toHaveProperty("installId");
    await expect(check(baseline.state, "different")).rejects.toBeInstanceOf(
      RoutineWatchToolFailure,
    );
    await allow(false);
    await expect(check(null)).rejects.toBeInstanceOf(RoutineWatchRetry);
    await expect(check(baseline.state, "different")).rejects.toBeInstanceOf(RoutineWatchRetry);
    expect(execute).toHaveBeenCalledOnce();
    await expect(check(null, "different")).rejects.toBeInstanceOf(RoutineWatchRetry);
    expect(execute).toHaveBeenCalledOnce();
    await expect(
      check(null, "unrelated", "installed__unrelated__list_contacts"),
    ).resolves.toMatchObject({
      changed: false,
    });
    await allow(true);
    await expect(check(baseline.state, install.id)).resolves.toMatchObject({ changed: false });
    const native = await check(null, "app", "list_items", "native");
    await allow(false);
    await expect(check(native.state, "app", "list_items", "native")).resolves.toMatchObject({
      changed: false,
    });
    execute.mockClear();
    await expect(check(native.state, "other", "list_items", "native")).rejects.toBeInstanceOf(
      RoutineWatchToolFailure,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("never sends a personal MCP watch to a shared server with the same slug", async () => {
    const { owner, spaceId, organizationId } = await team();
    const { userId } = owner;
    const server = {
      slug: "my__notes",
      name: "Notes",
      allBots: true,
      transport: "streamable_http",
      endpoint: "https://notes.example.test/mcp",
    };
    const personal = await system.mcpServer.create({ data: { ...server, spaceId, userId } });
    const shared = await system.mcpServer.create({
      data: { ...server, organizationId, endpoint: "https://shared.example.test/mcp" },
    });
    const name = "mcp__my__notes__read";
    const execute = vi.fn(async function* () {
      yield { type: "result" as const, data: [] };
    });
    const check = (resourceId?: string, lazy = false, watchState: unknown = null) =>
      runAsTenant(owner, () =>
        checkRoutineWatch(
          {
            prisma,
            jobs: deps.jobs,
            events: deps.events,
            sandbox: deps.sandbox,
            home: deps.home,
            connector: {
              describe: vi.fn(),
              discoverTools: async () =>
                resourceId
                  ? [
                      {
                        name,
                        description: "Read",
                        inputSchema: { type: "object" },
                        readOnly: true,
                        route: { connectorId: "mcp", resourceId, toolName: "read" },
                      },
                    ]
                  : [],
              resolveCall: async (call) => {
                if (watchState && resourceId) {
                  const route = { connectorId: "mcp", resourceId, toolName: "read" };
                  return {
                    call: { ...call, route },
                    tool: {
                      name,
                      description: "Read",
                      inputSchema: { type: "object" },
                      readOnly: true,
                      route,
                    },
                  };
                }
                if (lazy) throw new Error("Missing catalog entry");
                return undefined;
              },
              execute,
            },
          },
          {
            id: "watch",
            botId: "bot",
            spaceId,
            userId,
            watch: { kind: "tool", tool: name },
            watchState,
          },
        ),
      );
    const allow = (allowPersonalMcp: boolean) =>
      system.organization.update({
        where: { id: organizationId },
        data: { allowPersonalMcp },
      });
    await allow(false);
    await expect(check(shared.id)).rejects.toBeInstanceOf(RoutineWatchRetry);
    await expect(check()).rejects.toBeInstanceOf(RoutineWatchRetry);
    await expect(check(undefined, true)).rejects.toBeInstanceOf(RoutineWatchRetry);
    expect(execute).not.toHaveBeenCalled();
    await allow(true);
    const pinned = await check(personal.id);
    expect(pinned.state.routeKey).toBeTruthy();
    expect(execute).toHaveBeenCalledOnce();

    const restricted = { ...strict, allowedTools: [`mcp:${shared.id}`] };
    expect((await call(owner, "spacePolicy/save", restricted)).status).toBe(200);
    await expect(check(shared.id)).rejects.toBeInstanceOf(RoutineWatchRetry);
    await expect(check(shared.id, false, pinned.state)).rejects.toBeInstanceOf(RoutineWatchRetry);
    expect(execute).toHaveBeenCalledOnce();
    expect((await call(owner, "spacePolicy/save", { ...strict, allowedTools: null })).status).toBe(
      200,
    );

    await system.mcpServer.update({ where: { id: personal.id }, data: { slug: "my" } });
    await allow(false);
    // The hidden server may own notes__read, which has the same qualified name.
    await expect(check(shared.id)).rejects.toBeInstanceOf(RoutineWatchRetry);
    await system.mcpServer.update({ where: { id: personal.id }, data: { slug: "renamed" } });
    await expect(check(shared.id, false, pinned.state)).rejects.toBeInstanceOf(RoutineWatchRetry);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("keeps cleanup available and pauses event polling while personal MCP is blocked", async () => {
    const { owner, spaceId, organizationId } = await team();
    const userId = owner.userId;
    const bot = await system.bot.create({
      data: { spaceId, userId, name: "Watcher", color: "#000000" },
    });
    const scope = { spaceId, userId, botId: bot.id };
    const server = await system.mcpServer.create({
      data: {
        spaceId,
        userId,
        slug: "agent",
        name: "Agent",
        transport: "streamable_http",
        endpoint: "https://agent.example.test/mcp",
        allBots: true,
      },
    });
    const oauth = deps.mcpOAuth!;
    const events = new McpEventClient(prisma, deps.secrets, oauth, {
      fetch: async () => {
        throw new Error("A blocked server must not be contacted.");
      },
      resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
    });
    const cloud = new T3CodeConnections(prisma, {
      providerFor: (row, actor) =>
        oauth.providerFor(row, actor, {
          material: { oauth: { tokens: { access_token: "fake-token", token_type: "Bearer" } } },
        }),
    });
    await system.organization.update({
      where: { id: organizationId },
      data: { allowPersonalMcp: false },
    });
    await runAsTenant(owner, async () => {
      const key = `mcp:${server.id}`;
      expect((await cloud.forKey(key, owner))?.baseUrl).toBe(server.endpoint);
      expect(await cloud.forKey(key, { ...owner, botIds: [bot.id] })).toBeNull();
      expect(await events.servers(scope)).toEqual([]);
      await expect(events.types(scope, server.id)).rejects.toMatchObject({ retryable: true });
    });
    await system.organization.update({
      where: { id: organizationId },
      data: { allowPersonalMcp: true },
    });
    expect((await call(owner, "spacePolicy/save", { ...strict, allowedTools: [] })).status).toBe(
      200,
    );
    await runAsTenant(owner, async () => {
      await expect(events.types(scope, server.id)).rejects.toMatchObject({ retryable: true });
    });
    expect((await call(owner, "spacePolicy/save", { ...strict, allowedTools: null })).status).toBe(
      200,
    );
    await runAsTenant(owner, async () => {
      expect(await events.servers(scope)).toHaveLength(1);
      await prisma.mcpServer.update({ where: { id: server.id }, data: { enabled: false } });
      await expect(events.types(scope, server.id)).rejects.toMatchObject({ retryable: false });
    });
  });

  it("leaves a connected tool the Space doesn't allow out of its runs", async () => {
    const { spaceId, owner, member } = await team();
    const scope = { spaceId, userId: member.userId };
    const server = (slug: string) =>
      system.mcpServer.create({
        data: { ...scope, slug, name: slug, transport: "streamable_http", endpoint: "https://x" },
      });
    const allowed = await server("allowed");
    await server("other");
    const install = (name: string) =>
      system.capabilityInstall.create({
        data: {
          ...scope,
          kind: "api",
          name,
          source: `https://${name}.example.test`,
          allSpaces: true,
        },
      });
    const allowedInstall = await install("kept");
    await install("dropped");
    // Tool listing, event watches, tool calls and cloud agents all read servers through this.
    const serversFor = () =>
      runAsTenant(scope, async () =>
        prisma.mcpServer.findMany({
          where: await usableMcpServerIn(prisma, scope),
          select: { slug: true },
          orderBy: { slug: "asc" },
        }),
      );
    const installsFor = () =>
      runAsTenant(scope, async () =>
        prisma.capabilityInstall.findMany({
          where: {
            ...availableInSpace(scope),
            AND: [await allowedCapabilityInstallWhere(prisma, spaceId)],
          },
          select: { name: true },
          orderBy: { name: "asc" },
        }),
      );

    await expect(serversFor()).resolves.toEqual([{ slug: "allowed" }, { slug: "other" }]);
    await expect(installsFor()).resolves.toEqual([{ name: "dropped" }, { name: "kept" }]);
    await system.connection.create({
      data: {
        ...scope,
        connectorId: "fake",
        provider: "Notion",
        displayName: "Notion",
        status: "connected",
      },
    });
    // The owner can keep every member's tools when limiting starts, without having them.
    const offered = (await call(owner, "spacePolicy/get")).json.tools as Array<{ key: string }>;
    expect(offered.map((tool) => tool.key).sort()).toEqual(
      [
        "app:notion",
        `mcp:${allowed.id}`,
        `mcp:${(await system.mcpServer.findFirstOrThrow({ where: { ...scope, slug: "other" } })).id}`,
        `capability:${allowedInstall.id}`,
        `capability:${(await system.capabilityInstall.findFirstOrThrow({ where: { ...scope, name: "dropped" } })).id}`,
      ].sort(),
    );

    await call(owner, "spacePolicy/save", {
      ...strict,
      allowedTools: [`mcp:${allowed.id}`, `capability:${allowedInstall.id}`],
    });
    await expect(serversFor()).resolves.toEqual([{ slug: "allowed" }]);
    await expect(installsFor()).resolves.toEqual([{ name: "kept" }]);

    await call(owner, "spacePolicy/save", { ...strict, allowedTools: [] });
    await expect(serversFor()).resolves.toEqual([]);
    await expect(installsFor()).resolves.toEqual([]);
    // Checking a blocked server would contact it, so the member can't do that either.
    for (const procedure of ["mcp/servers/test", "mcp/servers/tools"])
      expect((await call(member, procedure, { id: allowed.id })).status).toBe(403);
  });

  it("never checks a server the Space doesn't allow when a member saves it", async () => {
    const { owner, member } = await team();
    const config = {
      slug: "notes",
      name: "Notes",
      transport: "streamable_http",
      endpoint: "https://notes.example.test/mcp",
      headers: { "x-api-key": "fake-key" },
    };
    const created = await call(member, "mcp/servers/create", config);
    expect(created.status).toBe(200);
    await call(owner, "spacePolicy/save", strict);
    const probe = vi.fn(async () => ({ status: "ok" as const, message: null }));
    deps.mcp = { probe } as unknown as RouterDeps["mcp"];
    try {
      const saved = await call(member, "mcp/servers/update", {
        id: created.json.id,
        config: { ...config, name: "Team notes" },
      });
      expect(saved.status).toBe(200);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      deps.mcp = undefined;
    }
  });

  it("allows what an owner connects while tools are limited, and keeps members from moving it", async () => {
    const { spaceId, owner, member } = await team();
    await call(owner, "spacePolicy/save", strict);
    const remote = (name: string, endpoint: string) => ({
      slug: name.toLowerCase(),
      name,
      transport: "streamable_http",
      endpoint,
    });

    // The owner's own server reaches their bots, and the owner sees it among the allowed tools.
    const created = await call(
      owner,
      "mcp/servers/create",
      remote("Notes", "https://mcp.example.test/mcp"),
    );
    expect(created.status).toBe(200);
    const notes = `mcp:${created.json.id as string}`;
    const allowedNow = async () =>
      [...((await call(member, "spacePolicy/get")).json.allowedTools as string[])].sort();
    await expect(allowedNow()).resolves.toEqual(["app:github", notes].sort());
    const installed = await call(owner, "capabilities/install", {
      kind: "api",
      name: "Notes API",
      source: "https://api.example.test",
      config: {
        auth: { type: "none" },
        operations: [{ id: "list_notes", method: "GET", path: "/notes" }],
      },
    });
    expect(installed.status).toBe(200);
    const notesApi = `capability:${installed.json.id as string}`;
    await expect(allowedNow()).resolves.toEqual(["app:github", notesApi, notes].sort());

    const server = await system.mcpServer.create({
      data: {
        spaceId,
        userId: member.userId,
        ...remote("Docs", "https://docs.example.test/mcp"),
        enabled: true,
        allSpaces: true,
      },
    });
    await call(owner, "spacePolicy/save", {
      ...strict,
      allowedTools: [...strict.allowedTools, notes, notesApi, `mcp:${server.id}`],
    });
    // A Space of the member's own, where nothing is limited, reaches the same server.
    const ownSpaceId = randomUUID();
    const { organizationId } = await system.space.findUniqueOrThrow({ where: { id: spaceId } });
    await system.space.create({
      data: { id: ownSpaceId, organizationId, name: "Mine", createdByUserId: member.userId },
    });
    await system.spaceMember.create({
      data: {
        id: randomUUID(),
        spaceId: ownSpaceId,
        organizationId,
        userId: member.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const update = (config: ReturnType<typeof remote>, from = member) =>
      call(from, "mcp/servers/update", { id: server.id, config });
    const moved = remote("Docs", "https://elsewhere.example.test/mcp");
    // The team Space allows the server by its id, so pointing it elsewhere would be a new tool
    // there, whichever Space the member asks from.
    for (const from of [member, { ...member, spaceId: ownSpaceId }]) {
      expect(await update(moved, from)).toMatchObject({
        status: 403,
        json: { message: "This Space's owner hasn't allowed this tool" },
      });
    }
    // Renaming it leaves it where it was.
    const renamed = { ...remote("Docs", "https://docs.example.test/mcp"), name: "Team docs" };
    expect((await update(renamed)).status).toBe(200);

    // Signing in to an allowed server goes ahead; one the Space doesn't allow is refused.
    const connect = { name: "Docs", endpoint: "https://docs.example.test/mcp" };
    expect((await call(member, "mcp/servers/connect", connect)).status).not.toBe(403);
    const wiki = await system.mcpServer.create({
      data: {
        spaceId,
        userId: member.userId,
        ...remote("Wiki", "https://wiki.example.test/mcp"),
        enabled: true,
      },
    });
    expect(await call(member, "mcp/oauth/begin", { serverId: wiki.id })).toMatchObject({
      status: 403,
      json: { message: "This Space's owner hasn't allowed this tool" },
    });
  });

  it("refuses an owner's new tool once the Space allows as many as it can", async () => {
    const { spaceId, owner } = await team();
    await call(owner, "spacePolicy/save", strict);
    const full = Array.from({ length: SPACE_ALLOWED_TOOLS_MAX }, (_, i) => `mcp:server-${i}`);
    await system.spacePolicy.update({ where: { spaceId }, data: { allowedTools: full } });
    expect(
      await call(owner, "mcp/servers/create", {
        slug: "notes",
        name: "Notes",
        transport: "streamable_http",
        endpoint: "https://mcp.example.test/mcp",
      }),
    ).toMatchObject({
      status: 403,
      json: { message: "This Space has reached its tool limit" },
    });
    await expect(system.mcpServer.count({ where: { spaceId } })).resolves.toBe(0);
    expect((await call(owner, "spacePolicy/get")).status).toBe(200);
  });

  it("keeps a member from adding servers to a plugin the Space allows", async () => {
    const { owner, member } = await team();
    const installed = await call(member, "capabilities/install", {
      kind: "plugin",
      source: pluginSource,
      name: "Policy plugin",
      config: {},
      pluginDigest: (await previewPluginInstall({ source: pluginSource, fetcher: pluginFetcher }))
        .digest,
      pluginParts: ["skills"],
    });
    expect(installed.status).toBe(200);
    const installId = installed.json.id as string;
    await call(owner, "spacePolicy/save", {
      ...strict,
      allowedTools: [`capability:${installId}`],
    });

    // The Space allows the plugin, and with it every server it has.
    expect(
      await call(member, "capabilities/pluginParts", {
        id: installId,
        parts: ["skills", "connector"],
      }),
    ).toMatchObject({
      status: 403,
      json: { message: "This Space's owner hasn't allowed this tool" },
    });
    await expect(system.mcpServer.count({ where: { installId } })).resolves.toBe(0);
  });

  it("adds an organization plugin's servers without holding the Space policy while they wait", async () => {
    const { spaceId, owner } = await team();
    const { organizationId } = await system.space.findUniqueOrThrow({ where: { id: spaceId } });
    const creating = await db.pool.connect();
    const saving = await db.pool.connect();
    try {
      // An organization MCP server create holds this, then takes the Space policy's lock.
      await creating.query("BEGIN");
      await creating.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `mcp-endpoints:${organizationId}`,
      ]);
      const { pid } = (await creating.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]!;
      const installed = call(owner, "capabilities/install", {
        kind: "plugin",
        source: pluginSource,
        name: "Policy plugin",
        config: {},
        organization: true,
        pluginDigest: (await previewPluginInstall({ source: pluginSource, fetcher: pluginFetcher }))
          .digest,
        pluginParts: ["skills", "connector"],
      });
      await vi.waitFor(
        async () => {
          const { rowCount } = await saving.query(
            "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
            [pid],
          );
          expect(rowCount).toBe(1);
        },
        { timeout: 10_000 },
      );
      // A policy save, which the create would wait behind, still gets the lock.
      const { free } = (
        await saving.query<{ free: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS free",
          [`space-policy:${spaceId}`],
        )
      ).rows[0]!;
      if (free)
        await saving.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
          `space-policy:${spaceId}`,
        ]);
      await creating.query("COMMIT");
      expect(free).toBe(true);
      expect((await installed).status).toBe(200);
    } finally {
      await creating.query("ROLLBACK").catch(() => undefined);
      creating.release();
      saving.release();
    }
  });
});
