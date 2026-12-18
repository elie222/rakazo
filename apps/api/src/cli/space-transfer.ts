// Operator-only: moves Spaces with their members from one install to another. See
// docs/self-host-space-transfer.md. The bundle travels on stdout and stdin, so it never lands on
// disk and no key appears in an argument or the environment.
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import {
  contentKeyProviderFromEnv,
  createArtifactStore,
  createObjectStorage,
  createSecretStore,
  homeStorageMode,
  unwrapEnvFromKeyManager,
} from "@rakazo/adapters";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";
import {
  createDb,
  createPool,
  databaseUrls,
  LocalKeyProvider,
  masterKeysFromEnv,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { deleteSource } from "./space-transfer/transfer-delete.js";
import { exportSpaces } from "./space-transfer/transfer-export.js";
import { formatFollowUps } from "./space-transfer/transfer-follow-ups.js";
import { giveMembersAHome, importBundle } from "./space-transfer/transfer-import.js";
import {
  DestinationSeals,
  destinationKeysFromEnv,
  readDestinationKeys,
  SealTranslator,
} from "./space-transfer/transfer-keys.js";
import { TransferError } from "./space-transfer/transfer-selection.js";
import { formatCounts, verifyTransfer } from "./space-transfer/transfer-verify.js";

const USAGE = `Usage: space-transfer <command>
  keys                         On the destination: print the keys export seals for
  export <space-id>... [--rehearsal]
                               On the source: read those keys on stdin, write the bundle to stdout;
                               a rehearsal skips the pause check and has no receipt
  import [--dry-run] [--rehearsal]
                               On the destination: read a bundle on stdin, then verify
  verify <space-id>...         On the destination: open a sample with this install's keys
  delete-source <space-id>... --receipt <digest> [--confirm]
                               On the source: delete what moved; without --confirm, preview

  ssh destination 'space-transfer keys' | ssh source 'space-transfer export <ids>' \\
    | ssh destination 'space-transfer import'
`;

type Command =
  | { command: "keys" }
  | { command: "import"; dryRun: boolean; rehearsal: boolean }
  | { command: "export"; ids: string[]; rehearsal: boolean }
  | { command: "verify"; ids: string[] }
  | { command: "delete-source"; ids: string[]; receipt: string; confirm: boolean };

function parseCommand(): Command | undefined {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean" },
        rehearsal: { type: "boolean" },
        confirm: { type: "boolean" },
        receipt: { type: "string" },
      },
    });
    const [command, ...ids] = positionals;
    if (command === "keys" && !ids.length) return { command };
    const rehearsal = values.rehearsal === true;
    if (command === "import" && !ids.length)
      return { command, dryRun: values["dry-run"] === true, rehearsal };
    if (command === "export" && ids.length) return { command, ids, rehearsal };
    if (command === "verify" && ids.length) return { command, ids };
    if (command === "delete-source" && ids.length && values.receipt)
      return { command, ids, receipt: values.receipt, confirm: values.confirm === true };
  } catch {
    // Falls through to the usage text.
  }
  return undefined;
}

const parsed = parseCommand();
if (!parsed) {
  process.stderr.write(USAGE);
  process.exit(2);
}

// Stdout carries only the bundle or a command's answer; library logging goes to stderr.
// biome-ignore lint/suspicious/noConsole: moves console output off the bundle's stream.
const toStderr = (...args: unknown[]) => console.error(...args);
for (const method of ["log", "info", "debug"] as const) console[method] = toStderr;

loadRootEnv();
await unwrapEnvFromKeyManager();
const log = (line: string) => process.stderr.write(`${line}\n`);
const controller = new AbortController();
// An open transaction rolls back when its connection closes, so stopping at once is safe.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)
  process.once(signal, () => {
    controller.abort();
    process.exit(code);
  });
const dataDir = process.env.DATA_DIR ?? "./data";

async function main() {
  if (parsed!.command === "keys") {
    const keys = destinationKeysFromEnv(process.env);
    const storage = createObjectStorage(process.env);
    if (storage) {
      keys.storageMarker = `space-transfer/${randomUUID()}`;
      await storage.put(keys.storageMarker, Readable.from([Buffer.from("destination\n")]));
    }
    process.stdout.write(`${JSON.stringify(keys)}\n`);
    return;
  }
  const readOnlyRehearsal =
    (parsed!.command === "export" && parsed!.rehearsal) ||
    (parsed!.command === "import" && parsed!.rehearsal && parsed!.dryRun);
  if (homeStorageMode() === "local" && !readOnlyRehearsal)
    throw new TransferError("Switch to object home storage before transferring Spaces");
  const urls = databaseUrls(process.env);
  // The owner login reads past row-level security and may turn triggers off while rows land.
  const pool = createPool(urls.migrationUrl, {
    applicationName: "rakazo-space-transfer",
    poolMax: 2,
  });
  const storage = createObjectStorage(process.env);
  try {
    await assertOwnerLogin(pool);
    await runAsSystem("move Spaces between installs", () => run(pool, urls.url, storage));
  } finally {
    await bestEffort("close the transfer database pool", pool.end());
  }
}

/** The app's own login sees only what row-level security lets it, which would move too little. */
async function assertOwnerLogin(pool: ReturnType<typeof createPool>) {
  const { rows } = await pool.query<{ owner: boolean }>(
    `SELECT r.rolsuper OR r.rolbypassrls OR c.relowner = r.oid AS owner
       FROM pg_class c JOIN pg_roles r ON r.rolname = current_user
      WHERE c.oid = 'public.spaces'::regclass`,
  );
  if (!rows[0]?.owner)
    throw new TransferError(
      "space-transfer needs the database owner's login: set DATABASE_MIGRATION_URL to it",
    );
}

async function run(
  pool: ReturnType<typeof createPool>,
  databaseUrl: string,
  storage: ReturnType<typeof createObjectStorage>,
) {
  const command = parsed!;
  if (command.command === "export") {
    const destination = new DestinationSeals(await readDestinationKeys(process.stdin));
    const secrets = createSecretStore(resolveEncryptionKey(process.env));
    await secrets.start();
    try {
      const seals = new SealTranslator(
        {
          secrets,
          spaceKeys: contentKeyProviderFromEnv() ?? new LocalKeyProvider(masterKeysFromEnv()),
        },
        destination,
        controller.signal,
      );
      const result = await exportSpaces({
        pool,
        spaceIds: [...command.ids],
        seals,
        storage,
        dataDir,
        out: process.stdout,
        signal: controller.signal,
        rehearsal: command.rehearsal,
        log,
      });
      log(
        `exported ${Object.values(result.rows).reduce((sum, count) => sum + count, 0)} rows and ${result.objects} stored files from ${result.scope.spaceIds.length} Spaces`,
      );
    } finally {
      await secrets.close();
    }
    return;
  }
  if (command.command === "delete-source") {
    const result = await deleteSource({
      pool,
      spaceIds: [...command.ids],
      receipt: command.receipt,
      confirm: command.confirm,
      storage,
      dataDir,
      log,
    });
    const rows = Object.entries(result.counts).map(([table, count]) => `  ${table}: ${count}`);
    process.stdout.write(
      `${result.deleted ? "Deleted" : "Would delete (add --confirm)"}:\n${rows.join("\n")}\n  stored files: ${result.files}\n`,
    );
    return;
  }

  const db = createDb(databaseUrl, {
    applicationName: "rakazo-space-transfer",
    keyProvider: contentKeyProviderFromEnv(),
  });
  const secrets = createSecretStore(resolveEncryptionKey(process.env));
  await secrets.start();
  try {
    const verify = (spaceIds: string[]) =>
      verifyTransfer({
        pool,
        prisma: db.prisma,
        contentKeys: db.contentKeys,
        secrets,
        artifacts: storage ? createArtifactStore(dataDir, db.prisma) : undefined,
        spaceIds,
        signal: controller.signal,
      });
    if (command.command === "verify") {
      const report = await verify([...command.ids]);
      process.stdout.write(formatVerify(report, undefined));
      if (report.failures.length) process.exitCode = 1;
      return;
    }
    if (command.command !== "import") return;
    const result = await importBundle({
      pool,
      bundle: process.stdin,
      seals: new DestinationSeals(destinationKeysFromEnv(process.env)),
      storage,
      dryRun: command.dryRun,
      rehearsal: command.rehearsal,
      log,
    });
    if (!result.committed) {
      process.stdout.write(
        `Dry run: ${Object.values(result.received).reduce((sum, count) => sum + count, 0)} rows and ${result.objects} stored files checked; nothing was written.\n${formatFollowUps(result.end.followUps)}`,
      );
      return;
    }
    // Printed before anything else can fail: once committed, no later run can produce it again.
    process.stdout.write(
      result.end.receipt
        ? `Receipt for delete-source, once verify passes: ${result.end.receipt}\n`
        : "Rehearsal: there is no receipt for delete-source.\n",
    );
    const homeless = await giveMembersAHome(db.prisma, pool, result.header.spaceIds);
    const report = await verify(result.header.spaceIds);
    for (const table of Object.keys({ ...report.rows, ...result.end.rows }))
      if ((report.rows[table] ?? 0) !== (result.end.rows[table] ?? 0))
        report.failures.push(
          `${table}: ${result.end.rows[table] ?? 0} sent, ${report.rows[table] ?? 0} here`,
        );
    process.stdout.write(formatVerify(report, result.end.rows));
    if (homeless.length)
      process.stdout.write(
        `Members given a new personal organization, since theirs stayed on the source: ${homeless.join(", ")}\n`,
      );
    process.stdout.write(formatFollowUps(result.end.followUps));
    if (report.failures.length) {
      process.stdout.write(
        "Some values did not open: fix that and run verify again before delete-source.\n",
      );
      process.exitCode = 1;
    }
  } finally {
    await secrets.close();
    await bestEffort("disconnect the transfer database client", db.prisma.$disconnect());
    await bestEffort("close the transfer content pool", db.pool.end());
  }
}

function formatVerify(
  report: Awaited<ReturnType<typeof verifyTransfer>>,
  source: Record<string, number> | undefined,
) {
  const opened = Object.entries(report.opened).map(([name, count]) => `  ${name}: ${count}`);
  return [
    formatCounts(report.rows, source),
    `Opened with this install's keys:\n${opened.join("\n")}\n`,
    report.failures.length ? `Failed to open:\n  ${report.failures.join("\n  ")}\n` : "",
    `Content encryption:\n  ${report.status.join("\n  ")}\n`,
  ].join("");
}

try {
  await main();
} catch (error) {
  if (!(error instanceof TransferError)) throw error;
  process.stderr.write(`space-transfer: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  // A failed import stops reading; an exporter still writing must not keep this process open.
  process.stdin.destroy();
}
