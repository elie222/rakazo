import { setTimeout as sleep } from "node:timers/promises";
import type { JobPublisher, JobQueueOrder, JobWorkerHost } from "@rakazo/adapter-kit";
import { liveModelCatalogEnabled, unwrapEnvFromKeyManager } from "@rakazo/adapters";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import {
  exitOnShutdownSignalsDuringStartup,
  STOP_WITH_COMPUTERS_SIGNAL,
  stopOnShutdownSignals,
} from "@rakazo/core/node/shutdown-signals";
import { startWorkerHealth, watchWorkerMemory } from "./health.js";

exitOnShutdownSignalsDuringStartup();
loadRootEnv();
await unwrapEnvFromKeyManager();

import {
  AppTriggerService,
  apnsVoipConfig,
  CodexCatalogCache,
  closeServerFoundation,
  configuredAppTriggerRegistry,
  configuredBotEmailProvider,
  configuredEmailProvider,
  configuredMessaging,
  configuredPhoneCalls,
  contentKeyProviderFromEnv,
  createAbandonedWorkerSweeper,
  createAgentHomeStore,
  createArtifactStore,
  createCloudAgentConnection,
  createConnectorRuntime,
  createDeadJobPruner,
  createLifecycleEmailSender,
  createMediaGenerationProvider,
  createMeetingServices,
  createPaymentWalletProvider,
  createPostgresReconciliationLeadership,
  createPushDelivery,
  createReservedGraphileJobWorkerHost,
  createRoutineRetryNoticeReconciler,
  createRunReconciler,
  createRunRuntime,
  createRunSandbox,
  drainRunAttempts,
  emailProviderConfigFromEnv,
  GraphileJobPublisher,
  homeCacheSweeper,
  homeStorageSweeper,
  InMemoryJobQueue,
  machineCleanupRecords,
  messagingEnvFromProcess,
  openAiCompatAllowPublicHosts,
  PiAgentRuntime,
  PostgresRealtimeFanout,
  RemoteDiskAgentHomeStore,
  RunJobPublisher,
  RunStarter,
  RunWorkerHost,
  recoverCliCleanups,
  resolvePiSessionRoot,
  resolveSandboxProvider,
  runRuntimeEnvFromProcess,
  ScriptedAgentRuntime,
  SpaceMemoryProviderResolver,
  sandboxProviderOptionsFromEnv,
  shutdownPiTelemetry,
  startServerFoundation,
  stopRunningComputers,
  UserDevices,
  userDeviceForwardSecret,
  withHostComputerScreen,
  withRunWorker,
} from "@rakazo/adapters";
import { emailCopyAvailable } from "@rakazo/auth/email-copy";
import { LIFECYCLE_EMAIL_KINDS } from "@rakazo/contracts";
import { abortableDelay, parseEnvFlag } from "@rakazo/core";
import {
  MAX_SANDBOX_COMMAND_TIMEOUT_MS,
  sandboxCommandTimeoutExceedsMax,
} from "@rakazo/core/node/sandbox-command";
import { resolveEncryptionKey, resolveSupervisorToken } from "@rakazo/core/node/secrets-guard";
import {
  createDb,
  databaseCapacityBackoffMs,
  databaseOutage,
  migrateBoardsToCollections,
  parsePositiveInteger,
  requireBillingConfiguration,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort, SERVICE_NAMES } from "@rakazo/logging";
import { createRootLogger } from "@rakazo/logging/axiom";
import { watchEventLoopStalls } from "@rakazo/logging/event-loop";
import { MarkdownMemoryStore } from "@rakazo/memory";

const logger = await createRootLogger(SERVICE_NAMES.worker);

async function main() {
  const stopStallWatch = watchEventLoopStalls("worker.event_loop_stalled");
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (sandboxCommandTimeoutExceedsMax(process.env))
    logger.warn("SANDBOX_COMMAND_TIMEOUT_MS is above the maximum; using the maximum", {
      maximumMs: MAX_SANDBOX_COMMAND_TIMEOUT_MS,
    });
  const poolMax = parsePositiveInteger(process.env.DB_POOL_MAX, 8);
  // Three queue listeners and reconciliation leadership hold connections. Leave
  // room for job queries and transactions instead of starting a stalled worker.
  if (process.env.WAKEUP_DRIVER !== "memory" && poolMax < 6)
    throw new Error("DB_POOL_MAX must be at least 6 for the Graphile worker");
  // Prisma, queue publishing, the three queue listeners and reconciliation
  // leadership share one bounded pool rather than opening a pool per component.
  // A larger max competes for Postgres max_connections (53300).
  const created = createDb(databaseUrl, {
    poolMax,
    idleTimeoutMillis: parsePositiveInteger(process.env.DB_POOL_IDLE_MS, 0),
    applicationName: "rakazo-worker",
    keyProvider: contentKeyProviderFromEnv(),
  });
  const { pool } = created;
  // Fails closed like the API, whose billing setting the worker reads: workers hold no billing keys.
  const settings = await created.prisma.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { modelCreditsEnabled: true },
  });
  requireBillingConfiguration(Boolean(settings?.modelCreditsEnabled));
  // Migrate legacy Kanban boards into Collections once on worker boot (where content keys / KMS
  // are available; the schema-only `migrate` container intentionally has no encryption keys).
  // Fail startup if the copy errors so the worker retries instead of letting a later deferred
  // drop remove uncopied tickets.
  {
    const client = await pool.connect();
    let locked = false;
    try {
      await client.query(
        "SELECT pg_advisory_lock(hashtext('rakazo:migrate-boards-to-collections'))",
      );
      locked = true;
      const result = await runAsSystem("migrate boards to collections", () =>
        migrateBoardsToCollections(created.prisma),
      );
      if (result.boardsMigrated > 0 || result.ticketsMigrated > 0) {
        logger.info("Migrated legacy boards to collections", result);
      }
    } finally {
      if (locked) {
        await bestEffort(
          "unlock legacy board migration advisory lock",
          client.query(
            "SELECT pg_advisory_unlock(hashtext('rakazo:migrate-boards-to-collections'))",
          ),
        );
      }
      client.release();
    }
  }
  const foundation = await startServerFoundation({
    prisma: created.prisma,
    realtime: new PostgresRealtimeFanout({
      connectionString: process.env.REALTIME_DATABASE_URL ?? databaseUrl,
      publisher: pool,
    }),
    encryptionKey: resolveEncryptionKey(process.env),
    runningExperiments: process.env.EXPERIMENTS,
  });
  const { prisma, realtime, secrets, analytics, experiments, events } = foundation;
  // Fail at boot rather than on the first catalog read, which would fail a run.
  liveModelCatalogEnabled(process.env);
  const env = runRuntimeEnvFromProcess(process.env);
  // Read per request by model connections; refuse a bad value at boot like the API does.
  openAiCompatAllowPublicHosts();
  const runtime =
    process.env.AGENT_RUNTIME === "scripted"
      ? new ScriptedAgentRuntime()
      : new PiAgentRuntime({ sessionRoot: resolvePiSessionRoot(env.dataDir) });
  const sandboxProvider = resolveSandboxProvider(process.env);
  const sandboxOptions = sandboxProviderOptionsFromEnv(process.env);
  const memoryProviders = new SpaceMemoryProviderResolver(prisma, secrets);
  const home = createAgentHomeStore(env.dataDir, prisma, process.env, {
    saveLimits: env.workspaceSaveLimits,
    pool: pool,
  });
  const artifacts = createArtifactStore(env.dataDir, prisma);
  const shutdown = new AbortController();
  const inMemoryJobs = process.env.WAKEUP_DRIVER === "memory" ? new InMemoryJobQueue() : undefined;
  // A stop lets the runs this worker is executing end their turn before they are handed back.
  // Only where the deployment says a stopping worker is left alone that long: one killed
  // within seconds would leave a run mid-turn waiting for its lease to expire.
  const draining = process.env.RUN_DRAIN_ENABLED === "true";
  const runDrain = drainRunAttempts(shutdown.signal, draining);
  const runs = new RunStarter(realtime, { signal: shutdown.signal });
  const stopMemoryWatch = watchWorkerMemory(() => runs.activeRuns, shutdown.signal);
  const jobs: JobPublisher & JobQueueOrder =
    inMemoryJobs ?? new RunJobPublisher(prisma, new GraphileJobPublisher(pool, prisma), runs);
  foundation.useJobs(jobs);
  const connectors = createConnectorRuntime(env, { prisma, secrets, events, jobs });
  const sandbox = await createRunSandbox(sandboxProvider, {
    ...sandboxOptions,
    supervisorUrl: process.env.SANDBOX_SUPERVISOR_URL ?? "http://127.0.0.1:7091",
    supervisorToken: sandboxProvider === "docker" ? resolveSupervisorToken(process.env) : undefined,
    dataDir: env.dataDir,
    prisma,
    secrets,
    unreferencedMachines: machineCleanupRecords(jobs),
    remoteDiskHome: home instanceof RemoteDiskAgentHomeStore ? home : undefined,
  });
  const { messaging, installations: messagingInstallations } = configuredMessaging({
    prisma,
    secrets,
    jobs,
    env: {
      ...messagingEnvFromProcess(process.env),
      slackClientId: process.env.SLACK_CLIENT_ID?.trim() || undefined,
      slackClientSecret: process.env.SLACK_CLIENT_SECRET?.trim() || undefined,
    },
    deploymentModelConfigured: env.deploymentModelConfigured,
    openSignup: process.env.MESSAGING_OPEN_SIGNUP === "true",
    // Never poll inbound here: the API process owns the inbound sink.
    pollInboundMessages: false,
  });
  // One provider instance so emulator launches and polls share the same Map.
  const cloudAgent = createCloudAgentConnection();
  const paymentWallet = await createPaymentWalletProvider();
  const mediaGeneration = createMediaGenerationProvider();
  // Shared with the reconciler so a stuck wait uses the same push path as a finish notice.
  const { notifications, workActivities } = await createPushDelivery({
    prisma,
    jobs,
    encryptionKey: env.encryptionKey,
    expoAccessToken: process.env.EXPO_ACCESS_TOKEN,
    pushPreviewsEnabled: parseEnvFlag(
      "PUSH_PREVIEWS_ENABLED",
      process.env.PUSH_PREVIEWS_ENABLED,
      true,
    ),
    apnsVoip: apnsVoipConfig(process.env),
  });
  foundation.useWorkActivities(workActivities);
  const email = configuredBotEmailProvider({
    smtpUrl: process.env.BOT_EMAIL_SMTP_URL?.trim() || undefined,
    domain: process.env.INBOUND_EMAIL_DOMAIN?.trim() || undefined,
  });
  // Account mail, for the lifecycle mails the queue holds. A job whose mail has no copy here, or
  // with no account mail at all, is dropped. Read only when some lifecycle mail has copy, so
  // incomplete mail settings never stop a worker that sends none.
  const lifecycleEmailKinds = LIFECYCLE_EMAIL_KINDS.filter((kind) => emailCopyAvailable(kind));
  const accountEmail =
    lifecycleEmailKinds.length > 0
      ? configuredEmailProvider(emailProviderConfigFromEnv(process.env))
      : undefined;
  const lifecycleEmail = accountEmail
    ? createLifecycleEmailSender({
        kinds: lifecycleEmailKinds,
        prisma,
        email: accountEmail,
        jobs,
        analytics,
      })
    : undefined;
  const {
    provider: meetingProvider,
    meetings,
    calendar: meetingCalendar,
  } = await createMeetingServices({ prisma, jobs, events, env });
  const phoneCalls = await configuredPhoneCalls({ prisma, events, jobs, realtime, notifications });
  const appTriggerOrigin = process.env.API_URL?.trim() || env.webOrigin;
  const appTriggerRegistry = configuredAppTriggerRegistry({
    ...process.env,
    API_URL: appTriggerOrigin,
  });
  const appTriggers =
    appTriggerRegistry.list().length > 0
      ? new AppTriggerService(prisma, appTriggerRegistry, {
          encryptionKey: env.encryptionKey,
          apiOrigin: appTriggerOrigin,
        })
      : undefined;
  const { executor, jobHandlers, messagingDelivery, teamChat } = createRunRuntime(env, connectors, {
    analytics,
    appTriggers,
    experiments,
    phoneCalls,
    pageRevisionRuntime: new PiAgentRuntime(),
    mediaGeneration,
    meetingWork: meetingProvider && meetings.work.bind(meetings),
    meetingCalendar,
    prisma,
    runtime,
    // Live per-account Codex catalog; never refreshes or writes credentials.
    codexCatalog: new CodexCatalogCache(),
    sandbox,
    memory: new MarkdownMemoryStore(prisma),
    memoryProviders,
    home,
    artifacts,
    secretStore: secrets,
    notifications,
    jobs,
    events,
    email,
    lifecycleEmail,
    messaging,
    isMessagingInstallationActive: messagingInstallations
      ? (id: string) => messagingInstallations.isActive(id)
      : undefined,
    cloudAgent,
    // Device sockets live in an API process; the worker forwards to whichever one holds it.
    userDevices: withHostComputerScreen(
      parseEnvFlag("USER_DEVICES_ENABLED", process.env.USER_DEVICES_ENABLED, true)
        ? new UserDevices({
            prisma,
            forwardSecret: userDeviceForwardSecret(env.encryptionKey),
          })
        : undefined,
      {
        prisma,
        sandboxKind: sandboxProvider,
        url: sandboxOptions.hostComputerUrl,
        token: sandboxOptions.hostComputerToken,
      },
    ),
    paymentWallet,
    realtime,
    ...runDrain.signals,
  });

  const jobHost: JobWorkerHost =
    inMemoryJobs ??
    withRunWorker(
      new RunWorkerHost(prisma, realtime, runs, { pool }),
      createReservedGraphileJobWorkerHost(pool, {
        concurrency: parsePositiveInteger(process.env.GRAPHILE_WORKER_CONCURRENCY, 4),
      }),
    );

  let lastTriggerRenewAt = 0;

  const reconciler = createRunReconciler(
    {
      analytics,
      prisma,
      secretStore: secrets,
      phoneCalls,
      jobs,
      events,
      notifications,
      cloudAgent,
      userCloudAgents: connectors.userCloudAgents,
      paymentWallet,
      mediaGeneration,
    },
    {
      leadership: createPostgresReconciliationLeadership(pool),
      reconcileRoutineRetryNotices: inMemoryJobs
        ? undefined
        : createRoutineRetryNoticeReconciler(pool, (runId) =>
            executor.notifyRoutineRetryAttemptsExhausted(runId),
          ),
      reconcileHomeCache: homeCacheSweeper(home, { pool, sandbox, signal: shutdown.signal }),
      reconcileHomeStorage: homeStorageSweeper(home, shutdown.signal),
      reconcileCliCleanups: inMemoryJobs ? undefined : () => recoverCliCleanups(pool),
      reconcileDeadJobs: inMemoryJobs ? undefined : createDeadJobPruner(pool),
      reconcileAbandonedWorkers: inMemoryJobs ? undefined : createAbandonedWorkerSweeper(pool),
      reconcileAppTriggers: appTriggers
        ? async () => {
            await appTriggers.reconcileMissingTriggers();
            const now = Date.now();
            if (now - lastTriggerRenewAt < 6 * 60 * 60 * 1000) return;
            lastTriggerRenewAt = now;
            await appTriggers.renewExpiringTriggers();
          }
        : undefined,
    },
    { messagingDelivery, teamChat },
  );
  let stopHealth: (() => Promise<void>) | undefined;
  let stopping = false;
  let stopped: Promise<void> | undefined;
  let stopComputers = false;
  const stop = () =>
    (stopped ??= (async () => {
      stopping = true;
      shutdown.abort();
      try {
        await stopHealth?.();
        const drained = reconciler.stop().then(() => jobHost.stop());
        if (stopComputers) {
          // A stuck or failed job must not cost the computers their save.
          await Promise.race([bestEffort("drain jobs", drained), abortableDelay(60_000)]);
          await bestEffort(
            "stop running computers",
            stopRunningComputers({ prisma, sandbox, home, jobs, events }),
          );
        } else await drained;
        await email?.drain?.();
        await accountEmail?.drain?.();
        await closeServerFoundation(foundation, { jobs, connectors });
        // Once the job hosts have stopped, only work they gave up on can still hold a
        // connection, such as Graphile's listener whose UNLISTEN never answered, so the
        // wait is bounded; the process exits right after.
        await Promise.race([bestEffort("close database pool", pool.end()), abortableDelay(10_000)]);
      } finally {
        stopStallWatch();
        stopMemoryWatch();
        await analytics?.flush();
        await shutdownPiTelemetry();
        await logger.flush({ timeoutMs: 2_000 });
      }
    })());
  const stopNow = () => {
    runDrain.end();
    return stop();
  };
  // Exit rather than wait on a hung job that was handed back, which another worker now retries.
  // process.exitCode keeps a crash that arrives while draining from exiting as a clean stop.
  const stopForShutdown = () =>
    stop().then(
      () => process.exit(),
      async (error) => {
        logger.error("worker shutdown failed", error);
        await logger.flush({ timeoutMs: 2_000 });
        process.exit(1);
      },
    );
  stopOnShutdownSignals(stopForShutdown);
  // The desktop stack quits the worker with this signal so it also saves and stops its computers.
  process.on(STOP_WITH_COMPUTERS_SIGNAL, () => {
    stopComputers = true;
    // Bot turns hand themselves back now and resume on the next launch.
    runDrain.end();
    void stopForShutdown();
  });
  // graphile-worker fires completeJob()/failJobs() without awaiting them. When the
  // database is unavailable (53300, a saturated pool's checkout timeout, read-only
  // during a failover) that rejection is unhandled. Exiting on 53300 is a crash loop:
  // Docker restarts the process before Postgres has reaped the old backends. Exiting
  // on a checkout timeout aborts every active run over one transient stall. Stay up on
  // those rejections only, logged once per outage — do not resume after
  // uncaughtException (Node leaves the process in an undefined state).
  process.on("uncaughtException", (error) => {
    logger.error("uncaughtException", error);
    process.exitCode = 1;
    void stopNow().finally(() => process.exit(1));
  });
  process.on("unhandledRejection", (reason) => {
    if (databaseOutage.failed(reason, "job queue")) return;
    logger.error("unhandledRejection", reason);
    process.exitCode = 1;
    void stopNow().finally(() => process.exit(1));
  });

  // Direct runs may already be active while the scheduler waits for the database: out of
  // capacity, read-only or unreachable. Keep retrying without exiting, logging the outage
  // once; the handlers above drain them on shutdown.
  for (let attempt = 0; !stopping; attempt += 1) {
    try {
      await jobHost.start(jobHandlers);
      databaseOutage.succeeded();
      break;
    } catch (error) {
      if (stopping) return;
      if (!databaseOutage.failed(error, "worker start", { fromDatabaseConnection: true })) {
        await stopNow();
        throw error;
      }
      await sleep(databaseCapacityBackoffMs(attempt), undefined, { signal: shutdown.signal }).catch(
        () => undefined,
      );
    }
  }
  if (stopping) return;
  reconciler.start();
  // Docker restarts an exited worker but not an unhealthy one. A runner that stays down while the
  // database answers gets a fresh process; during an outage the runner relaunches by itself, and
  // a restarted worker would only fail its startup against the same database.
  stopHealth = startWorkerHealth(
    {
      reconciled: reconciler.lastCompletedAt,
      jobsDownSince: () => jobHost.jobsDownSince?.(),
    },
    (downMs) => {
      if (databaseOutage.unavailable || stopping) return;
      logger.error("job runner stayed down; exiting", undefined, { "jobs.down_ms": downMs });
      process.exitCode = 1;
      void stopNow().finally(() => process.exit(1));
    },
  );

  logger.info("worker ready", { degraded: secrets.describe().capabilities.degraded ?? false });
}

// The worker only does cross-tenant work: job dispatch, reconcilers, leadership and
// realtime, all keyed by ids rather than a signed-in user. This is its one
// row-level security bypass; jobs re-enter it explicitly (see wakeup.ts).
runAsSystem("worker process", main).catch(async (error) => {
  logger.error("worker startup failed", error);
  await logger.flush({ timeoutMs: 2_000 });
  // jobHost.start retries 53300 without bound above, so a saturated Postgres at
  // that step does not reach here. Other startup failures still exit.
  process.exit(1);
});
