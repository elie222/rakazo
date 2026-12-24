import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import {
  createConnectorRuntime,
  createRunRuntime,
  EncryptedSecretStore,
  FakeBrowserProvider,
  FakeSandboxProvider,
  LocalAgentHomeStore,
  LocalArtifactStore,
  PiAgentRuntime,
  RunJobPublisher,
  runRuntimeEnvFromProcess,
  SpaceMemoryProviderResolver,
  serializeModelSecret,
} from "@rakazo/adapters";
import {
  createDb,
  createThreadEvents,
  LocalKeyProvider,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { createBillingService } from "../billing/billing.js";
import { sendAsUser } from "./thread-send.js";

export type ChatSendDbMode = "credits" | "personal";
type ChatSendDbPhase = "send" | "executor" | "pi" | "after_counter";

interface TracedSqlCommand {
  number: number;
  phase: ChatSendDbPhase;
  operation: string;
  table: string;
  startMs: number;
  elapsedMs: number;
  inFlightAtFetch: boolean;
  emptyRelation: boolean;
  sessionConfig: boolean;
  sql: string;
  frames?: string[];
}

interface PhaseTimingSummary {
  count: number;
  dbInFlightMs: number;
  otherMs: number;
}

interface DuplicateSqlGroup {
  count: number;
  table: string;
  sql: string;
  numbers: number[];
  phases: ChatSendDbPhase[];
  frames?: string[];
}

export interface ChatSendDbTraceResult {
  mode: ChatSendDbMode;
  messageCount: number;
  dbDelayMs: number;
  totalCommands: number;
  duplicateExtraCommands: number;
  emptyRelationCommands: number;
  sessionConfigCommands: number;
  sendToFetchMs: number;
  dbInFlightMs: number;
  requestBytes: number;
  phases: Record<ChatSendDbPhase, PhaseTimingSummary>;
  byTable: Array<{ table: string; count: number }>;
  duplicates: DuplicateSqlGroup[];
  emptyRelations: TracedSqlCommand[];
  commands: TracedSqlCommand[];
  stages: Record<string, number>;
}

interface TraceChatSendDbOptions {
  databaseUrl: string;
  mode?: ChatSendDbMode;
  messageCount?: number;
  withToolHistory?: boolean;
  dbDelayMs?: number;
  captureStackFrames?: boolean;
}

interface RawPgRow {
  start: number;
  end?: number;
  operation: string;
  table: string;
  sql: string;
  frames?: string[];
}

interface PgClientProto {
  query: (...args: unknown[]) => unknown;
}

const DEFAULT_MODEL = "openai/gpt-6-luna";
const FAKE_REPLY = "Open orders still need delivery dates.";
const FAKE_KEY = "fake-fixture-model-key";
const FAKE_ENCRYPTION_KEY = "fake-fixture-encryption-key";

let activeRows: RawPgRow[] | undefined;
let activeDelayMs = 0;
let activeCaptureFrames = false;
let pgInstalled = false;

function normalizeSql(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function classifyTable(sql: string): string {
  if (/^SELECT\s+set_config\(/i.test(sql)) return "session";
  if (/pg_advisory/i.test(sql)) return "advisory_lock";
  if (/^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION)\b/i.test(sql)) return "transaction";
  const match = /\b(?:FROM|INTO|UPDATE)\s+(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/i.exec(sql);
  return match?.[1] ?? "other";
}

function installPgQueryTrace() {
  if (pgInstalled) return;
  const require = createRequire(resolve("packages/db/package.json"));
  const pg = require("pg") as { Client: { prototype: PgClientProto } };
  const original = pg.Client.prototype.query;

  pg.Client.prototype.query = function (...args: unknown[]) {
    if (!activeRows) return original.apply(this, args);
    const first = args[0] as string | { text?: string } | undefined;
    const sql = normalizeSql(String(typeof first === "string" ? first : (first?.text ?? "")));
    const operation =
      /^(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|WITH|SET)\b/i
        .exec(sql)?.[1]
        ?.toUpperCase() ?? "OTHER";
    const row: RawPgRow = {
      start: performance.now(),
      operation,
      table: classifyTable(sql),
      sql,
    };
    if (activeCaptureFrames) {
      const stack = new Error().stack ?? "";
      row.frames = [
        ...stack.matchAll(/\/((?:apps|packages)\/[a-z0-9-]+\/src\/[a-zA-Z0-9_./-]+\.ts:\d+):/g),
      ]
        .map((match) => match[1]!)
        .filter(
          (frame) =>
            !frame.includes("/generated/") &&
            !frame.includes("chat-send-db-trace") &&
            !frame.includes("packages/db/src/database/"),
        )
        .slice(0, 5);
    }
    activeRows.push(row);

    const delayMs = activeDelayMs;
    const finish = () => {
      row.end = performance.now();
    };
    const callback = args.at(-1);
    if (typeof callback === "function") {
      const cb = callback as (...result: unknown[]) => void;
      args[args.length - 1] = (...result: unknown[]) => {
        const done = () => {
          finish();
          cb(...result);
        };
        if (delayMs > 0) setTimeout(done, delayMs);
        else done();
      };
      return original.apply(this, args);
    }
    const result = original.apply(this, args);
    if (result && typeof (result as Promise<unknown>).finally === "function") {
      return (result as Promise<unknown>).finally(async () => {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        finish();
      });
    }
    finish();
    return result;
  };
  pgInstalled = true;
}

function summarizeRows(
  rows: RawPgRow[],
  marks: { start: number; sent: number; runtime: number; modelRequest: number; boundary: number },
): {
  phases: Record<ChatSendDbPhase, PhaseTimingSummary>;
  commands: TracedSqlCommand[];
  dbInFlightMs: number;
} {
  const phaseOrder: Array<[ChatSendDbPhase, number]> = [
    ["send", marks.sent],
    ["executor", marks.runtime],
    ["pi", marks.modelRequest],
    ["after_counter", marks.boundary],
  ];
  const phases = {} as Record<ChatSendDbPhase, PhaseTimingSummary>;
  let from = 0;
  for (const [name, until] of phaseOrder) {
    let cursor = from;
    let busy = 0;
    let count = 0;
    for (const row of rows) {
      const start = row.start - marks.start;
      const end = row.end === undefined ? marks.boundary : row.end - marks.start;
      if (start >= from && start < until) count += 1;
      if (start >= until || end <= from) continue;
      busy += Math.max(0, Math.min(until, end) - Math.max(cursor, start));
      cursor = Math.max(cursor, end);
    }
    phases[name] = {
      count,
      dbInFlightMs: Math.round(busy * 100) / 100,
      otherMs: Math.round(Math.max(0, until - from - busy) * 100) / 100,
    };
    from = until;
  }

  const commands: TracedSqlCommand[] = [];
  for (const row of rows) {
    const at = row.start - marks.start;
    if (at >= marks.boundary) continue;
    const until = Math.min(
      marks.boundary,
      row.end === undefined ? marks.boundary : row.end - marks.start,
    );
    const phase: ChatSendDbPhase =
      at < marks.sent
        ? "send"
        : at < marks.runtime
          ? "executor"
          : at < marks.modelRequest
            ? "pi"
            : "after_counter";
    commands.push({
      number: commands.length + 1,
      phase,
      operation: row.operation,
      table: row.table,
      startMs: Math.round(at * 100) / 100,
      elapsedMs: Math.round((until - at) * 100) / 100,
      inFlightAtFetch: row.end === undefined,
      emptyRelation: row.sql.includes("IN (NULL)"),
      sessionConfig: row.table === "session",
      sql: row.sql,
      ...(row.frames ? { frames: row.frames } : {}),
    });
  }

  const dbInFlightMs =
    Math.round(Object.values(phases).reduce((sum, p) => sum + p.dbInFlightMs, 0) * 100) / 100;
  return { phases, commands, dbInFlightMs };
}

function assertLocalDatabaseUrl(databaseUrl: string) {
  const host = new URL(databaseUrl).hostname;
  assert(
    host === "127.0.0.1" || host === "localhost" || host === "::1",
    `Refusing to run chat DB trace against non-local host: ${host}`,
  );
}

/**
 * Runs a full local user chat send -> worker claim -> run assembly -> Pi runtime -> fake LLM fetch
 * against a local PostgreSQL database and returns every SQL command executed before fetch.
 */
export async function traceChatSendDb(
  options: TraceChatSendDbOptions,
): Promise<ChatSendDbTraceResult> {
  const mode = options.mode ?? "credits";
  const messageCount = options.messageCount ?? 50;
  const withToolHistory = options.withToolHistory ?? true;
  const dbDelayMs = options.dbDelayMs ?? 0;
  const captureStackFrames = options.captureStackFrames ?? false;

  assertLocalDatabaseUrl(options.databaseUrl);
  assert(Number.isInteger(dbDelayMs) && dbDelayMs >= 0 && dbDelayMs <= 2000);
  installPgQueryTrace();

  const dataDir = mkdtempSync(join(tmpdir(), "rakazo-chat-db-trace-"));
  const prevStackLimit = Error.stackTraceLimit;
  if (captureStackFrames) Error.stackTraceLimit = 50;

  const prevEnv = {
    MODEL_CREDIT_OFFERINGS: process.env.MODEL_CREDIT_OFFERINGS,
    PI_DEFAULT_PROVIDER: process.env.PI_DEFAULT_PROVIDER,
    PI_DEFAULT_MODEL: process.env.PI_DEFAULT_MODEL,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  };
  delete process.env.MODEL_CREDIT_OFFERINGS;
  process.env.PI_DEFAULT_PROVIDER = "openrouter";
  process.env.PI_DEFAULT_MODEL = DEFAULT_MODEL;
  process.env.OPENROUTER_API_KEY = FAKE_KEY;

  const sink = createTestSink();
  installLogger(createLogger({ service: "chat-db-trace", sinks: [sink] }));

  const db = createDb(options.databaseUrl, {
    encryptContent: true,
    keyProvider: new LocalKeyProvider([{ id: "trace", key: randomBytes(32) }]),
  });
  const prisma = db.prisma;
  const noop = async () => {};

  const marks = {
    start: 0,
    sent: 0,
    runtime: 0,
    modelRequest: 0,
    fetch: 0,
    requestBytes: 0,
  };
  let capturedRequest: AgentRunRequest | undefined;
  let capturedRows: RawPgRow[] = [];
  let workerPromise: Promise<{ error?: unknown }> | undefined;
  let wokeRunId: string | undefined;

  const ms = () => performance.now() - marks.start;

  const modelFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const arrived = ms();
    assert.equal(String(input), "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(marks.fetch, 0, "Unexpected second model call");
    marks.fetch = arrived;
    capturedRows = activeRows ?? [];
    activeRows = undefined;

    const rawBody = typeof init?.body === "string" ? init.body : "";
    marks.requestBytes = Buffer.byteLength(rawBody);
    const body = JSON.parse(rawBody) as { model: string; stream: boolean };
    assert.equal(body.model, DEFAULT_MODEL);
    assert.equal(body.stream, true);

    const chunk = {
      id: "fixture",
      choices: [
        { index: 0, delta: { role: "assistant", content: FAKE_REPLY }, finish_reason: "stop" },
      ],
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };

  const runtime = new PiAgentRuntime({ modelFetch });
  const originalRun = runtime.run.bind(runtime);
  runtime.run = (request, context) => {
    marks.runtime = ms();
    capturedRequest = request;
    const markStage = request.onResponseStage;
    request.onResponseStage = (stage) => {
      if (stage === "model_request" && marks.modelRequest === 0) {
        marks.modelRequest = ms();
      }
      markStage?.(stage);
    };
    return originalRun(request, context);
  };

  const secretStore = new EncryptedSecretStore(FAKE_ENCRYPTION_KEY);
  const events = createThreadEvents(prisma);
  const jobs = {
    enqueue: noop,
    enqueueIn: noop,
    enqueueManyIn: noop,
    cancel: noop,
    cancelIn: noop,
    close: noop,
  };
  const env = runRuntimeEnvFromProcess({
    DATA_DIR: dataDir,
    ENCRYPTION_KEY: FAKE_ENCRYPTION_KEY,
    PI_DEFAULT_PROVIDER: "openrouter",
    PI_DEFAULT_MODEL: DEFAULT_MODEL,
    OPENROUTER_API_KEY: FAKE_KEY,
    WEB_ORIGIN: "https://example.test",
  });
  const connectors = createConnectorRuntime(env, {
    prisma,
    events,
    jobs,
    secrets: secretStore,
  });
  const stack = createRunRuntime(env, connectors, {
    billingEnabled: true,
    messaging: { platforms: () => [] } as never,
    prisma,
    events,
    runtime,
    jobs: jobs as never,
    sandbox: new FakeSandboxProvider(),
    browser: new FakeBrowserProvider(),
    home: new LocalAgentHomeStore(dataDir),
    memory: new MarkdownMemoryStore(prisma),
    memoryProviders: new SpaceMemoryProviderResolver(prisma, secretStore),
    secretStore,
    artifacts: new LocalArtifactStore(dataDir),
    pageRevisionRuntime: runtime,
  });

  const apiJobs = new RunJobPublisher(
    prisma,
    jobs as never,
    {
      start: (runId: string) => {
        marks.sent = ms();
        wokeRunId = runId;
        workerPromise = stack.jobHandlers["run.continue"]({ runId } as never).then(
          () => ({}),
          (error: unknown) => ({ error }),
        );
      },
    } as never,
  );

  const apiDeps = {
    billing: createBillingService({
      prisma,
      provider: { describe: () => ({ capabilities: { modelCredits: true } }) } as never,
      webOrigin: "https://example.test",
    }),
    prisma,
    env: {
      agentRuntime: "pi" as const,
      defaultProvider: "openrouter",
      defaultModel: DEFAULT_MODEL,
      deploymentModelConfigured: true,
    },
    events,
    secrets: secretStore,
    sandbox: new FakeSandboxProvider(),
    jobs: apiJobs,
  };

  let createdIdentity:
    | { userId: string; spaceId: string; organizationId: string; address: string }
    | undefined;

  try {
    return await runAsSystem("chat send db trace", async () => {
      const address = `trace-${randomUUID()}@example.test`;
      const { threadId, botId, spaceId, userId } = await provisionMessagingIdentity(prisma, {
        provider: "email",
        address,
      });

      const { organizationId } = await prisma.space.findUniqueOrThrow({ where: { id: spaceId } });
      createdIdentity = { userId, spaceId, organizationId, address };
      const balanceMicros = 100_000_000n;
      await prisma.modelCreditAccount.upsert({
        where: { organizationId },
        create: { organizationId, mode: "credits", balanceMicros },
        update: { mode: "credits", balanceMicros },
      });
      await prisma.modelCreditLot.create({
        data: {
          id: randomUUID(),
          organizationId,
          amountMicros: balanceMicros,
          availableMicros: balanceMicros,
        },
      });

      if (mode === "personal") {
        const { id, ciphertext } = await secretStore.put(
          serializeModelSecret({ kind: "api_key", key: "fake-personal-key" }),
          {
            operationId: "trace-personal-key",
            traceId: "trace-personal-key",
            spaceId,
            userId,
            signal: new AbortController().signal,
          },
        );
        await prisma.secret.create({ data: { userId, id, ciphertext, kind: "model" } });
        const cred = await prisma.userModelCredential.create({
          data: { userId, provider: "openrouter", secretId: id, label: "Fixture" },
        });
        await prisma.userModelRoleChoice.create({
          data: {
            userId,
            role: "main",
            position: 0,
            credentialId: cred.id,
            provider: "openrouter",
            modelId: DEFAULT_MODEL,
          },
        });
      }

      if (messageCount > 0) {
        const tasks: Array<{
          id: string;
          threadId: string;
          botId: string;
          spaceId: string;
          userId: string;
          status: string;
          prompt: string;
        }> = [];
        const runs: Array<{
          id: string;
          threadId: string;
          botId: string;
          spaceId: string;
          userId: string;
          status: string;
          taskId: string;
          trigger: string;
        }> = [];
        const messages = Array.from({ length: messageCount }, (_, seq) => {
          const isBot = seq % 2 === 1;
          const text = isBot
            ? `Order ${seq} is pending delivery confirmation.`
            : `Check order ${seq + 1} against the inventory summary.`;
          const blocks: Array<Record<string, unknown>> = [{ kind: "text", text }];
          let toolHistory: string | undefined;
          let runId: string | undefined;
          if (isBot && withToolHistory) {
            const taskId = randomUUID();
            runId = randomUUID();
            tasks.push({
              id: taskId,
              threadId,
              botId,
              spaceId,
              userId,
              status: "completed",
              prompt: "Review delivery dates",
            });
            runs.push({
              id: runId,
              threadId,
              botId,
              spaceId,
              userId,
              status: "completed",
              taskId,
              trigger: "user",
            });
            blocks.unshift({ kind: "steps", steps: [{ label: "Read page", count: 1 }] });
            toolHistory = JSON.stringify({
              steps: [
                {
                  tool: "web_fetch",
                  calls: [
                    {
                      arguments: JSON.stringify({ url: `https://inventory.example.test/${seq}` }),
                      result: JSON.stringify({ reference: `dispatch-${seq}`, status: "pending" }),
                    },
                  ],
                },
              ],
            });
          }
          return {
            threadId,
            seq,
            role: isBot ? "bot" : "user",
            ...(isBot ? { botId } : { authorUserId: userId }),
            blocks,
            ...(runId ? { runId, toolHistory } : {}),
          };
        });
        if (withToolHistory) {
          await prisma.task.createMany({ data: tasks });
          await prisma.run.createMany({ data: runs });
        }
        await prisma.message.createMany({ data: messages as never });
        await prisma.thread.update({
          where: { id: threadId },
          data: { nextMessageSeq: messageCount },
        });
      }

      sink.events.length = 0;
      activeDelayMs = dbDelayMs;
      activeCaptureFrames = captureStackFrames;
      activeRows = [];
      marks.start = performance.now();

      const prompt = "Which open orders need a delivery date?";
      const { runId } = await runAsTenant({ spaceId, userId }, () =>
        sendAsUser(
          apiDeps as never,
          { spaceId, userId, email: address, isDeploymentOwner: false },
          { botId, expectedThreadId: threadId, text: prompt, clientNonce: randomUUID() },
        ),
      );
      assert(runId, "sendAsUser did not return runId");
      assert.equal(wokeRunId, runId, "sendAsUser did not enqueue run.continue for the run");
      const workerResult = await workerPromise;
      if (workerResult && "error" in workerResult && workerResult.error) {
        throw workerResult.error;
      }

      const run = await prisma.run.findUniqueOrThrow({ where: { id: runId } });
      assert.equal(run.status, "completed", run.error ?? run.status);
      assert(capturedRequest, "PiAgentRuntime did not receive request");
      assert(marks.fetch > 0, "Fake modelFetch was not called");

      const { phases, commands, dbInFlightMs } = summarizeRows(capturedRows, {
        start: marks.start,
        sent: marks.sent,
        runtime: marks.runtime,
        modelRequest: marks.modelRequest || marks.fetch,
        boundary: marks.fetch,
      });

      const tableCounts = new Map<string, number>();
      const sqlGroups = new Map<string, TracedSqlCommand[]>();
      for (const cmd of commands) {
        tableCounts.set(cmd.table, (tableCounts.get(cmd.table) ?? 0) + 1);
        if (cmd.operation !== "BEGIN" && cmd.operation !== "COMMIT" && !cmd.sessionConfig) {
          const list = sqlGroups.get(cmd.sql) ?? [];
          list.push(cmd);
          sqlGroups.set(cmd.sql, list);
        }
      }

      const duplicates: DuplicateSqlGroup[] = [];
      for (const [sql, group] of sqlGroups) {
        if (group.length > 1) {
          duplicates.push({
            count: group.length,
            table: group[0]!.table,
            sql,
            numbers: group.map((c) => c.number),
            phases: group.map((c) => c.phase),
            ...(group[0]!.frames ? { frames: group[0]!.frames } : {}),
          });
        }
      }
      duplicates.sort((a, b) => b.count - a.count || a.table.localeCompare(b.table));

      const emptyRelations = commands.filter((c) => c.emptyRelation);
      const sessionConfigCommands = commands.filter((c) => c.sessionConfig).length;
      const duplicateExtraCommands = duplicates.reduce((sum, d) => sum + (d.count - 1), 0);

      const stages: Record<string, number> = {};
      for (const event of sink.events) {
        if (
          event.message !== "run.send_timing" &&
          event.message !== "run.assembly_timing" &&
          event.message !== "run.response_timing"
        ) {
          continue;
        }
        const prefix = event.message === "run.send_timing" ? "api_" : "";
        for (const [k, v] of Object.entries(event)) {
          if (k.startsWith("run.") && !k.endsWith("_unix_ms") && typeof v === "number") {
            stages[prefix + k.slice(4)] = v;
          }
        }
      }

      return {
        mode,
        messageCount,
        dbDelayMs,
        totalCommands: commands.length,
        duplicateExtraCommands,
        emptyRelationCommands: emptyRelations.length,
        sessionConfigCommands,
        sendToFetchMs: Math.round(marks.fetch * 100) / 100,
        dbInFlightMs,
        requestBytes: marks.requestBytes,
        phases,
        byTable: [...tableCounts.entries()]
          .map(([table, count]) => ({ table, count }))
          .sort((a, b) => b.count - a.count || a.table.localeCompare(b.table)),
        duplicates,
        emptyRelations,
        commands,
        stages,
      };
    });
  } finally {
    activeRows = undefined;
    activeDelayMs = 0;
    activeCaptureFrames = false;
    Error.stackTraceLimit = prevStackLimit;
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (createdIdentity) {
      await runAsSystem("cleanup chat db trace", async () => {
        await prisma.messagingIdentity.deleteMany({
          where: { address: createdIdentity!.address },
        });
        await prisma.space.deleteMany({ where: { id: createdIdentity!.spaceId } });
        await prisma.organization.deleteMany({
          where: { id: createdIdentity!.organizationId },
        });
        await prisma.user.deleteMany({ where: { id: createdIdentity!.userId } });
      });
    }
    await db.prisma.$disconnect();
    await db.pool.end();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

export function formatChatSendDbTrace(result: ChatSendDbTraceResult): string {
  const lines: string[] = [];
  lines.push(
    `Chat send -> fetch DB trace (${result.mode}, ${result.messageCount} msgs, dbDelay=${result.dbDelayMs}ms)`,
  );
  lines.push(
    `  Total SQL: ${result.totalCommands} | Duplicates: +${result.duplicateExtraCommands} | IN (NULL): ${result.emptyRelationCommands} | set_config: ${result.sessionConfigCommands}`,
  );
  lines.push(
    `  send_to_fetch: ${result.sendToFetchMs.toFixed(1)} ms | db_in_flight: ${result.dbInFlightMs.toFixed(1)} ms | payload: ${result.requestBytes.toLocaleString()} B`,
  );
  lines.push("");
  lines.push("  Phases:");
  for (const [phase, info] of Object.entries(result.phases)) {
    lines.push(
      `    ${phase.padEnd(14)} cmds=${String(info.count).padStart(3)}  db_in_flight=${info.dbInFlightMs.toFixed(1).padStart(6)} ms  other=${info.otherMs.toFixed(1).padStart(6)} ms`,
    );
  }
  lines.push("");
  lines.push("  Top tables:");
  for (const { table, count } of result.byTable.slice(0, 12)) {
    lines.push(`    ${table.padEnd(28)} ${count}`);
  }
  if (result.duplicates.length > 0) {
    lines.push("");
    lines.push("  Exact duplicate SQL:");
    for (const dup of result.duplicates) {
      const refs = dup.numbers.map((n, i) => `#${n}(${dup.phases[i]})`).join(", ");
      const frame = dup.frames?.[0] ? ` @ ${dup.frames[0]}` : "";
      lines.push(`    x${dup.count} ${dup.table.padEnd(26)} ${refs}${frame}`);
    }
  }
  if (result.emptyRelations.length > 0) {
    lines.push("");
    lines.push("  IN (NULL) empty-relation queries:");
    for (const item of result.emptyRelations) {
      const frame = item.frames?.[0] ? ` @ ${item.frames[0]}` : "";
      lines.push(`    #${item.number} (${item.phase}) ${item.table}${frame}`);
    }
  }
  return lines.join("\n");
}
