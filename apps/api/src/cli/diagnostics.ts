// `docker compose exec api node dist/cli/diagnostics.js`: a redacted report for a support issue.

import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { contentKeyProviderFromEnv, unwrapEnvFromKeyManager } from "@rakazo/adapters";
import { normalizeRunError } from "@rakazo/core";
import type { Pool, PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem, runTimingSelect } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { AppEnv } from "../env.js";
import { loadEnv } from "../env.js";
import type { DiagnosticsInput, DiagnosticsJobQueue } from "../telemetry/diagnostics.js";
import { renderDiagnostics } from "../telemetry/diagnostics.js";

const RECENT_RUNS = 10;
const GROUPED_FAILURES = 5000;
const DAY_MS = 24 * 60 * 60_000;
const serverFields = {
  id: true,
  spaceId: true,
  userId: true,
  organizationId: true,
  transport: true,
  enabled: true,
  allSpaces: true,
  availableIn: { select: { spaceId: true } },
  healthStatus: true,
  healthMessage: true,
  healthToolCount: true,
  healthCheckedAt: true,
} as const;

// Raw errors can carry connection strings or paths, so only the error's class is printed.
try {
  process.stdout.write(await report());
} catch (error) {
  const kind = error instanceof Error && /^\w+$/.test(error.name) ? error.name : "Error";
  process.stderr.write(`Diagnostics failed (${kind}). Run it in the api service.\n`);
  process.exitCode = 1;
}

async function report(): Promise<string> {
  await unwrapEnvFromKeyManager();
  const env = loadEnv();
  const { prisma, pool } = createDb(env.databaseUrl, { keyProvider: contentKeyProviderFromEnv() });
  try {
    return renderDiagnostics(
      await runAsSystem("diagnostics report", () => collect(env, prisma, pool)),
    );
  } finally {
    await bestEffort("disconnect database client", prisma.$disconnect());
    await bestEffort("close database pool", pool.end());
  }
}

async function collect(env: AppEnv, prisma: PrismaClient, pool: Pool): Promise<DiagnosticsInput> {
  const base = {
    env: {
      gitSha: env.gitSha,
      nodeEnv: env.nodeEnv,
      agentRuntime: env.agentRuntime,
      sandboxProvider: env.sandboxProvider,
      cloudAgentProvider: env.cloudAgentProvider,
      deploymentModelConfigured: env.deploymentModelConfigured,
      contentEncryption: env.contentEncryption,
      wakeupDriver: env.wakeupDriver,
      mcpStdioEnabled: env.mcpStdioEnabled,
      mcpStdioAllowedCommands: env.mcpStdioAllowedCommands,
      mcpAllowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
      deploymentLabs: env.deploymentLabs,
      userDevicesEnabled: env.userDevicesEnabled,
      phoneCallsEnabled: env.phoneCallsEnabled,
      secretStore: process.env.SECRET_STORE?.trim() || "encrypted",
    },
    nodeVersion: process.version,
    bots: [],
    assignments: [],
    unassignedServers: [],
    runs: [],
    failedRunsLastDay: 0,
    runFailures: [],
  };
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    return { ...base, database: { reachable: false } };
  }
  const failedSince = { status: "failed", updatedAt: { gte: new Date(Date.now() - DAY_MS) } };
  const [bots, assignments, unassigned, runs, migrations, jobQueue, failedRunsLastDay, failed] =
    await Promise.all([
      prisma.bot.findMany({ select: { id: true, spaceId: true, userId: true, archivedAt: true } }),
      prisma.botMcpServer.findMany({
        select: { botId: true, spaceId: true, userId: true, server: { select: serverFields } },
        orderBy: { createdAt: "asc" },
      }),
      prisma.mcpServer.findMany({ where: { assignments: { none: {} } }, select: serverFields }),
      prisma.run.findMany({
        select: {
          id: true,
          botId: true,
          status: true,
          ...runTimingSelect,
        },
        orderBy: { createdAt: "desc" },
        take: RECENT_RUNS,
      }),
      appliedMigrations(prisma),
      jobQueueHealth(pool),
      prisma.run.count({ where: failedSince }),
      prisma.run.findMany({
        where: failedSince,
        select: { error: true },
        orderBy: { updatedAt: "desc" },
        take: GROUPED_FAILURES,
      }),
    ]);
  const flatten = <T extends { availableIn: { spaceId: string }[] }>(server: T) => ({
    ...server,
    availableIn: server.availableIn.map((space) => space.spaceId),
  });
  return {
    ...base,
    database: {
      reachable: true,
      migrationsInImage: readdirSync(
        fileURLToPath(new URL("../../../../packages/db/prisma/migrations", import.meta.url)),
        { withFileTypes: true },
      )
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(),
      ...migrations,
    },
    bots: bots.map(({ archivedAt, ...bot }) => ({ ...bot, archived: archivedAt !== null })),
    assignments: assignments.map((row) => ({ ...row, server: flatten(row.server) })),
    unassignedServers: unassigned.map(flatten),
    runs,
    jobQueue,
    failedRunsLastDay,
    runFailures: failed.map(({ error }) => {
      if (!error) return {};
      const { kind, status } = normalizeRunError(error);
      return { ...(kind ? { kind } : {}), ...(status !== undefined ? { status } : {}) };
    }),
  };
}

// No access to Graphile's schema, or the worker never created it.
const QUEUE_UNREADABLE = new Set(["42501", "42P01", "3F000"]);

/** Graphile deletes finished jobs, so only waiting, locked and permanently failed ones show. */
async function jobQueueHealth(pool: Pool): Promise<DiagnosticsJobQueue | undefined> {
  try {
    const { rows } = await pool.query<{
      due: string;
      oldest: number | null;
      locked: string;
      failed: string;
    }>(`
      SELECT
        count(*) FILTER (WHERE is_available AND run_at <= now()) AS due,
        extract(epoch FROM now() - min(run_at) FILTER (WHERE is_available AND run_at <= now()))::float8 AS oldest,
        count(*) FILTER (WHERE locked_at < now() - interval '1 hour') AS locked,
        count(*) FILTER (
          WHERE attempts >= max_attempts AND updated_at > now() - interval '24 hours'
        ) AS failed
      FROM graphile_worker._private_jobs`);
    const row = rows[0]!;
    return {
      dueUnclaimed: Number(row.due),
      oldestDueSeconds: row.oldest,
      lockedOverAnHour: Number(row.locked),
      failedPermanentlyLastDay: Number(row.failed),
    };
  } catch (error) {
    if (QUEUE_UNREADABLE.has((error as { code?: string }).code ?? "")) return undefined;
    throw error;
  }
}

/** The runtime login normally has no grant on the migration table; that is reported, not fatal. */
async function appliedMigrations(prisma: PrismaClient) {
  try {
    const rows = await prisma.$queryRaw<Array<{ name: string; failed: boolean }>>`
      SELECT migration_name AS name, finished_at IS NULL AS failed
      FROM _prisma_migrations WHERE rolled_back_at IS NULL`;
    return {
      appliedMigrations: rows.filter((row) => !row.failed).map((row) => row.name),
      failedMigrations: rows.filter((row) => row.failed).length,
    };
  } catch {
    return {};
  }
}
