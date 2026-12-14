import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { asSystem, bootstrapUserSpace, createDb, createRepos } from "@autobots/db";
import { expect, it } from "vitest";
import { opaque } from "../telemetry/diagnostics.js";

const run = promisify(execFile);
const testDatabase = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

it.skipIf(!testDatabase)(
  "reports an MCP server assigned to a bot as the runtime login, without its details",
  async () => {
    if (!testDatabase) throw new Error("DATABASE_URL is required");
    const { prisma: client, pool } = createDb(testDatabase);
    const prisma = asSystem(client);
    const user = await prisma.user.create({
      data: { id: randomUUID(), name: "Private Person", email: `${randomUUID()}@example.test` },
    });
    try {
      const { spaceId } = await bootstrapUserSpace(prisma, user);
      const bot = await prisma.bot.create({
        data: { spaceId, userId: user.id, name: "Secret Bot", color: "#000000" },
      });
      const server = await prisma.mcpServer.create({
        data: {
          spaceId,
          userId: user.id,
          slug: "private-tools",
          name: "Private Tools",
          transport: "stdio",
          command: "/opt/private/bin/tool",
          env: { TOKEN: "sk-private-token" },
          healthStatus: "ok",
          healthToolCount: 7,
        },
      });
      await prisma.botMcpServer.create({
        data: { spaceId, botId: bot.id, serverId: server.id, userId: user.id },
      });

      const { stdout } = await run(
        "pnpm",
        ["--filter", "@autobots/api", "exec", "tsx", "src/cli/diagnostics.ts"],
        {
          env: {
            ...process.env,
            DATABASE_MIGRATION_URL: undefined,
            MCP_STDIO_ENABLED: "true",
            MCP_STDIO_ALLOWED_COMMANDS: "/opt/private/bin/tool",
          },
        },
      );
      expect(stdout).toContain("- Connection: ok");
      expect(stdout).toContain("- MCP_STDIO_ALLOWED_COMMANDS: 1");
      expect(stdout).toContain(`#### Bot ${opaque(bot.id)}`);
      expect(stdout).toContain(`| ${opaque(server.id)} | stdio | on | ok | 7 |`);
      for (const value of [
        "Private",
        "private",
        "Secret Bot",
        "sk-private-token",
        "/opt/",
        user.id,
        bot.id,
        server.id,
        spaceId,
      ])
        expect(stdout).not.toContain(value);
    } finally {
      await client.$disconnect();
      await pool.end();
    }
  },
  60_000,
);

it.skipIf(!testDatabase)(
  "reports a stalled job queue and groups failed runs by kind, without their error text",
  async () => {
    if (!testDatabase) throw new Error("DATABASE_URL is required");
    const { prisma: client, pool } = createDb(testDatabase);
    const prisma = asSystem(client);
    const user = await prisma.user.create({
      data: { id: randomUUID(), name: "Private Person", email: `${randomUUID()}@example.test` },
    });
    const jobKey = `diagnostics-${randomUUID()}`;
    try {
      const { spaceId } = await bootstrapUserSpace(prisma, user);
      const bot = await createRepos(prisma).createBot(
        { userId: user.id, spaceId, email: user.email, isDeploymentOwner: false },
        { name: "Helper", description: "", instructions: "", notifyOnFinish: false },
      );
      const thread = await prisma.thread.findFirstOrThrow({ where: { botId: bot.id } });
      const owner = { userId: user.id, spaceId, botId: bot.id, threadId: thread.id };
      const task = await prisma.task.create({
        data: { ...owner, prompt: "fixture", status: "failed" },
      });
      await prisma.run.create({
        data: {
          ...owner,
          taskId: task.id,
          trigger: "chat",
          status: "failed",
          error: "429 Rate limit exceeded for sk-private-token",
        },
      });
      await pool.query(
        `select graphile_worker.add_job('diagnostics_fixture', '{}'::json,
           run_at => now() - interval '2 days', job_key => $1)`,
        [jobKey],
      );

      const { stdout } = await run(
        "pnpm",
        ["--filter", "@autobots/api", "exec", "tsx", "src/cli/diagnostics.ts"],
        { env: { ...process.env, DATABASE_MIGRATION_URL: undefined } },
      );
      expect(stdout).toMatch(/- Due and unclaimed: [1-9]/);
      expect(stdout).toMatch(/- Oldest due job waiting: [2-9]d/);
      expect(stdout).toMatch(/\| rate \| 429 \| [1-9]\d* \|/);
      expect(stdout).not.toContain("sk-private-token");
      expect(stdout).not.toContain("Rate limit exceeded");
    } finally {
      await pool.query("select graphile_worker.remove_job($1)", [jobKey]);
      await prisma.user.delete({ where: { id: user.id } });
      await client.$disconnect();
      await pool.end();
    }
  },
  60_000,
);
