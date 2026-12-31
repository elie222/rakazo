import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, globSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { createApp } from "@rakazo/api/app";
import { errorMessage } from "@rakazo/core";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import type { runAsSystem as RunAsSystem } from "@rakazo/db";
import { TEST_BILLING_CONFIGURATION } from "../billing-configuration.js";
import { fastTestPasswordHasher } from "../fast-password-hasher.js";
import { createModelConnectionFixtureFetch } from "../model-connection-fixture.js";
import { ModelOAuthEmulator } from "../model-oauth-emulator.js";
import { pinLocalSecretStore } from "../pin-secret-store.js";
import { PluginMarketplaceFixture } from "../plugin-marketplace-fixture.js";
import { selectBalancedE2eShard, selectBalancedIntegrationShard } from "./e2e-shards.js";
import { startPostgres } from "./postgres.js";
import { runProcess } from "./process.js";

loadRootEnv();

if (!process.env.VERIFY_PROVIDERS) pinLocalSecretStore();

const integration = process.argv.includes("--integration");
const e2e = process.argv.includes("--e2e");
const headed = process.argv.includes("--headed");
const sandboxArg = process.argv.find((arg) => arg.startsWith("--sandbox="));
const specs = process.argv
  .filter((arg) => arg.startsWith("--spec="))
  .map((arg) => arg.slice("--spec=".length));
const grepArg = process.argv.find((arg) => arg.startsWith("--grep="));
const shardArg = process.argv.find((arg) => arg.startsWith("--shard="));
const runtimeArg = process.argv.find((arg) => arg.startsWith("--runtime="));
const sandboxProvider = sandboxArg?.slice("--sandbox=".length) ?? "fake";
const [e2eSpec] = specs;
const e2eGrep = grepArg?.slice("--grep=".length);
const shard = shardArg?.slice("--shard=".length);
const agentRuntime = runtimeArg?.slice("--runtime=".length) ?? "scripted";

if (Number(integration) + Number(e2e) !== 1) {
  throw new Error("Pass exactly one of --integration or --e2e");
}
if (
  !["fake", "e2b", "novita", "daytona", "boat", "boxd", "instabox", "cubicle"].includes(
    sandboxProvider,
  )
) {
  throw new Error(
    'Sandbox must be "fake", "e2b", "novita", "daytona", "boat", "boxd", "instabox", or "cubicle"',
  );
}
if (integration && sandboxProvider !== "fake") {
  throw new Error("Integration tests only support the fake sandbox");
}
if (agentRuntime !== "pi" && agentRuntime !== "scripted") {
  throw new Error('Runtime must be "pi" or "scripted"');
}
if (sandboxProvider === "e2b" && !process.env.E2B_API_KEY) {
  throw new Error("E2B_API_KEY is required when --sandbox=e2b");
}
if (sandboxProvider === "novita" && !process.env.NOVITA_API_KEY) {
  throw new Error("NOVITA_API_KEY is required when --sandbox=novita");
}
if (sandboxProvider === "daytona" && !process.env.DAYTONA_API_KEY) {
  throw new Error("DAYTONA_API_KEY is required when --sandbox=daytona");
}
if (sandboxProvider === "boat" && !process.env.BOAT_API_KEY) {
  throw new Error("BOAT_API_KEY is required when --sandbox=boat");
}
if (sandboxProvider === "boxd" && !process.env.BOXD_API_KEY) {
  throw new Error("BOXD_API_KEY is required when --sandbox=boxd");
}
if (sandboxProvider === "instabox" && !process.env.INSTABOX_API_KEY) {
  throw new Error("INSTABOX_API_KEY is required when --sandbox=instabox");
}
if (sandboxProvider === "cubicle" && !process.env.CUBICLE_API_KEY) {
  throw new Error("CUBICLE_API_KEY is required when --sandbox=cubicle");
}

async function main() {
  const mode = integration ? "integration" : "e2e";
  const reportDir = path.resolve("test-report", mode);
  await mkdir(reportDir, { recursive: true });
  const container = await startPostgres();
  try {
    // Migrations run as the container superuser and the e2e API connects as the
    // runtime login, so row-level security is enforced as in a deployment.
    // Test code that seeds or inspects rows directly connects as the owner.
    const migrationUrl = container.getConnectionUri();
    const runtimeUrl = new URL(migrationUrl);
    runtimeUrl.username = "rakazo_app";
    runtimeUrl.password = "rakazo-test-runtime";
    const databaseUrl = runtimeUrl.toString();
    const apiPort = Number(process.env.API_PORT ?? 3110);
    // Integration starts no web server; its tests send the default web origin.
    const webPort = Number(process.env.WEB_PORT ?? (integration ? 5173 : 5180));
    const webOrigin = `http://127.0.0.1:${webPort}`;

    process.env.DATABASE_URL = databaseUrl;
    process.env.DATABASE_MIGRATION_URL = migrationUrl;
    process.env.REALTIME_DATABASE_URL = databaseUrl;
    process.env.VERIFY_DATABASE = "1";
    process.env.WAKEUP_DRIVER = "memory";
    process.env.SANDBOX_PROVIDER = sandboxProvider;
    process.env.AGENT_RUNTIME = agentRuntime;
    process.env.RAKAZO_LIVE_MODEL_CATALOG = "off";
    process.env.BILLING_CONFIGURATION = JSON.stringify(TEST_BILLING_CONFIGURATION);
    if (!integration) {
      process.env.PHONE_CALLS_ENABLED = "true";
      process.env.INBOUND_EMAIL_DOMAIN = "bots.rakazo.test";
      process.env.INBOUND_EMAIL_SECRET = "test-inbound-email-secret-test-32chars";
      // The offline wallet, so Settings shows Wallet and sign-in completes without a provider.
      process.env.PAYMENT_WALLET_PROVIDER = "emulator";
      process.env.MEETING_PROVIDER = "emulator";
      process.env.MEETING_SIGNING_KEY = "test-meeting-signing-key-test-32chars";
      process.env.MEETING_PUBLIC_ORIGIN = "";
      process.env.RAKAZO_NAV_LINKS = JSON.stringify([
        { id: "clients", label: "Clients", path: "/ext/clients/" },
      ]);
    }
    // Playwright/E2E force the offline cloud-agent emulator; clear Cursor keys so cards never hit a live VM.
    process.env.CLOUD_AGENT_PROVIDER = "emulator";
    delete process.env.CURSOR_API_KEY;
    process.env.COMPOSIO_API_KEY = "";
    process.env.BETTER_AUTH_SECRET = "test-secret-test-secret-32chars!";
    process.env.ENCRYPTION_KEY = "test-encryption-key-test-encryption-key";
    process.env.SANDBOX_SUPERVISOR_TOKEN = "test-supervisor-token-test-32chars";
    process.env.SCREEN_PROXY_SECRET = "test-screen-proxy-secret-test-32chars";
    process.env.BETTER_AUTH_URL = webOrigin;
    process.env.WEB_ORIGIN = webOrigin;
    process.env.API_PORT = String(apiPort);
    process.env.API_URL = `http://127.0.0.1:${apiPort}`;
    process.env.API_PROXY_TARGET = `http://127.0.0.1:${apiPort}`;
    process.env.WEB_PORT = String(webPort);
    process.env.PLAYWRIGHT_BASE_URL = webOrigin;
    process.env.DATA_DIR = path.join(reportDir, "data");
    process.env.SIGNUPS_ENABLED = "true";
    process.env.SIGNUP_ALLOWLIST = "";
    // Model and speech fixtures listen on loopback, and most test accounts are not the owner.
    process.env.MCP_ALLOW_PRIVATE_ENDPOINT = "true";
    if (!integration) {
      // The scripted bot registers a stdio server, and the MCP settings offer stdio.
      process.env.MCP_STDIO_ENABLED = "true";
      process.env.MCP_STDIO_ALLOWED_COMMANDS = "echo";
    }
    process.env.CI = "1";

    const skipPrismaGenerate =
      process.env.CI_PRISMA_GENERATED === "1" &&
      existsSync(path.resolve("packages/db/src/generated/prisma/client.ts"));
    if (!skipPrismaGenerate) {
      await runProcess("pnpm", ["--filter", "@rakazo/db", "generate"], process.env);
    }

    const playwrightEnv = !integration
      ? {
          ...process.env,
          CI: "1",
          DATABASE_URL: migrationUrl,
          // Pin English so e2e selectors match source messages regardless of runner locale.
          VITE_DEFAULT_UI_LOCALE: "en",
        }
      : undefined;
    // Start shard discovery after Prisma generate (some nightly specs import @rakazo/db) so it
    // overlaps migrations and API boot without racing on the generated client.
    const balancedSpecsPromise =
      playwrightEnv && shard && !e2eSpec && !e2eGrep
        ? selectBalancedE2eShard(shard, playwrightEnv)
        : Promise.resolve(null);
    // Avoid unhandled rejection if migrations or API boot fail before we await shard discovery.
    balancedSpecsPromise.catch(() => undefined);

    const db = await import("@rakazo/db");
    // Overlap API module transpilation/loading with schema restore and role provisioning.
    const apiModulesPromise = !integration
      ? Promise.all([
          import("@rakazo/adapters"),
          import("@rakazo/api/app"),
          import("@hono/node-server"),
        ])
      : null;
    apiModulesPromise?.catch(() => undefined);

    await migrateOrRestoreSchema(migrationUrl, db);
    await db.provisionRuntimeRole(migrationUrl, databaseUrl);

    if (integration) {
      // Every *.postgres.test.ts file runs here, so a new one cannot be left out;
      // the other suites need the database too but carry no suffix.
      const suites = [
        ...globSync("{apps,packages}/*/src/**/*.postgres.test.ts").sort(),
        "packages/testkit/src/product/journeys.test.ts",
        "packages/testkit/src/product/authorization.test.ts",
        "packages/testkit/src/product/attachments.test.ts",
        "packages/testkit/src/product/voice.test.ts",
        "packages/testkit/src/product/search.test.ts",
        "packages/testkit/src/product/executor-lifecycle.test.ts",
        "packages/testkit/src/product/connections.test.ts",
        "packages/testkit/src/product/bot-secrets.test.ts",
      ];
      // Share one database migration across filters, but never silently skip a missing suite.
      const selected = new Set(specs.length ? [] : suites);
      for (const spec of specs) {
        const matches = suites.filter((suite) => suite.includes(spec));
        if (!matches.length) throw new Error(`No integration suite matches ${spec}`);
        for (const suite of matches) selected.add(suite);
      }
      // Files run in parallel, each on its own copy of the migrated database (pin-test-env.ts).
      // Balance suites with LPT bin packing instead of Vitest's contiguous `--shard`, which
      // piles all heavy `packages/testkit/src/product/*.test.ts` suites onto the last shard.
      const selectedList = [...selected];
      const balancedSuites = shard ? selectBalancedIntegrationShard(selectedList, shard) : null;
      await runProcess(
        "pnpm",
        [
          "exec",
          "vitest",
          "run",
          ...(balancedSuites
            ? balancedSuites
            : [...(shard ? ["--shard", shard] : []), ...selectedList]),
        ],
        {
          ...process.env,
          COPY_TEST_DATABASE: "1",
          OPENROUTER_API_KEY: "",
          MODEL_API_KEY: "",
          // A developer .env may say development, which changes defaults such as encryption.
          NODE_ENV: "test",
        },
      );
      await writeSummary(reportDir, {
        ok: true,
        mode,
        sandbox: process.env.SANDBOX_PROVIDER,
        runtime: process.env.AGENT_RUNTIME,
      });
      return;
    }

    if (!apiModulesPromise) throw new Error("API modules were not preloaded");
    const [adapters, { createApp }, { serve }] = await apiModulesPromise;
    const {
      ComposioConnector,
      FakeComposioClient,
      listPiCatalog,
      DestinationEmulator,
      EmailEmulator,
      PipedreamConnector,
      ThirdPartyConnectorEmulator,
      UserDeviceEmulator,
    } = adapters;
    const { drainUnscopedDatabaseAccess, runAsSystem } = db;
    const thirdParties = new ThirdPartyConnectorEmulator();
    const marketplace = new PluginMarketplaceFixture(thirdParties.fetch);
    const pipedream = new PipedreamConnector(
      {
        clientId: "fake-client-id",
        clientSecret: "fake-client-secret",
        projectId: "fake-project-id",
        environment: "development",
        identitySecret: process.env.ENCRYPTION_KEY,
      },
      { fetch: thirdParties.fetch, resolveHostname: thirdParties.resolveHostname },
    );
    const email = new EmailEmulator();
    const modelOAuth = new ModelOAuthEmulator();
    // Scripted runs only: a real model would see a computer it could use in every spec.
    const userDevices = agentRuntime === "scripted" ? new UserDeviceEmulator() : undefined;
    const handles = await createApp({
      databaseUrl,
      modelConnectionFetch: createModelConnectionFixtureFetch(listPiCatalog()),
      modelOAuthFetch: modelOAuth.fetch,
      prisma: undefined,
      composio: new ComposioConnector({ client: new FakeComposioClient() }),
      connectors: [new DestinationEmulator()],
      pipedream,
      email,
      remoteConnectors: {
        fetch: marketplace.fetch,
        resolveHostname: thirdParties.resolveHostname,
      },
      pluginRepoFetcher: marketplace.repo,
      pluginMarketplaceRead: marketplace.index,
      integrationsCatalogUrl: "https://catalog.example.test/",
      userDevices,
      passwordHasher: fastTestPasswordHasher,
    });
    let activeRequests = 0;
    const requestWaiters = new Set<() => void>();
    const server = serve({
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/__e2e/emails") {
          return Response.json(email.sent, { headers: { "cache-control": "no-store" } });
        }
        if (new URL(request.url).pathname === "/__e2e/user-device-requests") {
          return Response.json(userDevices?.requests ?? [], {
            headers: { "cache-control": "no-store" },
          });
        }
        if (new URL(request.url).pathname === "/__e2e/oauth-emulator/stats") {
          return Response.json(modelOAuth.stats, { headers: { "cache-control": "no-store" } });
        }
        if (new URL(request.url).pathname === "/__e2e/oauth-emulator") {
          const targetUrl = request.headers.get("x-emulator-target-url");
          if (!targetUrl) return new Response("Missing x-emulator-target-url", { status: 400 });
          const headers = new Headers(request.headers);
          headers.delete("x-emulator-target-url");
          headers.delete("host");
          const body =
            request.method === "GET" || request.method === "HEAD"
              ? undefined
              : await request.arrayBuffer();
          return modelOAuth.handleBrowserRequest(
            new Request(targetUrl, { method: request.method, headers, body }),
          );
        }
        activeRequests += 1;
        try {
          return await handles.app.fetch(request);
        } finally {
          activeRequests -= 1;
          if (activeRequests === 0) {
            for (const resolve of requestWaiters) resolve();
            requestWaiters.clear();
          }
        }
      },
      port: apiPort,
      hostname: "127.0.0.1",
    });
    await waitForHealth(`http://127.0.0.1:${apiPort}/health`, 15_000);

    try {
      try {
        const balancedSpecs = await balancedSpecsPromise;
        await runProcess(
          "pnpm",
          [
            "--filter",
            "@rakazo/web",
            "exec",
            "playwright",
            "test",
            ...(headed ? ["--headed"] : []),
            ...(e2eSpec ? [e2eSpec] : []),
            ...(e2eGrep ? ["--grep", e2eGrep] : []),
            ...(balancedSpecs ? balancedSpecs : shard ? ["--shard", shard] : []),
          ],
          {
            ...playwrightEnv!,
            ...(balancedSpecs && shard ? { E2E_SHARD_NAME: shard.replace("/", "-of-") } : {}),
          },
        );
      } catch (error) {
        const failedRuns = await handles.prisma.run.findMany({
          where: { status: "failed" },
          select: { id: true, error: true },
        });
        if (failedRuns.length) console.error("Failed agent runs:", failedRuns);
        throw error;
      }
      // The API connects as the runtime login, where such a call returns nothing.
      const unscoped = drainUnscopedDatabaseAccess();
      if (unscoped.length) {
        throw new Error(
          `Database access without a tenant or system context:\n\n${unscoped.join("\n\n")}`,
        );
      }
      await writeSummary(reportDir, {
        ok: true,
        mode,
        sandbox: process.env.SANDBOX_PROVIDER,
        runtime: process.env.AGENT_RUNTIME,
        apiPort,
        webPort,
      });
    } finally {
      const cleanupErrors: unknown[] = [];
      const computers = await managedComputers(handles, runAsSystem).catch((error) => {
        cleanupErrors.push(error);
        return [];
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (activeRequests > 0) {
        await new Promise<void>((resolve) => requestWaiters.add(resolve));
      }
      await handles.stop().catch(() => undefined);
      for (let index = 0; index < computers.length; index += 4) {
        const results = await Promise.allSettled(
          computers.slice(index, index + 4).map((computer) =>
            handles.sandbox.destroy(
              {
                id: computer.providerRef!,
                botId: computer.homeKey,
                kind: computer.kind as
                  | "e2b"
                  | "novita"
                  | "daytona"
                  | "boat"
                  | "boxd"
                  | "instabox"
                  | "cubicle",
                providerRef: computer.providerRef!,
              },
              {
                operationId: "e2e-cleanup",
                traceId: "e2e-cleanup",
                spaceId: computer.spaceId,
                userId: computer.userId,
                signal: new AbortController().signal,
              },
            ),
          ),
        );
        for (const result of results) {
          if (result.status === "rejected") cleanupErrors.push(result.reason);
        }
      }
      if (cleanupErrors.length) {
        console.error(
          new AggregateError(cleanupErrors, "Could not destroy every managed test sandbox"),
        );
        process.exitCode = 1;
      }
    }
  } finally {
    await container.stop().catch(() => undefined);
  }
}

type AppHandles = Awaited<ReturnType<typeof createApp>>;

async function managedComputers(handles: AppHandles, runAsSystem: typeof RunAsSystem) {
  if (
    !["e2b", "novita", "daytona", "boat", "boxd", "instabox", "cubicle"].includes(sandboxProvider)
  )
    return [];
  // Outside a tenant or system context the runtime login reads no rows, and nothing is destroyed.
  return runAsSystem("e2e cleanup of real test sandboxes", () =>
    handles.prisma.computer.findMany({
      where: { providerRef: { not: null } },
      select: { homeKey: true, kind: true, providerRef: true, userId: true, spaceId: true },
    }),
  );
}

async function writeSummary(reportDir: string, summary: Record<string, unknown>) {
  await writeFile(
    path.join(reportDir, "summary.json"),
    JSON.stringify({ ...summary, at: new Date().toISOString() }, null, 2),
  );
}

async function waitForHealth(url: string, ms: number) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < ms) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `${res.status}`;
    } catch (error) {
      last = errorMessage(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`API health check failed for ${url}: ${last}`);
}

async function migrateOrRestoreSchema(migrationUrl: string, db: typeof import("@rakazo/db")) {
  const schemaCachePath = process.env.CI_POSTGRES_SCHEMA_CACHE?.trim();
  const containerName = process.env.CI_POSTGRES_CONTAINER?.trim();
  const parsed = new URL(migrationUrl);
  const pgUser = decodeURIComponent(parsed.username) || "postgres";
  const pgDb = decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "rakazo";

  if (
    schemaCachePath &&
    containerName &&
    existsSync(schemaCachePath) &&
    statSync(schemaCachePath).size > 0
  ) {
    // Policies and grants in the dump reference the NOLOGIN runtime group role.
    await execDocker(
      [
        "exec",
        containerName,
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-q",
        "-U",
        pgUser,
        "-d",
        pgDb,
        "-c",
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${db.RUNTIME_ROLE}') THEN CREATE ROLE ${db.RUNTIME_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE; END IF; END $$;`,
      ],
      {},
    );
    await execDocker(
      [
        "exec",
        "-i",
        containerName,
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-q",
        "-U",
        pgUser,
        "-d",
        pgDb,
      ],
      { stdinPath: schemaCachePath },
    );
    console.log(`Restored migrated Postgres schema from ${schemaCachePath}`);
    return;
  }

  await db.deployMigrations({
    migrationUrl,
    dbPackageDir: path.resolve("packages/db"),
  });
  const adapters = await import("@rakazo/adapters");
  await adapters.migrateJobQueue(migrationUrl);

  if (schemaCachePath && containerName) {
    const tmpPath = `${schemaCachePath}.${process.pid}.tmp`;
    try {
      await mkdir(path.dirname(schemaCachePath), { recursive: true });
      await execDocker(["exec", containerName, "pg_dump", "--no-owner", "-U", pgUser, "-d", pgDb], {
        stdoutPath: tmpPath,
      });
      await rename(tmpPath, schemaCachePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      console.warn("Could not write Postgres schema cache:", error);
    }
  }
}

async function execDocker(
  args: string[],
  io: { stdinPath?: string; stdoutPath?: string },
): Promise<void> {
  const child = spawn("docker", args, {
    stdio: [io.stdinPath ? "pipe" : "ignore", io.stdoutPath ? "pipe" : "inherit", "inherit"],
  });
  const ioTasks: Promise<void>[] = [];
  if (io.stdinPath && child.stdin) {
    ioTasks.push(pipeline(createReadStream(io.stdinPath), child.stdin));
  }
  if (io.stdoutPath && child.stdout) {
    ioTasks.push(pipeline(child.stdout, createWriteStream(io.stdoutPath)));
  }
  const exited = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`docker ${args.join(" ")} exited with code ${code}`));
    });
  });
  await Promise.all([exited, ...ioTasks]);
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
