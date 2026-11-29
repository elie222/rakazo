// The database of a native stack: the Postgres VM the container runtime attaches, the ports
// record it keeps across starts, the record of the attach process that tells the VM apart and
// stops it, and the runtime CLI commands that create, inspect, ask and stop it.
import { rm } from "node:fs/promises";
import { connect } from "node:net";
import { t } from "../i18n.js";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";
import type { RunDocker } from "./docker-cli.js";
import type { ContainerRuntime } from "./mac-runtime.js";
import { DownloadError, isInside } from "./mac-runtime.js";
import { StartFailure, servicesFailed } from "./native-stack-processes.js";

export const NATIVE_PORTS_FILE = ".native-ports";
/** The attach process and VM identity, kept in `run` until the VM's stop is confirmed. */
export const DATABASE_RUNTIME_FILE = "postgres-runtime.json";
/** The database VM, its network and its volume; computers are `rakazo-<uuid>` with a bot label. */
export const DATABASE_CONTAINER = "rakazo-postgres";
/** The image and digest Compose runs, so both stacks run the same database. */
export const POSTGRES_IMAGE =
  "postgres:16@sha256:e17e86066e5ef83e0952a9347f5c792b7ece00972e2aa787a6986f471b3dd3d5";
const POSTGRES_PLATFORM = "linux/arm64";
/** The owner and database. Fixed, so the owner can never be the runtime login whatever the `.env` names. */
export const NATIVE_OWNER = "rakazo";
export const NATIVE_DATABASE = "rakazo";
/** The VM logs ready before its published port reliably carries connections, so the host asks too. */
const DATABASE_ANSWER_ATTEMPTS = 30;
const DATABASE_ANSWER_TIMEOUT_MS = 1_000;
/** Postgres's SSLRequest: a length of 8 and the code 80877103, answered with one byte, S or N. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
const CLI_TIMEOUT_MS = 60_000;

/** Which runtime holds the database's volume: our own copy, or one the person runs. */
export interface NativePorts {
  postgres?: number;
  api?: number;
  database?: "ours" | "theirs";
}

/**
 * The database attach process this stack started, and the VM behind it, recorded the way the
 * start ran it: the runtime CLI path verbatim, spaces included, and the pid. The record stays
 * in `run` until the VM's stop is confirmed, so a later stop, of this session or of one that
 * crashed since, can still stop the VM and tell its attach process apart from another
 * installation's.
 */
export interface DatabaseRuntime {
  cli: string;
  container: string;
  pid: number | null;
}

/** What every command to the runtime CLI needs: where it runs, and the environment it inherits. */
interface RuntimeCli {
  run: RunDocker;
  stackDir: string;
  env: Record<string, string>;
}

/**
 * A saved port is kept while it is free, so the web origin (and its sign-in) survives relaunches.
 * `taken` holds ports already chosen for this start that nothing has bound yet.
 */
export async function choosePort(
  saved: number | undefined,
  portFree: (port: number) => Promise<boolean>,
  allocate: () => Promise<number>,
  taken: number[] = [],
): Promise<number> {
  if (
    saved !== undefined &&
    saved >= 1024 &&
    saved <= 65535 &&
    !taken.includes(saved) &&
    (await portFree(saved))
  )
    return saved;
  let port = await allocate();
  while (taken.includes(port)) port = await allocate();
  return port;
}

/** Resolves once Postgres itself answers on the loopback port; a forwarder that only accepts is not enough. */
export function postgresAnswers(port: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, signal });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(DATABASE_ANSWER_TIMEOUT_MS, () => fail(new Error("Postgres did not answer")));
    socket.once("connect", () => socket.write(SSL_REQUEST));
    socket.once("data", (reply) => {
      socket.destroy();
      if (reply[0] === 0x4e || reply[0] === 0x53) resolve();
      else reject(new Error("Postgres sent an unexpected reply"));
    });
    socket.once("error", fail);
    socket.once("close", () => reject(new Error("Postgres closed the connection")));
  });
}

/** The record of the database attach process and its VM, or null when there is none that reads. */
export async function readDatabaseRuntime(file: string): Promise<DatabaseRuntime | null> {
  const raw = await readPrivateFile(file, 512);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DatabaseRuntime> | null;
    if (
      typeof parsed?.cli === "string" &&
      parsed.cli !== "" &&
      parsed.container === DATABASE_CONTAINER &&
      (parsed.pid === null || typeof parsed.pid === "number")
    )
      return { cli: parsed.cli, container: parsed.container, pid: parsed.pid };
  } catch {
    // Not a record: nothing is known.
  }
  return null;
}

/** Records the attach process and its VM the way the start ran them, before anything can go wrong. */
export async function recordDatabaseRuntime(file: string, cli: string, pid: number | null) {
  // `writePrivateFile` creates the record for this user alone.
  const record: DatabaseRuntime = { cli, container: DATABASE_CONTAINER, pid };
  await writePrivateFile(file, JSON.stringify(record));
}

export async function clearDatabaseRuntime(file: string) {
  await rm(file, { force: true });
}

/**
 * Independent evidence that the command behind `pid` is this stack's own database attach
 * process, together with the exact CLI to stop its VM through: the command line and pid
 * this stack recorded when it started Postgres, or a command of the runtime bundled inside
 * `runtimeDir`, which no other installation keeps. Null for anything else, whatever the
 * command carries.
 */
export async function databaseAttach(options: {
  command: string;
  pid: number;
  recordFile: string;
  runtimeDir: string;
}): Promise<{ cli: string } | null> {
  const suffix = ` start --attach ${DATABASE_CONTAINER}`;
  const line = options.command.trim();
  if (!line.endsWith(suffix)) return null;
  const cli = line.slice(0, line.length - suffix.length);
  if (cli === "") return null;
  const record = await readDatabaseRuntime(options.recordFile);
  if (record !== null && record.pid === options.pid && record.cli === cli) return { cli };
  return (await isInside(options.runtimeDir, cli)) ? { cli } : null;
}

export async function inspectDatabase(
  options: RuntimeCli & {
    cli: string;
    signal: AbortSignal;
  },
): Promise<{ running: boolean; port: number | undefined } | null> {
  const result = await options.run(options.cli, ["inspect", DATABASE_CONTAINER], {
    cwd: options.stackDir,
    env: options.env,
    timeoutMs: CLI_TIMEOUT_MS,
    signal: options.signal,
  });
  if (result.code !== 0) {
    if (/not found/i.test(result.stderr)) return null;
    throw new Error(`container inspect exited with code ${result.code}: ${result.stderr.trim()}`);
  }
  const [record] = JSON.parse(result.stdout || "[]") as {
    configuration?: { publishedPorts?: { containerPort?: number; hostPort?: number }[] };
    status?: { state?: string };
  }[];
  if (!record) return null;
  return {
    running: record.status?.state === "running",
    port: record.configuration?.publishedPorts?.find((entry) => entry.containerPort === 5432)
      ?.hostPort,
  };
}

/** Fetches only the image's Apple silicon variant; one already present is not fetched again. */
export async function pullDatabaseImage(
  options: RuntimeCli & {
    cli: string;
    signal: AbortSignal;
    timeoutMs: number;
    onLine: (line: string) => void;
  },
) {
  const runOptions = { cwd: options.stackDir, env: options.env, signal: options.signal };
  const present = await options.run(options.cli, ["image", "inspect", POSTGRES_IMAGE], {
    ...runOptions,
    timeoutMs: CLI_TIMEOUT_MS,
  });
  if (present.code === 0) return;
  const pulled = await options.run(
    options.cli,
    ["image", "pull", "--platform", POSTGRES_PLATFORM, "--progress", "plain", POSTGRES_IMAGE],
    {
      ...runOptions,
      timeoutMs: options.timeoutMs,
      onLine: options.onLine,
    },
  );
  if (pulled.code !== 0 && !options.signal.aborted)
    throw new DownloadError(`Pulling the database image exited with code ${pulled.code}`);
}

/**
 * Leaves the database VM created and stopped, publishing the saved port while it is free. A VM
 * left running by a launch that crashed is stopped first, since the runtime only attaches to a
 * VM it starts. A taken port recreates the VM on a new one; the volume, and so the data, stays.
 * Which runtime holds the database is recorded before anything is created in it, so a launch cut
 * short part-way still points later launches at that runtime.
 */
export async function ensureDatabase(
  options: RuntimeCli & {
    runtime: ContainerRuntime;
    ports: NativePorts;
    portsFile: string;
    password: string;
    portFree: (port: number) => Promise<boolean>;
    allocate: () => Promise<number>;
    signal: AbortSignal;
  },
): Promise<number> {
  const cli = options.runtime.cli;
  const holder = options.runtime.ours ? "ours" : "theirs";
  let existing = await inspectDatabase({
    run: options.run,
    stackDir: options.stackDir,
    env: options.env,
    cli,
    signal: options.signal,
  });
  if (
    existing === null &&
    options.ports.database !== undefined &&
    options.ports.database !== holder
  ) {
    throw new StartFailure(
      t("Your Rakazo data is in a different computer runtime. Quit the one running, then retry."),
    );
  }
  if (options.ports.database === undefined) {
    options.ports.database = holder;
    await writePrivateFile(options.portsFile, JSON.stringify(options.ports));
  }
  if (existing?.running)
    await runtimeCommand({
      ...options,
      cli,
      args: ["stop", "--time", "30", DATABASE_CONTAINER],
    });
  const port = await choosePort(
    existing?.port ?? options.ports.postgres,
    options.portFree,
    options.allocate,
  );
  options.ports.postgres = port;
  if (existing && existing.port !== port) {
    await runtimeCommand({ ...options, cli, args: ["rm", DATABASE_CONTAINER] });
    existing = null;
  }
  if (existing === null) {
    for (const kind of ["network", "volume"]) {
      await runtimeCommand({
        ...options,
        cli,
        args: [kind, "create", DATABASE_CONTAINER],
        exists: true,
      });
    }
    await runtimeCommand({
      ...options,
      cli,
      args: [
        "create",
        "--name",
        DATABASE_CONTAINER,
        "--platform",
        POSTGRES_PLATFORM,
        "--network",
        DATABASE_CONTAINER,
        "--volume",
        `${DATABASE_CONTAINER}:/var/lib/postgresql/data`,
        // The volume's root holds lost+found, which initdb refuses.
        "--env",
        "PGDATA=/var/lib/postgresql/data/pgdata",
        "--env",
        `POSTGRES_USER=${NATIVE_OWNER}`,
        "--env",
        `POSTGRES_DB=${NATIVE_DATABASE}`,
        // Named only, so the value comes from the CLI's environment instead of its arguments.
        "--env",
        "POSTGRES_PASSWORD",
        "--publish",
        `127.0.0.1:${port}:5432`,
        "--memory",
        "1g",
        POSTGRES_IMAGE,
      ],
      withEnv: { POSTGRES_PASSWORD: options.password },
    });
  }
  await writePrivateFile(options.portsFile, JSON.stringify(options.ports));
  return port;
}

export async function runtimeCommand(
  options: RuntimeCli & {
    cli: string;
    args: string[];
    signal: AbortSignal;
    withEnv?: Record<string, string>;
    exists?: boolean;
  },
) {
  const result = await options.run(options.cli, options.args, {
    cwd: options.stackDir,
    env: { ...options.env, ...options.withEnv },
    timeoutMs: CLI_TIMEOUT_MS,
    signal: options.signal,
  });
  if (result.code === 0 || (options.exists && /already exists/i.test(result.stderr))) return;
  throw new StartFailure(servicesFailed(), [
    ...result.stderr.trim().split("\n").slice(-3),
    `container ${options.args.slice(0, 2).join(" ")} exited with code ${result.code}`,
  ]);
}

/** Runs SQL as the owner over the VM's own socket, so no password is needed or passed. */
export async function psql(
  options: RuntimeCli & {
    cli: string;
    database: string;
    sql: string;
    signal: AbortSignal;
  },
) {
  const result = await options.run(
    options.cli,
    [
      "exec",
      "--interactive",
      DATABASE_CONTAINER,
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-q",
      "-U",
      NATIVE_OWNER,
      "-d",
      options.database,
    ],
    {
      cwd: options.stackDir,
      env: options.env,
      timeoutMs: CLI_TIMEOUT_MS,
      signal: options.signal,
      input: options.sql,
    },
  );
  if (result.code !== 0)
    throw new Error(`psql exited with code ${result.code}: ${result.stderr.trim()}`);
}

/** Waits until Postgres itself answers on its published loopback port, and fails the start if it never does. */
export async function waitForDatabasePort(options: {
  port: number;
  signal: AbortSignal;
  answers: (port: number, signal: AbortSignal) => Promise<void>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  retryIntervalMs: number;
}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await options.answers(options.port, options.signal);
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (attempt === DATABASE_ANSWER_ATTEMPTS)
        throw new StartFailure(servicesFailed(), [
          `Postgres did not answer on 127.0.0.1:${options.port}: ${error instanceof Error ? error.message : String(error)}`,
        ]);
      await options.sleep(options.retryIntervalMs, options.signal);
    }
  }
}

/**
 * Stops the database VM through its runtime CLI: exit 0 stops it, and an answer saying it is
 * already gone is its being stopped. Anything else leaves the question open.
 */
export async function stopDatabaseThroughRuntime(
  options: RuntimeCli & {
    cli: string;
  },
): Promise<boolean> {
  const result = await options.run(options.cli, ["stop", "--time", "30", DATABASE_CONTAINER], {
    cwd: options.stackDir,
    env: options.env,
    timeoutMs: CLI_TIMEOUT_MS,
    signal: new AbortController().signal,
  });
  return result.code === 0 || /not found|not running|already stopped/i.test(result.stderr);
}
