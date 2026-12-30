#!/usr/bin/env node
// `pnpm dev`: start the API, worker, web app, and sandbox supervisor for this checkout.
//
// Several checkouts (git worktrees) can run at once. Each gets the first free block of ports,
// and all of them share one Postgres database unless this branch adds migrations that main
// does not have; those run against a database of the branch's own on the same server, so
// unmerged schema changes never reach the shared one.
//
// The database is `.env`'s DATABASE_URL when it is set: it must accept a
// connection, or startup fails rather than falling back to a different one.
// With no DATABASE_URL, a local Postgres container (`rakazo-dev-postgres`) is
// started and reused by every checkout. Without Docker, a Postgres cluster run
// with locally installed Postgres (on PATH or from Homebrew) takes its place,
// kept in the user's data directory and likewise shared by every checkout.
// Setting WEB_PORT or API_PORT, in the shell or `.env`, turns off port selection. A relative
// DATA_DIR resolves in the main checkout, so checkouts sharing the database share its files.
// Branch databases, and their copied files, are dropped once the branch is deleted or merged.
//
// RAKAZO_DEV_TAILNET=1 also serves the web app over HTTPS to your other Tailscale devices, at
// https://<this machine>.<tailnet>.ts.net:<web port>. Everything still listens on loopback; the
// Tailscale daemon forwards to it, so only devices signed in to your tailnet can reach it.
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
  appendFileSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRANCH_DATABASE_COMMENT,
  branchDatabaseName,
  branchDatabaseOwner,
} from "./dev-branch-databases.ts";
import { runPnpm } from "./pnpm.mjs";
import { copyPrismaClientFromMain, copyViteCacheFromMain } from "./worktree-cache.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dbPackage = path.join(root, "packages/db");
const require = createRequire(path.join(dbPackage, "package.json"));
const { Client } = require("pg");
const dotenv = require("dotenv");

const DEFAULT_PORTS = { web: 5173, api: 3100, supervisor: 7091 };
const PORT_STEP = 10;
const MANAGED = {
  container: "rakazo-dev-postgres",
  image: "postgres:18",
  port: 54318,
  // Apart from the container's, so starting Docker later never collides with a running cluster.
  localPort: 54319,
  owner: "rakazo",
  runtime: "rakazo_dev",
  database: "rakazo",
};
const TAILSCALE_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const DEV_WATCH = path.join(root, "scripts/dev-watch.mjs");
const localAssistantChat = process.argv.includes("--local-assistant-chat");

function devServices() {
  const viteBin = path.join(
    path.dirname(
      createRequire(path.join(root, "apps/web/package.json")).resolve("vite/package.json"),
    ),
    "bin/vite.js",
  );
  return [
    {
      name: "api",
      color: "\x1b[36m",
      cwd: path.join(root, "apps/api"),
      args: [DEV_WATCH, "src/index.ts", ...(localAssistantChat ? ["--local-assistant-chat"] : [])],
    },
    {
      name: "worker",
      color: "\x1b[35m",
      cwd: path.join(root, "apps/worker"),
      args: [DEV_WATCH, "src/index.ts"],
    },
    { name: "web", color: "\x1b[32m", cwd: path.join(root, "apps/web"), args: [viteBin] },
    {
      name: "supervisor",
      color: "\x1b[33m",
      cwd: path.join(root, "infra/sandboxes/supervisor"),
      args: [DEV_WATCH, "src/index.ts"],
    },
  ];
}

const fileEnv = existsSync(path.join(root, ".env"))
  ? dotenv.parse(readFileSync(path.join(root, ".env")))
  : {};
const setting = (name) => process.env[name] ?? fileEnv[name];
const log = (message) => process.stdout.write(`[dev] ${message}\n`);

// A command that runs another with secrets added to its environment, such as a secrets manager's
// `run --`. Values it adds win over `.env`.
const runWith = setting("RAKAZO_DEV_RUN_WITH")?.trim();
if (runWith && !setting("RAKAZO_DEV_RUNNING_WITH")) {
  const [command, ...args] = runWith.split(/\s+/);
  const self = [process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)];
  const wrapper = spawn(command, [...args, ...self], {
    stdio: "inherit",
    env: { ...process.env, RAKAZO_DEV_RUNNING_WITH: "1" },
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => wrapper.kill(signal));
  const [code, signal] = await new Promise((resolve, reject) => {
    wrapper.once("error", (error) =>
      reject(new Error(`RAKAZO_DEV_RUN_WITH could not start ${command}`, { cause: error })),
    );
    wrapper.once("exit", (...outcome) => resolve(outcome));
  });
  if (!signal) process.exit(code ?? 1);
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  await new Promise(() => {});
}

const tailnetEnabled = /^(1|true)$/i.test(setting("RAKAZO_DEV_TAILNET") ?? "");
if (localAssistantChat) {
  if (process.platform !== "win32" || setting("NODE_ENV") === "production") {
    throw new Error("--local-assistant-chat requires native Windows development.");
  }
  if (tailnetEnabled) {
    throw new Error("Turn off RAKAZO_DEV_TAILNET before starting local assistant chat.");
  }
  if (setting("DATABASE_URL")) {
    const runtime = localPostgresUrl(setting("DATABASE_URL"));
    const owner = localPostgresUrl(setting("DATABASE_MIGRATION_URL") || setting("DATABASE_URL"));
    if (runtime.host !== owner.host || runtime.pathname !== owner.pathname) {
      throw new Error("Use the same local PostgreSQL database for both database URLs.");
    }
  }
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: "pipe", ...options }).trim();
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function choosePorts() {
  for (let block = 0; block < 50; block += 1) {
    const ports = Object.fromEntries(
      Object.entries(DEFAULT_PORTS).map(([name, port]) => [name, port + block * PORT_STEP]),
    );
    const free = await Promise.all(Object.values(ports).map(portFree));
    if (free.every(Boolean)) return ports;
  }
  throw new Error("No free port block found near the defaults. Set WEB_PORT and API_PORT in .env.");
}

function portEnv({ web, api, supervisor }) {
  const webUrl = `http://127.0.0.1:${web}`;
  const apiUrl = `http://127.0.0.1:${api}`;
  return {
    WEB_PORT: String(web),
    WEB_ORIGIN: webUrl,
    BETTER_AUTH_URL: webUrl,
    API_PORT: String(api),
    API_URL: apiUrl,
    API_PROXY_TARGET: apiUrl,
    SUPERVISOR_PORT: String(supervisor),
    SANDBOX_SUPERVISOR_URL: `http://127.0.0.1:${supervisor}`,
  };
}

async function connects(url) {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

function withDatabase(url, database) {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function localPostgresUrl(value) {
  const url = URL.parse(value);
  if (
    !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname.length < 2 ||
    url.search ||
    url.hash
  ) {
    throw new Error("Local assistant chat requires loopback PostgreSQL URLs without URL options.");
  }
  return url;
}

function managedConnection(port) {
  const server = `127.0.0.1:${port}`;
  return {
    url: `postgres://${MANAGED.runtime}:${MANAGED.runtime}@${server}/${MANAGED.database}`,
    migrationUrl: `postgres://${MANAGED.owner}:${MANAGED.owner}@${server}/${MANAGED.database}`,
  };
}

function dockerRunning() {
  try {
    run("docker", ["version", "--format", "{{.Server.Version}}"]);
    return true;
  } catch {
    return false;
  }
}

/** A directory with Postgres's server programs; libpq alone puts `initdb` on PATH without them. */
function localPostgresBin() {
  const onPath = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const homebrew = ["/opt/homebrew/opt", "/usr/local/opt"].flatMap((prefix) =>
    ["postgresql@18", "postgresql@17"].map((name) => path.join(prefix, name, "bin")),
  );
  return [...onPath, ...homebrew].find((dir) =>
    ["postgres", "initdb", "pg_ctl"].every((program) => existsSync(path.join(dir, program))),
  );
}

/** Outside every checkout, so all of them share one cluster as they share the container. */
function localPostgresHome() {
  const base =
    process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : path.join(os.homedir(), ".local", "share");
  return path.join(base, MANAGED.container);
}

/** Builds the cluster beside `dataDir` and moves it in whole, so checkouts starting together never see half of one. */
function initLocalCluster(bin, dataDir) {
  log(`Creating a shared local Postgres cluster in ${dataDir}`);
  mkdirSync(path.dirname(dataDir), { recursive: true });
  const building = mkdtempSync(`${dataDir}.init-`);
  try {
    const passwordFile = path.join(building, "password");
    const cluster = path.join(building, "data");
    // Development only: the cluster listens on loopback and holds throwaway data.
    writeFileSync(passwordFile, MANAGED.owner, { mode: 0o600 });
    run(path.join(bin, "initdb"), [
      "-D",
      cluster,
      "-U",
      MANAGED.owner,
      "--auth=scram-sha-256",
      `--pwfile=${passwordFile}`,
      "--encoding=UTF8",
    ]);
    appendFileSync(
      path.join(cluster, "postgresql.conf"),
      `\nlisten_addresses = '127.0.0.1'\nport = ${MANAGED.localPort}\nunix_socket_directories = ''\n`,
    );
    try {
      renameSync(cluster, dataDir);
    } catch (error) {
      // Another checkout finished first; use its cluster.
      if (!existsSync(path.join(dataDir, "PG_VERSION"))) throw error;
    }
  } finally {
    rmSync(building, { recursive: true, force: true });
  }
}

async function startLocalPostgres() {
  const connection = managedConnection(MANAGED.localPort);
  const adminUrl = withDatabase(connection.migrationUrl, "postgres");
  if (!(await connects(adminUrl))) {
    const bin = localPostgresBin();
    if (!bin) {
      throw new Error(
        "No DATABASE_URL in .env, and neither Docker nor a local Postgres install (postgres, initdb and pg_ctl) is available. Start Docker or install Postgres.",
      );
    }
    const major = run(path.join(bin, "postgres"), ["--version"]).match(/(\d+)\.\d+/)?.[1];
    // A cluster starts only under the major version that created it.
    const dataDir = path.join(localPostgresHome(), major ?? "unknown");
    if (!existsSync(path.join(dataDir, "PG_VERSION"))) initLocalCluster(bin, dataDir);
    log(`Starting the shared local Postgres (${dataDir})`);
    try {
      run(path.join(bin, "pg_ctl"), [
        "-D",
        dataDir,
        "-l",
        path.join(dataDir, "server.log"),
        "-w",
        "start",
      ]);
    } catch (error) {
      // Another checkout may be starting it at the same moment.
      let started = false;
      for (let attempt = 0; attempt < 60 && !started; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        started = await connects(adminUrl);
      }
      if (!started) throw error;
    }
  }
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [
      MANAGED.database,
    ]);
    if (!rowCount) {
      await admin
        .query(`CREATE DATABASE ${admin.escapeIdentifier(MANAGED.database)}`)
        .catch((error) => {
          // Another checkout created it first.
          if (error.code !== "42P04") throw error;
        });
    }
  } finally {
    await admin.end();
  }
  return connection;
}

async function startManagedPostgres() {
  // Fast path: if the shared Docker Postgres container is already accepting connections, skip
  // shelling out to `docker version`, `docker inspect`, and `docker exec pg_isready`.
  const dockerConnection = managedConnection(MANAGED.port);
  if (await connects(dockerConnection.migrationUrl)) return dockerConnection;
  if (!dockerRunning()) return startLocalPostgres();
  const state = (() => {
    try {
      return run("docker", ["inspect", "--format", "{{.State.Running}}", MANAGED.container]);
    } catch {
      return null;
    }
  })();
  if (state === null) {
    log(`Starting a shared Postgres container (${MANAGED.container})`);
    run("docker", [
      "run",
      "-d",
      "--name",
      MANAGED.container,
      "--restart",
      "unless-stopped",
      "-e",
      `POSTGRES_USER=${MANAGED.owner}`,
      // Development only: the container is published on loopback and holds throwaway data.
      "-e",
      `POSTGRES_PASSWORD=${MANAGED.owner}`,
      "-e",
      `POSTGRES_DB=${MANAGED.database}`,
      "-p",
      `127.0.0.1:${MANAGED.port}:5432`,
      "-v",
      `${MANAGED.container}:/var/lib/postgresql`,
      MANAGED.image,
    ]);
  } else if (state !== "true") {
    run("docker", ["start", MANAGED.container]);
  }
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      run("docker", ["exec", MANAGED.container, "pg_isready", "-q", "-U", MANAGED.owner]);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  return dockerConnection;
}

async function sharedDatabase() {
  const url = setting("DATABASE_URL");
  const migrationUrl = setting("DATABASE_MIGRATION_URL") || url;
  if (url) {
    if (await connects(migrationUrl)) return { url, migrationUrl };
    // A fallback would silently give this checkout different data than configured.
    throw new Error(
      "The configured database does not accept a connection. Check DATABASE_MIGRATION_URL or DATABASE_URL, or remove DATABASE_URL to use a local Postgres.",
    );
  }
  return startManagedPostgres();
}

function migrationNames(ref) {
  return new Set(
    run("git", ["ls-tree", "--name-only", ref, "packages/db/prisma/migrations/"], { cwd: root })
      .split("\n")
      .filter(Boolean)
      .map((entry) => path.basename(entry)),
  );
}

function mainMigrations() {
  try {
    return migrationNames("origin/main");
  } catch {
    // Without main to compare against, any migration may be unmerged.
    throw new Error("Could not read origin/main. Run `git fetch origin main` and try again.");
  }
}

/** Migration folders in a checkout's working tree, committed or not. */
function checkoutMigrations(checkout) {
  const dir = path.join(checkout, "packages/db/prisma/migrations");
  if (!existsSync(dir)) return new Set();
  return new Set(readdirSync(dir).filter((name) => statSync(path.join(dir, name)).isDirectory()));
}

/** A branch's migrations: its worktree's files when it is checked out, else its commits. */
function branchMigrations(branch) {
  const worktrees = run("git", ["worktree", "list", "--porcelain"], { cwd: root }).split("\n\n");
  for (const entry of worktrees) {
    const lines = entry.split("\n");
    if (lines.includes(`branch refs/heads/${branch}`)) {
      return checkoutMigrations(lines[0].replace(/^worktree /, ""));
    }
  }
  try {
    return migrationNames(`refs/heads/${branch}`);
  } catch {
    return new Set(); // Deleted.
  }
}

// Marks a finished branch database and records which repository and branch own it.
function branchDatabaseComment(branch) {
  return BRANCH_DATABASE_COMMENT + JSON.stringify({ repo: repositoryId(), branch });
}

function repositoryId() {
  return path.resolve(root, run("git", ["rev-parse", "--git-common-dir"], { cwd: root }));
}

function currentBranch() {
  return run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root });
}

/** A branch database's files, kept apart so deleting one never removes a file main still uses. */
function branchDataDir(sharedDataDir, name) {
  return path.join(path.dirname(sharedDataDir), ".rakazo-dev-branches", name, "data");
}

async function branchDatabase(shared, sharedDataDir) {
  const sharedName = new URL(shared.migrationUrl).pathname.slice(1);
  const branch = currentBranch();
  const name = branchDatabaseName(sharedName, branch);
  const dataDir = branchDataDir(sharedDataDir, name);
  const owner = new Client({ connectionString: shared.migrationUrl });
  await owner.connect();
  try {
    // Two starts of the same branch take turns; the lock ends with this connection.
    await owner.query("SELECT pg_advisory_lock(hashtext($1))", [name]);
    const existing = await owner.query(
      `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1`,
      [name],
    );
    if (existing.rowCount && existing.rows[0].comment)
      return branchConnection(shared, name, dataDir);
    // No comment means an earlier start stopped partway; begin again.
    if (existing.rowCount) await owner.query(`DROP DATABASE ${owner.escapeIdentifier(name)}`);
    rmSync(path.dirname(dataDir), { recursive: true, force: true });
    let copied = true;
    try {
      // A copy keeps your accounts and bots; it needs no open connections to the source.
      await owner.query(
        `CREATE DATABASE ${owner.escapeIdentifier(name)} TEMPLATE ${owner.escapeIdentifier(sharedName)}`,
      );
    } catch {
      copied = false;
      await owner.query(`CREATE DATABASE ${owner.escapeIdentifier(name)}`);
    }
    try {
      if (copied && existsSync(sharedDataDir)) {
        // Copy-on-write where the filesystem supports it, so this is cheap even for large homes.
        cpSync(sharedDataDir, dataDir, { recursive: true, mode: constants.COPYFILE_FICLONE });
      }
    } catch (error) {
      await owner.query(`DROP DATABASE ${owner.escapeIdentifier(name)}`);
      rmSync(path.dirname(dataDir), { recursive: true, force: true });
      throw new Error(`Could not copy ${sharedDataDir} for ${name}`, { cause: error });
    }
    await owner.query(
      `COMMENT ON DATABASE ${owner.escapeIdentifier(name)} IS ${owner.escapeLiteral(branchDatabaseComment(branch))}`,
    );
    log(
      copied
        ? `Copied the shared database and files to ${name}`
        : `Created an empty ${name} (the shared one was in use, so it could not be copied)`,
    );
  } finally {
    await owner.end();
  }
  return branchConnection(shared, name, dataDir);
}

function branchConnection(shared, name, dataDir) {
  return {
    url: withDatabase(shared.url, name),
    migrationUrl: withDatabase(shared.migrationUrl, name),
    dataDir,
  };
}

async function localAssistantDatabase(shared, sharedDataDir) {
  const id = createHash("sha256")
    .update(JSON.stringify([root, new URL(shared.migrationUrl).pathname]))
    .digest("hex")
    .slice(0, 24);
  const name = `rakazo_local_assistant_${id}`;
  const dataDir = path.join(
    path.dirname(sharedDataDir),
    ".rakazo-dev-local-assistant",
    name,
    "data",
  );
  const owner = new Client({ connectionString: shared.migrationUrl });
  await owner.connect();
  try {
    await owner.query("SELECT pg_advisory_lock(hashtext($1))", [name]);
    const { rowCount } = await owner.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!rowCount) {
      await owner.query(`CREATE DATABASE ${owner.escapeIdentifier(name)} TEMPLATE template0`);
    }
  } finally {
    await owner.end();
  }
  log(`Using isolated local assistant database ${name}`);
  return branchConnection(shared, name, dataDir);
}

/**
 * Drop this repository's branch databases that nothing needs anymore: the branch was deleted, or
 * main now has all of its migrations, counting uncommitted ones in a branch's worktree. `keep`, the
 * branch about to start, and any database another checkout still has open are left alone.
 */
async function pruneBranchDatabases(shared, sharedDataDir, onMain, keep) {
  const owner = new Client({ connectionString: shared.migrationUrl });
  await owner.connect();
  try {
    const { rows } = await owner.query(
      `SELECT d.datname AS name, substr(c.description, $2) AS owner
         FROM pg_database d JOIN pg_shdescription c ON c.objoid = d.oid
        WHERE c.description LIKE $1 || '%'`,
      [BRANCH_DATABASE_COMMENT, BRANCH_DATABASE_COMMENT.length + 1],
    );
    const repo = repositoryId();
    const sharedName = new URL(shared.migrationUrl).pathname.slice(1);
    for (const row of rows) {
      const branch = branchDatabaseOwner(row, sharedName, repo);
      if (branch === undefined) continue;
      if (branch === keep) continue;
      if ([...branchMigrations(branch)].some((name) => !onMain.has(name))) continue;
      try {
        await owner.query(`DROP DATABASE ${owner.escapeIdentifier(row.name)}`);
        rmSync(path.dirname(branchDataDir(sharedDataDir, row.name)), {
          recursive: true,
          force: true,
        });
        log(`Removed ${row.name}; ${branch} no longer needs its own database`);
      } catch {
        // Still in use by a running checkout.
      }
    }
  } finally {
    await owner.end();
  }
}

function tailscaleCli() {
  for (const cli of ["tailscale", TAILSCALE_APP_CLI]) {
    try {
      run(cli, ["version"]);
      return cli;
    } catch {}
  }
  throw new Error("RAKAZO_DEV_TAILNET is set, but the tailscale CLI was not found.");
}

/** Serve the loopback web port to the tailnet over HTTPS on the same port number. */
function shareOnTailnet(webPort) {
  const cli = tailscaleCli();
  const host = JSON.parse(run(cli, ["status", "--json"])).Self?.DNSName?.replace(/\.$/, "");
  if (!host) throw new Error("Tailscale is not connected. Sign in to Tailscale and try again.");
  // Inherit stdio: the first run may print a link to turn on HTTPS for the tailnet and wait.
  execFileSync(cli, ["serve", "--bg", `--https=${webPort}`, `http://127.0.0.1:${webPort}`], {
    stdio: "inherit",
  });
  return {
    host,
    origin: `https://${host}:${webPort}`,
    stop() {
      try {
        run(cli, ["serve", `--https=${webPort}`, "off"]);
      } catch {
        log(`Could not stop sharing port ${webPort}; run: tailscale serve --https=${webPort} off`);
      }
    },
  };
}

function nodeCompileCacheDir() {
  if (process.platform === "darwin")
    return path.join(os.homedir(), "Library", "Caches", "rakazo-dev", "node-compile-cache");
  if (process.platform === "win32")
    return path.join(process.env.LOCALAPPDATA || os.tmpdir(), "rakazo-dev", "node-compile-cache");
  return path.join(
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
    "rakazo-dev",
    "node-compile-cache",
  );
}

function expectedGraphileMigrationId() {
  try {
    const adaptersRequire = createRequire(path.join(root, "packages/adapters/package.json"));
    const sqlDir = path.resolve(path.dirname(adaptersRequire.resolve("graphile-worker")), "../sql");
    let maxId = 0;
    for (const file of readdirSync(sqlDir)) {
      const match = /^(\d+)\.sql$/.exec(file);
      if (match) maxId = Math.max(maxId, Number(match[1]));
    }
    return maxId || null;
  } catch {
    return null;
  }
}

function connectionCredentials(url) {
  let normalized = url ?? "";
  if (/ |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(normalized))
    normalized = encodeURI(normalized).replace(/%25(\d\d)/g, "%$1");
  const parsed = new URL(normalized);
  return {
    user: parsed.searchParams.get("user") || decodeURIComponent(parsed.username),
    password: parsed.searchParams.get("password") || decodeURIComponent(parsed.password),
  };
}

/**
 * Fast check for whether the database already has every Prisma migration, the latest
 * graphile-worker schema + RLS policies, and the provisioned runtime login + bypass key.
 * When true, `pnpm dev` skips spawning `pnpm db:migrate` (~3-7s saved per startup).
 */
async function databaseReady(database, localMigrations) {
  const expectedGwId = expectedGraphileMigrationId();
  if (!expectedGwId) return false;
  const owner = new Client({
    connectionString: database.migrationUrl,
    connectionTimeoutMillis: 2000,
  });
  try {
    await owner.connect();
    const { rows: tables } = await owner.query(`
      SELECT
        to_regclass('_prisma_migrations') IS NOT NULL AS has_prisma,
        to_regclass('graphile_worker.migrations') IS NOT NULL AS has_gw,
        to_regclass('rakazo_private.rls_bypass_keys') IS NOT NULL AS has_rls_keys
    `);
    const t = tables[0];
    if (!t?.has_prisma || !t.has_gw || !t.has_rls_keys) return false;

    const ownerCreds = connectionCredentials(database.migrationUrl);
    const runtimeCreds = connectionCredentials(database.url);
    const separate = ownerCreds.user !== runtimeCreds.user;
    const bypassKey =
      separate && runtimeCreds.password
        ? createHmac("sha256", runtimeCreds.password).update("rakazo rls bypass").digest("hex")
        : "";

    const { rows } = await owner.query(
      `SELECT
        (SELECT count(*)::int FROM _prisma_migrations
          WHERE finished_at IS NULL AND rolled_back_at IS NULL) AS failed_prisma,
        (SELECT array_agg(migration_name) FROM _prisma_migrations
          WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied_prisma,
        (SELECT max(id)::int FROM graphile_worker.migrations) AS gw_max_id,
        (SELECT count(*)::int FROM pg_class c
          WHERE c.relnamespace = 'graphile_worker'::regnamespace
            AND c.relkind IN ('r', 'p') AND c.relrowsecurity
            AND NOT EXISTS (
              SELECT 1 FROM pg_policy p
              WHERE p.polrelid = c.oid AND p.polname = 'rakazo_app_queue'
            )) AS missing_gw_policies,
        CASE WHEN $1 THEN
          EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $2)
          AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app')
          AND pg_has_role($2, 'rakazo_app', 'USAGE')
        ELSE true END AS role_ok,
        CASE WHEN NOT $1 THEN true
          WHEN $3 = '' THEN (SELECT count(*)::int FROM rakazo_private.rls_bypass_keys) = 0
          ELSE (SELECT count(*)::int FROM rakazo_private.rls_bypass_keys) = 1
            AND EXISTS (
              SELECT 1 FROM rakazo_private.rls_bypass_keys
              WHERE digest = sha256(convert_to($3, 'UTF8'))
            )
        END AS bypass_ok`,
      [separate, runtimeCreds.user, bypassKey],
    );
    const row = rows[0];
    if (!row || row.failed_prisma !== 0 || (row.gw_max_id ?? 0) < expectedGwId) return false;
    if (row.missing_gw_policies !== 0 || !row.role_ok || !row.bypass_ok) return false;
    const applied = new Set(row.applied_prisma ?? []);
    for (const name of localMigrations) {
      if (!applied.has(name)) return false;
    }
    if (separate && !(await connects(database.url))) return false;
    return true;
  } catch {
    return false;
  } finally {
    await owner.end().catch(() => {});
  }
}

function generateClientIfStale(env, mainCheckout) {
  const client = path.join(dbPackage, "src/generated/prisma/client.ts");
  const schema = path.join(dbPackage, "prisma/schema.prisma");
  if (existsSync(client) && statSync(client).mtimeMs >= statSync(schema).mtimeMs) return;
  if (copyPrismaClientFromMain(mainCheckout, root)) return;
  log("Generating the Prisma client");
  runPnpm(["--filter", "@rakazo/db", "generate"], {
    cwd: root,
    env,
    stdio: "inherit",
  });
}

function pipePrefixed(stream, target, prefix) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) target.write(`${prefix}${line}\n`);
  });
  stream.on("end", () => {
    if (buffer) target.write(`${prefix}${buffer}\n`);
  });
}

const env = {
  ...process.env,
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || nodeCompileCacheDir(),
};

let ports = null;
if (!setting("WEB_PORT") && !setting("API_PORT")) {
  ports = await choosePorts();
  Object.assign(env, portEnv(ports));
}
if (localAssistantChat) {
  ports ??= {
    web: Number(setting("WEB_PORT") || DEFAULT_PORTS.web),
    api: Number(setting("API_PORT") || DEFAULT_PORTS.api),
    supervisor: Number(setting("SUPERVISOR_PORT") || DEFAULT_PORTS.supervisor),
  };
  Object.assign(env, portEnv(ports), {
    NODE_ENV: "development",
    API_HOST: "127.0.0.1",
    RAKAZO_DEV_HOST: "127.0.0.1",
    SUPERVISOR_HOST: "127.0.0.1",
    RAKAZO_ALLOWED_HOSTS: "",
    RAKAZO_EXTRA_AUTH_ORIGINS: "",
    INGRESS_PROVIDER: "none",
    MCP_ALLOW_PRIVATE_ENDPOINT: "true",
  });
}

// Checkouts that share a database also share its job queue, so any checkout's worker may write a
// file another checkout's API reads. A relative DATA_DIR resolves in the main checkout for all.
const mainCheckout = path.dirname(
  path.resolve(root, run("git", ["rev-parse", "--git-common-dir"], { cwd: root })),
);
const sharedDataDir = path.resolve(mainCheckout, setting("DATA_DIR") || "./data");

const shared = { ...(await sharedDatabase()), dataDir: sharedDataDir };
let database = shared;
const localMigrations = checkoutMigrations(root);
if (localAssistantChat) {
  database = await localAssistantDatabase(shared, sharedDataDir);
  env.REALTIME_DATABASE_URL = database.url;
} else {
  const onMain = mainMigrations();
  const pending = [...localMigrations].filter((name) => !onMain.has(name));
  if (pending.length) {
    log(`This branch adds ${pending.length} migration(s), so it gets its own database`);
    database = await branchDatabase(shared, sharedDataDir);
  }
  // Prune after any branch template copy, so cleanup never blocks it.
  void pruneBranchDatabases(
    shared,
    sharedDataDir,
    onMain,
    pending.length ? currentBranch() : null,
  ).catch(() => {});
}
env.DATABASE_URL = database.url;
env.DATABASE_MIGRATION_URL = database.migrationUrl;
env.DATA_DIR = database.dataDir;

generateClientIfStale(env, mainCheckout);
copyViteCacheFromMain(mainCheckout, root);

if (!(await databaseReady(database, localMigrations))) {
  // Checkouts starting together would otherwise grant the server-wide runtime role at the same
  // moment and fail. Advisory locks are per database, so every checkout locks the shared one.
  const migrationLock = new Client({ connectionString: shared.migrationUrl });
  await migrationLock.connect();
  try {
    await migrationLock.query("SELECT pg_advisory_lock(hashtext('rakazo dev migrate'))");
    if (!(await databaseReady(database, localMigrations))) {
      runPnpm(["db:migrate"], { cwd: root, env, stdio: "inherit" });
    }
  } finally {
    await migrationLock.end();
  }
}

let tailnet = null;
if (tailnetEnabled) {
  // The emulator's inbox has no sign-in check; it is safe only while nothing but this machine
  // can reach the web server.
  if (setting("EMAIL_EMULATOR") === "true") {
    throw new Error("RAKAZO_DEV_TAILNET cannot be used with EMAIL_EMULATOR=true.");
  }
  tailnet = shareOnTailnet(Number(env.WEB_PORT ?? setting("WEB_PORT") ?? 5173));
  // Every way this process ends, including a failed launch, turns sharing off.
  process.on("exit", () => tailnet.stop());
  // Sign-in cookies and links follow this origin, so use the tailnet URL on this machine too.
  env.WEB_ORIGIN = tailnet.origin;
  env.BETTER_AUTH_URL = tailnet.origin;
  env.RAKAZO_ALLOWED_HOSTS = [setting("RAKAZO_ALLOWED_HOSTS"), tailnet.host]
    .filter(Boolean)
    .join(",");
}

if (tailnet) log(`Open ${tailnet.origin} from any device on your tailnet`);
else if (ports) log(`Open http://127.0.0.1:${ports.web}`);

const useColor = Boolean(process.stdout.isTTY);
const childEnv = useColor ? { ...env, FORCE_COLOR: env.FORCE_COLOR ?? "1" } : env;
const children = [];
let shuttingDown = false;
let exitCode = 0;

function stopAll(signal = "SIGTERM") {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {}
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => stopAll(signal));
}

const services = devServices();
let remaining = services.length;
for (const service of services) {
  const child = spawn(process.execPath, service.args, {
    cwd: service.cwd,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const label = useColor ? `${service.color}[${service.name}]\x1b[0m ` : `[${service.name}] `;
  pipePrefixed(child.stdout, process.stdout, label);
  pipePrefixed(child.stderr, process.stderr, label);
  child.on("exit", (code, signal) => {
    remaining -= 1;
    if (!shuttingDown) {
      if (code && code !== 0) exitCode = code;
      else if (signal) exitCode = 1;
      stopAll("SIGTERM");
    }
    if (remaining === 0) process.exit(exitCode);
  });
}
