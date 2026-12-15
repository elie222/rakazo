import { parseArgs } from "node:util";
import {
  contentKeyProviderFromEnv,
  createAgentHomeStore,
  homeStorageMode,
  ObjectAgentHomeStore,
  unwrapEnvFromKeyManager,
} from "@rakazo/adapters";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { createDb, runAsSystem } from "@rakazo/db";

loadRootEnv();
await unwrapEnvFromKeyManager();

const USAGE = `Usage: home-storage migrate|localize [--dry-run]
  migrate   Upload and verify local homes. In local mode, upload all local homes before
            switching to object mode. Otherwise, skip homes already stored.
  localize  Bring local copies up to date before switching to local mode.
            Stop computers and home writers first. Stored objects are kept.
  See docs/self-host-storage.md#bot-homes-in-object-storage.`;

function parseCommand() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { "dry-run": { type: "boolean" } },
    });
    const command = positionals[0];
    return positionals.length === 1 && (command === "migrate" || command === "localize")
      ? { command, dryRun: values["dry-run"] === true }
      : undefined;
  } catch {
    return undefined;
  }
}

const parsed = parseCommand();
if (!parsed) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

const { prisma, pool } = createDb(process.env.DATABASE_URL, {
  applicationName: "rakazo-home-storage",
  keyProvider: contentKeyProviderFromEnv(),
});
const write = (line: string) => process.stdout.write(`${line}\n`);
let stopping = false;
const stop = () => {
  stopping = true;
  process.exitCode = 1;
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

async function runHomes<Status extends string>(
  homeKeys: readonly string[],
  runHome: (homeKey: string) => Promise<Status>,
  counts: Record<Status | "failed", number>,
  quietStatus?: Status,
) {
  for (const homeKey of homeKeys) {
    if (stopping) break;
    try {
      const status = await runHome(homeKey);
      counts[status] += 1;
      if (status !== quietStatus) write(`home ${homeKey}: ${status}`);
    } catch (error) {
      counts.failed += 1;
      write(
        `home ${homeKey}: failed (${error instanceof Error ? error.message : "unknown error"})`,
      );
      process.exitCode = 1;
    }
  }
}

async function localize(home: ObjectAgentHomeStore, dryRun: boolean) {
  const computers = await runAsSystem("list stored homes for localization", () =>
    prisma.computer.findMany({
      where: { OR: [{ homeStorageId: { not: null } }, { homeDiskId: { not: null } }] },
      select: { homeKey: true, homeDiskId: true },
    }),
  );
  const remoteDiskCount = computers.filter((entry) => entry.homeDiskId != null).length;
  if (remoteDiskCount > 0) {
    throw new Error(
      `Cannot localize from object storage while ${remoteDiskCount} computer(s) use remote disks; export remote-disk homes before switching storage modes`,
    );
  }
  const counts = { localized: 0, "would-localize": 0, failed: 0 };
  await runHomes(
    computers.map(({ homeKey }) => homeKey),
    async (homeKey) => {
      if (dryRun) return "would-localize";
      await home.hydrate(homeKey);
      return "localized";
    },
    counts,
  );
  write(
    `homes: ${counts.localized} localized, ${counts["would-localize"]} to check for localization, ${counts.failed} failed`,
  );
}

try {
  const mode = homeStorageMode();
  if (parsed.command === "localize" && mode === "local")
    throw new Error("Run localize before setting HOME_STORAGE=local");
  const home = createAgentHomeStore(
    process.env.DATA_DIR ?? "./data",
    prisma,
    {
      ...process.env,
      HOME_STORAGE: "object",
      REMOTE_DISK_PROVIDER: "none",
    },
    { pool },
  );
  if (!(home instanceof ObjectAgentHomeStore))
    throw new Error("Set OBJECT_STORAGE_BUCKET and its credentials first");
  if (parsed.command === "localize") {
    await localize(home, parsed.dryRun);
  } else {
    const counts = { uploaded: 0, "would-upload": 0, stored: 0, "no-computer": 0, failed: 0 };
    await runHomes(
      await home.localHomes(),
      (homeKey) =>
        home.migrateLocal(homeKey, { dryRun: parsed.dryRun, replaceStored: mode === "local" }),
      counts,
      "stored",
    );
    write(
      `homes: ${counts.uploaded} uploaded and verified, ${counts["would-upload"]} to upload, ${counts.stored} already stored, ${counts["no-computer"]} without a computer (left alone), ${counts.failed} failed`,
    );
  }
  if (stopping) write("stopped early; run it again to continue");
} catch (error) {
  process.stderr.write(
    `home-storage ${parsed.command} failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
  );
  process.exitCode = 1;
} finally {
  await prisma.$disconnect().catch(() => undefined);
  await pool.end().catch(() => undefined);
}
