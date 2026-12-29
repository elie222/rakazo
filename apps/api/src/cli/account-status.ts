// `docker compose exec api node dist/cli/account-status.js deactivate|reactivate <email>`:
// turns an account off or back on, as the identity provider would over SCIM.
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  configuredMeetingProviders,
  contentKeyProviderFromEnv,
  GraphileJobPublisher,
  MeetingCalendarService,
  meetingCalendarScope,
  PostgresRealtimeFanout,
  PrismaMeetingCalendarAccounts,
  PrismaPushTokenStore,
  UserDevices,
  unwrapEnvFromKeyManager,
  userDeviceForwardSecret,
} from "@rakazo/adapters";
import { resolveMeetingSigningKey } from "@rakazo/core/node/secrets-guard";
import {
  createDb,
  createThreadEvents,
  installAuditEventStore,
  installSecurityEventStore,
  runAsSystem,
} from "@rakazo/db";
import { setAccountActive } from "../account/account-status.js";
import { loadEnv } from "../env.js";

type CliRunResult = { status: number; stdout: string; stderr: string };

export async function runAccountStatus(
  args: readonly string[],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Promise<CliRunResult> {
  const [action, address] = args;
  if ((action !== "deactivate" && action !== "reactivate") || !address) {
    return {
      status: 2,
      stdout: "",
      stderr: "Usage: account-status.js deactivate|reactivate <email>\n",
    };
  }

  const rawEnv: NodeJS.ProcessEnv = { ...sourceEnv };
  await unwrapEnvFromKeyManager(rawEnv);
  const env = loadEnv(rawEnv);
  const { prisma, pool } = createDb(env.databaseUrl, {
    keyProvider: contentKeyProviderFromEnv(rawEnv),
  });
  installSecurityEventStore(prisma);
  installAuditEventStore(prisma);
  // Publishing only: open chats of other people hear that the account's runs stopped.
  const realtime = new PostgresRealtimeFanout({
    connectionString: env.realtimeDatabaseUrl,
    publisher: pool,
  });
  const jobs = new GraphileJobPublisher(pool, prisma);
  try {
    const email = address.trim().toLowerCase();
    // As the directory looks accounts up: the exact address, else the only one differing by case.
    const user = await runAsSystem("find an account by email", async () => {
      const exact = await prisma.user.findUnique({ where: { email }, select: { id: true } });
      if (exact) return exact;
      const matches = await prisma.user.findMany({
        where: { email: { equals: email, mode: "insensitive" } },
        select: { id: true },
        take: 2,
      });
      return matches.length === 1 ? matches[0] : null;
    });
    if (!user) {
      return { status: 1, stdout: "", stderr: "No single account has that email\n" };
    }
    const active = action === "reactivate";
    const events = createThreadEvents(prisma, realtime);
    const provider = active
      ? undefined
      : (
          await configuredMeetingProviders(
            rawEnv,
            new PrismaMeetingCalendarAccounts(prisma, env.encryptionKey),
          )
        ).calendar;
    const meetingCalendar =
      provider &&
      new MeetingCalendarService({
        prisma,
        jobs,
        provider,
        webOrigin: env.webOrigin,
        oauthStateKey: resolveMeetingSigningKey(rawEnv),
        enabled: () => false,
        buildJoin: (input) => input,
        publish: async ({ spaceId, userId }) => {
          await events.publishSpaceChange?.(
            meetingCalendarScope(spaceId, userId),
            "meetingCalendar",
          );
        },
      });
    const outcome = await setAccountActive(
      {
        prisma,
        jobs,
        pushTokens: new PrismaPushTokenStore(prisma, env.encryptionKey),
        devices: {
          prisma,
          devices: new UserDevices({
            prisma,
            forwardSecret: userDeviceForwardSecret(env.encryptionKey),
          }),
        },
        events,
        meetingCalendar,
        // Without the API's computers and jobs: open chats hear of it now, and screens and
        // waiting follow-ups are picked up by lease expiry and the job reconciler.
        afterDeparture: async (_actor, departure) => {
          for (const { threadId, seq } of departure.events) await events.notify(threadId, seq);
        },
      },
      user.id,
      active,
      Boolean(env.scimBearerToken),
    );
    if (outcome === "directory") {
      return {
        status: 1,
        stdout: "",
        stderr: "The identity provider manages this account; turn it off or on there\n",
      };
    }
    return {
      status: 0,
      stdout: `${outcome === "changed" ? (active ? "Reactivated" : "Deactivated") : active ? "Already active" : "Already deactivated"}\n`,
      stderr: "",
    };
  } finally {
    installAuditEventStore(undefined);
    installSecurityEventStore(undefined);
    await jobs.close();
    await realtime.close();
    await prisma.$disconnect();
    await pool.end();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const result = await runAccountStatus(process.argv.slice(2), process.env);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) process.exitCode = result.status;
}
