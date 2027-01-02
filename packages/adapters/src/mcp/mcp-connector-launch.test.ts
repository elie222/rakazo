import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { deferred } from "@rakazo/core/test-async";
import { getLogger } from "@rakazo/logging";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_MS,
  McpConnector,
  mcpStdioOptionsFromEnv,
} from "./mcp-connector.js";
import * as installer from "./mcp-package-installer.js";
import { mcpPackageDir } from "./mcp-package-installer.js";
import { McpSession } from "./mcp-transport.js";
import { McpSessions } from "./sessions/mcp-sessions.js";

// No server is shared with every agent, so only assignments reach a bot.
const NO_SHARED_SERVERS = { findMany: async () => [], findFirst: async () => null };

/** A dependency-free stdio MCP server: one `hello` tool that echoes its launch arguments. */
const SERVER_SOURCE = `#!/bin/sh
if [ -n "$SILENT" ]; then
  exec cat >/dev/null
fi
if [ -n "$FAIL_LOUDLY" ]; then
  printf 'auth failed for %s as %s\\n' "$MAIL_API_KEY" "$MAIL_ACCOUNT" >&2
  exit 1
fi
args="$*"
q='"'
while IFS= read -r line; do
  case "$line" in
    *'"id":'*)
      rest=\${line#*"\${q}id\${q}:"}
      id=\${rest%%,*}
      id=\${id%%\\}*}
      ;;
    *) continue ;;
  esac
  case "$line" in
    *'"method":"initialize"'*)
      pv=\${line#*"\${q}protocolVersion\${q}:\${q}"}
      pv=\${pv%%"\${q}"*}
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"%s","capabilities":{"tools":{}},"serverInfo":{"name":"demo","version":"1"}}}\\n' "$id" "$pv"
      ;;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"hello","inputSchema":{"type":"object"}}]}}\\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"hi %s"}]}}\\n' "$id" "$args"
      ;;
    *)
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\\n' "$id"
      ;;
  esac
done
`;

const SPEC = "@demo/mail-mcp@1.0.0";

/** What a finished install leaves behind, without running npm. */
async function publishPackage(root: string): Promise<void> {
  const dir = mcpPackageDir(SPEC, root);
  const packageDir = join(dir, "node_modules", "@demo", "mail-mcp");
  await mkdir(packageDir, { recursive: true });
  await writeFile(
    join(packageDir, "package.json"),
    JSON.stringify({ name: "@demo/mail-mcp", version: "1.0.0", bin: { "mail-mcp": "server.js" } }),
  );
  await writeFile(join(packageDir, "server.js"), SERVER_SOURCE);
  await chmod(join(packageDir, "server.js"), 0o755);
  await writeFile(join(dir, ".ready"), "{}\n");
}

const SERVER = {
  id: "server-1",
  slug: "mail",
  name: "Mail",
  transport: "stdio",
  command: "npx",
  args: ["-y", SPEC, "--region", "eu"],
  endpoint: null,
  secretId: "secret-1",
  enabled: true,
  revision: 1,
};

function contextFor(botId = "bot-1") {
  return {
    operationId: "test",
    traceId: "test",
    spaceId: "w1",
    userId: "u1",
    botId,
    signal: new AbortController().signal,
  } as never;
}

describe("MCP connector managed stdio launch", () => {
  const roots: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  afterAll(async () => {
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function createHarness() {
    const root = await mkdtemp(join(tmpdir(), "rakazo-mcp-launch-"));
    roots.push(root);
    let env: Record<string, string> = {};
    let args: string[] | undefined;
    type UpdateManyArgs = {
      where?: { revision?: number; healthStatus?: string; healthCheckedAt?: Date };
      data: Record<string, unknown>;
    };
    const writes: Record<string, unknown>[] = [];
    let onUpdateMany: ((args: UpdateManyArgs) => Promise<{ count: number }>) | undefined;
    const updateMany = async (callArgs: UpdateManyArgs) => {
      writes.push(callArgs.data);
      return onUpdateMany ? onUpdateMany(callArgs) : { count: 1 };
    };

    function connectorFor(
      options: {
        stdioEnabled?: boolean;
        allowedCommands?: string[];
        idleMs?: number;
        server?: typeof SERVER;
        startupTimeoutMs?: number;
        discoveryTimeoutMs?: number;
      } = {},
    ) {
      const server = options.server ?? SERVER;
      const assignment = (botId: string) => ({
        botId,
        serverId: server.id,
        spaceId: "w1",
        userId: "u1",
        allowAllTools: true,
        allowedTools: [],
        server,
      });
      const prisma = {
        spacePolicy: { findUnique: async () => null },
        botMcpServer: {
          findMany: async ({ where }: { where: { botId: string } }) => [assignment(where.botId)],
          findFirst: async ({ where }: { where: { botId: string } }) => assignment(where.botId),
        },
        secret: { findFirst: async () => ({ id: "secret-1", ciphertext: "cipher" }) },
        mcpServer: { ...NO_SHARED_SERVERS, updateMany },
      };
      const secrets = { load: async () => JSON.stringify({ env, args }) };
      return new McpConnector(prisma as never, secrets as never, {
        stdioEnabled: options.stdioEnabled ?? true,
        allowedCommands: options.allowedCommands ?? ["npx"],
        packagesDir: root,
        idleMs: options.idleMs,
        startupTimeoutMs: options.startupTimeoutMs,
        discoveryTimeoutMs: options.discoveryTimeoutMs,
      });
    }

    const healthWrites = () => writes;

    async function holdPackageLock() {
      const dir = mcpPackageDir(SPEC, root);
      const lock = `${dir}.lock`;
      await mkdir(lock, { recursive: true });
      await writeFile(
        join(lock, "owner"),
        JSON.stringify({
          token: "other",
          pid: process.pid,
          host: hostname(),
          expiresAt: Date.now() + 60_000,
        }),
      );
      return async () => {
        // Join the real shared install before publishing so it settles before test cleanup.
        const joined = deferred();
        const waiting = installer.ensureMcpPackage(SPEC, { root, onInstall: joined.resolve });
        await joined.promise;
        await publishPackage(root);
        await waiting;
      };
    }

    return {
      root,
      setEnv: (next: Record<string, string>) => {
        env = next;
      },
      setArgs: (next: string[] | undefined) => {
        args = next;
      },
      setUpdateMany: (next?: (args: UpdateManyArgs) => Promise<{ count: number }>) => {
        onUpdateMany = next;
      },
      connectorFor,
      healthWrites,
      publishPackage: () => publishPackage(root),
      holdPackageLock,
    };
  }

  async function callTool(connector: McpConnector, tool: { name: string; route?: unknown }) {
    const events = [];
    for await (const event of connector.execute(
      { tool: tool.name, args: {}, executionId: "call-1", route: tool.route as never },
      contextFor(),
    ))
      events.push(event);
    return events;
  }

  it.concurrent("launches the managed install's bin with the bin's own arguments", async () => {
    const h = await createHarness();
    await h.publishPackage();
    const connector = h.connectorFor();
    try {
      const tools = await connector.discoverTools(contextFor());
      expect(tools.map((tool) => tool.name)).toEqual(["mcp__mail__hello"]);
      const [tool] = tools;
      expect(await callTool(connector, tool!)).toMatchObject([
        { type: "result", data: { content: [{ text: "hi --region eu" }] } },
      ]);
      await vi.waitFor(() =>
        expect(h.healthWrites()).toContainEqual(
          expect.objectContaining({ healthStatus: "ok", healthToolCount: 1 }),
        ),
      );
    } finally {
      await connector.close();
    }
  });

  it.concurrent("launches with the arguments kept in the encrypted credential", async () => {
    const h = await createHarness();
    await h.publishPackage();
    h.setArgs(["-y", SPEC, "--region", "us"]);
    const connector = h.connectorFor({ server: { ...SERVER, args: [] } });
    try {
      const [tool] = await connector.discoverTools(contextFor());
      expect(await callTool(connector, tool!)).toMatchObject([
        { type: "result", data: { content: [{ text: "hi --region us" }] } },
      ]);
    } finally {
      await connector.close();
    }
  });

  it.concurrent("tells the model why an assigned server is unavailable, with secrets redacted", async () => {
    const h = await createHarness();
    await h.publishPackage();
    h.setEnv({
      FAIL_LOUDLY: "1",
      MAIL_API_KEY: "sk-live-0123456789abcdef",
      MAIL_ACCOUNT: "person@example.test",
    });
    const connector = h.connectorFor();
    try {
      const tools = await connector.discoverTools(contextFor());
      expect(tools).toHaveLength(1);
      const [placeholder] = tools;
      expect(placeholder?.name).toBe("mcp__mail__unavailable");
      expect(placeholder?.description).toContain('"Mail" is assigned to you but is unavailable');
      expect(placeholder?.description).toContain("auth failed for [redacted] as [redacted]");
      const visible = JSON.stringify({ tools, health: h.healthWrites() });
      expect(visible).not.toContain("sk-live-0123456789abcdef");
      expect(visible).not.toContain("person@example.test");

      const events = await callTool(connector, placeholder!);
      expect(events).toEqual([
        {
          type: "error",
          reason: "unavailable",
          message: expect.stringMatching(/^MCP server "Mail" is unavailable: .*auth failed for/s),
        },
      ]);
      await vi.waitFor(() =>
        expect(h.healthWrites()).toContainEqual(
          expect.objectContaining({
            healthStatus: "error",
            healthMessage: expect.stringContaining("auth failed for [redacted]"),
          }),
        ),
      );
    } finally {
      await connector.close();
    }
  });

  it.concurrent("records installing while another process installs the package, then uses it", async () => {
    const h = await createHarness();
    const publish = await h.holdPackageLock();
    const connector = h.connectorFor();
    try {
      const discovering = connector.discoverTools(contextFor());
      await vi.waitFor(() =>
        expect(h.healthWrites()).toContainEqual(
          expect.objectContaining({ healthStatus: "installing" }),
        ),
      );
      await publish();
      expect((await discovering).map((tool) => tool.name)).toEqual(["mcp__mail__hello"]);
    } finally {
      await connector.close();
    }
  });

  it.concurrent("clears discovery health on shutdown without waiting for shared npm", async () => {
    const h = await createHarness();
    const publish = await h.holdPackageLock();
    const connector = h.connectorFor();
    const discovery = connector.discoverTools(contextFor());
    await vi.waitFor(() => expect(h.healthWrites()[0]?.healthStatus).toBe("installing"));
    try {
      await connector.close();
      expect(h.healthWrites().at(-1)?.healthStatus).toBe("unknown");
      expect(h.healthWrites().at(-1)?.healthCheckedAt).toBeUndefined();
    } finally {
      await publish();
      await discovery;
    }
  });

  it.concurrent("resets installing health after a cancelled discovery's shared install settles", async () => {
    const h = await createHarness();
    const publish = await h.holdPackageLock();
    const controller = new AbortController();
    const connector = h.connectorFor();
    try {
      const discovery = connector.discoverTools({
        operationId: "test",
        traceId: "test",
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(h.healthWrites()[0]?.healthStatus).toBe("installing"));
      controller.abort(new Error("cancelled"));
      await discovery;
      await publish();
      await vi.waitFor(() => expect(h.healthWrites().at(-1)?.healthStatus).toBe("unknown"));
    } finally {
      await connector.close();
    }
  });

  it.concurrent.each([
    { revision: 1, healthStatus: "installing" },
    { revision: 2, healthStatus: "installing" },
    { revision: 1, healthStatus: "ok" },
  ])(
    "preserves another worker's $healthStatus result on revision $revision after a late install",
    async (newer) => {
      const h = await createHarness();
      const stored = { revision: 1, healthStatus: "unknown" as unknown };
      let checkedAt = 0;
      h.setUpdateMany(async (args) => {
        const revision = args.where?.revision;
        if (revision !== undefined && revision !== stored.revision) return { count: 0 };
        if (args.where?.healthStatus && args.where.healthStatus !== stored.healthStatus)
          return { count: 0 };
        if (args.where?.healthCheckedAt && args.where.healthCheckedAt.getTime() !== checkedAt)
          return { count: 0 };
        stored.healthStatus = args.data.healthStatus;
        return { count: 1 };
      });
      const publish = await h.holdPackageLock();
      const controller = new AbortController();
      const connector = h.connectorFor();
      try {
        const discovery = connector.discoverTools({
          operationId: "test",
          traceId: "test",
          spaceId: "w1",
          userId: "u1",
          botId: "bot-1",
          signal: controller.signal,
        });
        await vi.waitFor(() => expect(h.healthWrites()[0]?.healthStatus).toBe("installing"));
        // Change one guard at a time so each independently protects the newer result.
        checkedAt = Number(h.healthWrites()[0]?.healthCheckedAt);
        if (newer.revision === 1 && newer.healthStatus === "installing") checkedAt++;
        Object.assign(stored, newer);
        controller.abort(new Error("cancelled"));
        await discovery;
        await publish();
        await vi.waitFor(() => expect(h.healthWrites().at(-1)?.healthStatus).toBe("unknown"));
        expect(stored).toEqual(newer);
      } finally {
        h.setUpdateMany(undefined);
        await connector.close();
      }
    },
  );

  it.concurrent("resets installing health after a timed out discovery's shared install settles", async () => {
    const h = await createHarness();
    const publish = await h.holdPackageLock();
    const controller = new AbortController();
    const connector = h.connectorFor({ discoveryTimeoutMs: 200 });
    try {
      const discovery = connector.discoverTools({
        operationId: "test",
        traceId: "test",
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(h.healthWrites()[0]?.healthStatus).toBe("installing"));
      await discovery;
      await publish();
      await vi.waitFor(() => expect(h.healthWrites().at(-1)?.healthStatus).toBe("unknown"));
    } finally {
      controller.abort();
      await connector.close();
    }
  });

  it.concurrent("rejects zero timeouts while preserving zero idle duration", () => {
    expect(
      mcpStdioOptionsFromEnv({
        MCP_STDIO_INSTALL_TIMEOUT_MS: "0",
        MCP_STDIO_STARTUP_TIMEOUT_MS: "0",
        MCP_STDIO_IDLE_MS: "0",
      }),
    ).toMatchObject({
      installTimeoutMs: 180_000,
      startupTimeoutMs: DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_MS,
      idleMs: 0,
    });
  });

  describe("a slow or failing server", () => {
    it.concurrent("is skipped after the discovery deadline instead of holding up the run", async () => {
      const h = await createHarness();
      await h.publishPackage();
      h.setEnv({ SILENT: "1" });
      // The launch outlives the deadline (startup allows 800ms) and finishes in the background.
      const connector = h.connectorFor({ discoveryTimeoutMs: 550, startupTimeoutMs: 800 });
      try {
        const startedAt = Date.now();
        const tools = await connector.discoverTools(contextFor());
        expect(Date.now() - startedAt).toBeLessThan(5_000);
        expect(tools).toMatchObject([{ name: "mcp__mail__unavailable" }]);
        expect(tools[0]?.description).toContain("did not list its tools within 1s");
        await vi.waitFor(() =>
          expect(h.healthWrites()).toContainEqual(
            expect.objectContaining({ healthStatus: "error" }),
          ),
        );
      } finally {
        await connector.close();
      }
    });

    it.concurrent("lets a run go on while its package installs, and uses it on a later turn", async () => {
      const h = await createHarness();
      const publish = await h.holdPackageLock();
      // Also bounds the launch once installed, so leave room for a loaded machine.
      const connector = h.connectorFor({ discoveryTimeoutMs: 400 });
      try {
        const tools = await connector.discoverTools(contextFor());
        expect(tools).toMatchObject([{ name: "mcp__mail__unavailable" }]);
        expect(tools[0]?.description).toContain("still installing");
        // Installing is not a failure: no error health and no backoff.
        expect(await connector.discoverTools(contextFor())).toMatchObject([
          { description: expect.stringContaining("still installing") },
        ]);
        expect(h.healthWrites()).not.toContainEqual(
          expect.objectContaining({ healthStatus: "error" }),
        );

        await publish();
        await vi.waitFor(
          async () =>
            expect((await connector.discoverTools(contextFor())).map((tool) => tool.name)).toEqual([
              "mcp__mail__hello",
            ]),
          { timeout: 5_000, interval: 50 },
        );
      } finally {
        await connector.close();
      }
    });

    it("is not retried on every turn, but is again after the backoff or once it works", async () => {
      const h = await createHarness();
      await h.publishPackage();
      // Fails at once, so the healthy relaunch below keeps the default startup budget.
      h.setEnv({ FAIL_LOUDLY: "1" });
      const launches = vi.spyOn(McpSession.prototype, "connectStdio");
      const connector = h.connectorFor({ discoveryTimeoutMs: 5_000 });
      try {
        expect(await connector.discoverTools(contextFor())).toMatchObject([
          { name: "mcp__mail__unavailable" },
        ]);
        expect(launches).toHaveBeenCalledTimes(1);

        // Within the backoff: answered from the last failure, nothing is launched.
        expect(await connector.discoverTools(contextFor("bot-2"))).toMatchObject([
          { name: "mcp__mail__unavailable" },
        ]);
        expect(launches).toHaveBeenCalledTimes(1);

        // After it, the server is tried again, and a success ends the backoff.
        h.setEnv({});
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
        expect((await connector.discoverTools(contextFor())).map((tool) => tool.name)).toEqual([
          "mcp__mail__hello",
        ]);
        expect(launches).toHaveBeenCalledTimes(2);
      } finally {
        await connector.close();
      }
    });

    it("ends the backoff once another process records a successful check", async () => {
      const h = await createHarness();
      await h.publishPackage();
      h.setEnv({ FAIL_LOUDLY: "1" });
      const server: typeof SERVER & { healthStatus?: string; healthCheckedAt?: Date } = {
        ...SERVER,
      };
      vi.useFakeTimers({ toFake: ["Date"] });
      const failure = Date.now();
      const closing = deferred();
      const release = deferred();
      // Delay only completion of the real eviction to exercise the overlap deterministically.
      const evict = McpSessions.prototype.evictOnFailure;
      vi.spyOn(McpSessions.prototype, "evictOnFailure").mockImplementationOnce(async function (
        this: McpSessions,
        ...args
      ) {
        await evict.apply(this, args);
        vi.setSystemTime(failure + 2_000);
        closing.resolve();
        await release.promise;
      });
      const launches = vi.spyOn(McpSession.prototype, "connectStdio");
      const connector = h.connectorFor({ server, discoveryTimeoutMs: 5_000 });
      const first = connector.discoverTools(contextFor());
      try {
        await closing.promise;
        // Other turns must respect the retry deadline while the first session drains.
        expect(await connector.discoverTools(contextFor())).toMatchObject([
          { name: "mcp__mail__unavailable" },
        ]);
        expect(launches).toHaveBeenCalledTimes(1);

        // An older success says nothing about the failure that started the backoff.
        server.healthStatus = "ok";
        server.healthCheckedAt = new Date(Date.now() - 60_000);
        expect(await connector.discoverTools(contextFor())).toMatchObject([
          { name: "mcp__mail__unavailable" },
        ]);
        expect(launches).toHaveBeenCalledTimes(1);

        // The API recovered between failure and cleanup. The next run must retry.
        h.setEnv({});
        server.healthCheckedAt = new Date(failure + 1_000);
        expect((await connector.discoverTools(contextFor())).map((tool) => tool.name)).toEqual([
          "mcp__mail__hello",
        ]);
        expect(launches).toHaveBeenCalledTimes(2);
        release.resolve();
        await first;
        expect(h.healthWrites().at(-1)?.healthStatus).toBe("ok");
      } finally {
        release.resolve();
        await first;
        await connector.close();
      }
    });
  });

  it.each([
    [{ allowedCommands: ["node"] }, "This stdio command isn't allowed here"],
    [{ stdioEnabled: false }, "Stdio MCP servers aren't available here"],
  ])(
    "refuses a server this deployment can't run before installing, as a warning",
    async (options, reason) => {
      const h = await createHarness();
      const connector = h.connectorFor(options);
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        const tools = await connector.discoverTools(contextFor());
        expect(tools).toMatchObject([{ name: "mcp__mail__unavailable" }]);
        expect(tools[0]?.description).toContain(reason);
        expect(await readdir(h.root)).toEqual([]);
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server mail", { reason });
        await vi.waitFor(() =>
          expect(h.healthWrites()).toContainEqual(
            expect.objectContaining({ healthStatus: "error", healthMessage: reason }),
          ),
        );
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    },
  );

  it.each([
    ["bunx", ["pkg"]],
    ["pnpm", ["dlx", "pkg"]],
    ["uvx", ["pkg"]],
  ])("refuses package runner %s before installing or launching", async (command, args) => {
    const h = await createHarness();
    const launches = vi.spyOn(McpSession.prototype, "connectStdio");
    const installs = vi.spyOn(installer, "ensureMcpPackage");
    const connector = h.connectorFor({
      allowedCommands: [command],
      server: { ...SERVER, command, args },
    });
    try {
      const tools = await connector.discoverTools(contextFor());
      expect(tools).toMatchObject([{ name: "mcp__mail__unavailable" }]);
      expect(tools[0]?.description).toContain("Only npx can launch packages here");
      expect(launches).not.toHaveBeenCalled();
      expect(installs).not.toHaveBeenCalled();
    } finally {
      await connector.close();
    }
  });

  it.each([
    [["-c", "echo hi"]],
    [["--call", "echo hi"]],
    [["--shell", "sh"]],
    [["-y", "./local-server"]],
    [["-p", "a", "-p", "b", "bin"]],
  ])("refuses an npx launch it can't reduce to a registry package: %j", async (args) => {
    const h = await createHarness();
    const launches = vi.spyOn(McpSession.prototype, "connectStdio");
    const installs = vi.spyOn(installer, "ensureMcpPackage");
    const connector = h.connectorFor({ server: { ...SERVER, args } });
    try {
      const tools = await connector.discoverTools(contextFor());
      expect(tools).toMatchObject([{ name: "mcp__mail__unavailable" }]);
      expect(tools[0]?.description).toContain("This npx command isn't supported here");
      expect(launches).not.toHaveBeenCalled();
      expect(installs).not.toHaveBeenCalled();
    } finally {
      await connector.close();
    }
  });

  it("runs one process per server for every bot of the same user", async () => {
    const h = await createHarness();
    await h.publishPackage();
    const launches = vi.spyOn(McpSession.prototype, "connectStdio");
    const connector = h.connectorFor();
    try {
      await connector.discoverTools(contextFor("bot-1"));
      await connector.discoverTools(contextFor("bot-2"));
      expect(launches).toHaveBeenCalledTimes(1);
    } finally {
      await connector.close();
    }
  });

  it("stops idle processes, never busy ones, and stops its timer on close", async () => {
    const h = await createHarness();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.spyOn(McpSession.prototype, "connectStdio").mockResolvedValue(undefined);
    vi.spyOn(McpSession.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "hello", inputSchema: { type: "object" } }],
    });
    const call = deferred<{ content: [] }>();
    vi.spyOn(McpSession.prototype, "callTool").mockImplementation(() => call.promise);
    const close = vi.spyOn(McpSession.prototype, "close").mockResolvedValue(undefined);
    await h.publishPackage();
    const connector = h.connectorFor({ idleMs: 1_000 });
    try {
      const [tool] = await connector.discoverTools(contextFor());
      const calling = callTool(connector, tool!);
      await vi.waitFor(() => expect(McpSession.prototype.callTool).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(close).not.toHaveBeenCalled();

      call.resolve({ content: [] });
      await calling;
      // Reaped within one sweep interval after it went idle.
      await vi.advanceTimersByTimeAsync(2_500);
      expect(close).toHaveBeenCalledTimes(1);

      await connector.discoverTools(contextFor());
      expect(McpSession.prototype.connectStdio).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      await connector.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts a ready server while the installing write is pending", async () => {
    const h = await createHarness();
    const publish = await h.holdPackageLock();
    const release = deferred();
    const writing = deferred();
    let firstWrite = true;
    h.setUpdateMany(async () => {
      if (firstWrite) {
        firstWrite = false;
        writing.resolve();
        await release.promise;
      }
      return { count: 1 };
    });
    const connector = h.connectorFor();
    try {
      const discovery = connector.discoverTools(contextFor());
      await writing.promise;
      await publish();
      const tools = await discovery;
      expect(tools).toHaveLength(1);
      expect(h.healthWrites().map((write) => write.healthStatus)).toEqual(["installing"]);
      const beforeRelease = Date.now();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(beforeRelease + 10_000);
      release.resolve();
      await vi.waitFor(() => expect(h.healthWrites().at(-1)?.healthStatus).toBe("ok"));
      expect(Number(h.healthWrites().at(-1)?.healthCheckedAt)).toBeLessThanOrEqual(beforeRelease);
    } finally {
      release.resolve();
      vi.useRealTimers();
      await connector.close();
    }
  });

  describe("probe", () => {
    it("starts a separate probe for a new server revision", async () => {
      const h = await createHarness();
      await h.publishPackage();
      const launches = vi.spyOn(McpSession.prototype, "connectStdio");
      const connector = h.connectorFor();
      try {
        const scope = { spaceId: "w1", userId: "u1" };
        const first = connector.probe(SERVER as never, scope);
        const second = connector.probe({ ...SERVER, revision: 2 } as never, scope);
        expect(first).not.toBe(second);
        await Promise.all([first, second]);
        expect(launches).toHaveBeenCalledTimes(2);
      } finally {
        await connector.close();
      }
    });

    it("starts an isolated process, records the result, and stops it", async () => {
      const h = await createHarness();
      await h.publishPackage();
      const close = vi.spyOn(McpSession.prototype, "close");
      const connector = h.connectorFor();
      try {
        const result = await connector.probe(SERVER as never, { spaceId: "w1", userId: "u1" });
        expect(result).toEqual({
          status: "ok",
          observedAt: expect.any(Date),
          message: null,
          toolCount: 1,
          tools: [{ name: "hello", description: "hello", approvalKey: "mcp__mail__hello" }],
        });
        expect(close).toHaveBeenCalledTimes(1);
        expect(await connector.reapIdle(Number.MAX_SAFE_INTEGER)).toBe(0);
        expect(h.healthWrites()).toEqual([
          expect.objectContaining({ healthStatus: "ok", healthToolCount: 1 }),
        ]);
      } finally {
        await connector.close();
      }
    });

    it("reuses this process's live session instead of launching a second one", async () => {
      const h = await createHarness();
      await h.publishPackage();
      const launches = vi.spyOn(McpSession.prototype, "connectStdio");
      const connector = h.connectorFor();
      try {
        await connector.discoverTools(contextFor());
        const result = await connector.probe(SERVER as never, { spaceId: "w1", userId: "u1" });
        expect(result).toMatchObject({ status: "ok", toolCount: 1 });
        expect(launches).toHaveBeenCalledTimes(1);
      } finally {
        await connector.close();
      }
    });

    it("shares one launch between concurrent probes of a server", async () => {
      const h = await createHarness();
      await h.publishPackage();
      const launches = vi.spyOn(McpSession.prototype, "connectStdio");
      const connector = h.connectorFor();
      try {
        const scope = { spaceId: "w1", userId: "u1" };
        const [first, second] = await Promise.all([
          connector.probe(SERVER as never, scope),
          connector.probe(SERVER as never, scope),
        ]);
        expect(first).toEqual(second);
        expect(launches).toHaveBeenCalledTimes(1);
      } finally {
        await connector.close();
      }
    });

    it.concurrent("returns and records a redacted error", async () => {
      const h = await createHarness();
      await h.publishPackage();
      h.setEnv({ FAIL_LOUDLY: "1", MAIL_API_KEY: "sk-live-0123456789abcdef", MAIL_ACCOUNT: "x" });
      const connector = h.connectorFor();
      try {
        const result = await connector.probe(SERVER as never, { spaceId: "w1", userId: "u1" });
        expect(result.status).toBe("error");
        expect(result.message).toContain("auth failed for [redacted]");
        expect(JSON.stringify(h.healthWrites())).not.toContain("sk-live-0123456789abcdef");
      } finally {
        await connector.close();
      }
    });
  });
});
