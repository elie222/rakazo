import type { PairedDeviceDirectory } from "@rakazo/contracts";
import {
  APP_USAGE_TODAY,
  DeviceActions,
  PAIRED_DEVICE_KIND,
  userDevicePairRequest,
} from "@rakazo/contracts";
import { stripDirectionalControls } from "@rakazo/core";
import type { PrismaClient, Run, RunLease } from "@rakazo/db";
import { currentDbContext } from "@rakazo/db";
import { LIST_DEVICES } from "../tools/list-devices.tool-definition.js";
import { desktopHeartbeatAfter } from "../transport/desktop-presence.js";

type DirectoryRow = {
  id: string | null;
  sourceDeviceId: string | null;
  name: string;
  platform: string;
  kind: string;
  lastSeenAt: Date | null;
  connected: boolean;
  appUsageVersion: number | null;
  appUsageObservedAt: Date | null;
};

type DirectoryRun = Pick<
  Run,
  "id" | "userId" | "spaceId" | "threadId" | "botId" | "sourceMessageId"
>;

/** Recheck access and the original login together, without reloading the directory. */
export async function canReadPairedDeviceDirectory(
  prisma: PrismaClient,
  run: DirectoryRun,
  lease: RunLease,
) {
  const [access] = await directoryRows(prisma, run, lease, false);
  return access?.sourceDeviceId ? { sourceDeviceId: access.sourceDeviceId } : !!access;
}

/** The outer join keeps an authorized empty directory distinct from a request that lost access. */
async function directoryRows(
  prisma: PrismaClient,
  run: DirectoryRun,
  lease: RunLease,
  includeDevices: boolean,
  now = Date.now(),
) {
  const tenant = currentDbContext();
  if (tenant?.kind !== "tenant" || tenant.spaceId !== run.spaceId || tenant.userId !== run.userId)
    return [];
  return prisma.$queryRaw<DirectoryRow[]>`
      SELECT d.id, d.name, d.platform, d.kind, d."lastSeenAt",
             c."deviceId" IS NOT NULL AS connected, d."appUsageVersion", d."appUsageObservedAt",
             CASE WHEN NOT ${includeDevices} AND src."sourceDeviceId" IS NOT NULL
               AND b."conversationMode" = 'private' AND t."botId" IS NULL
               AND r.trigger = 'user' AND r."retryOfRunId" IS NULL AND r."leaseFence" = 1
               AND EXISTS (
                 SELECT 1 FROM user_devices phone
                 JOIN "session" login ON login.id = phone."sessionId" AND login."userId" = u.id
                 WHERE phone.id = src."sourceDeviceId" AND phone."userId" = u.id
                   AND phone."sessionId" = src."sourceDeviceSessionId" AND phone."revokedAt" IS NULL
                   AND phone.kind = ${PAIRED_DEVICE_KIND.mobile} AND phone.platform = 'android'
                   AND login."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
               )
               AND NOT EXISTS (SELECT 1 FROM steering_messages sm WHERE sm."runId" = r.id)
               AND NOT EXISTS (
                 SELECT 1 FROM messages later
                 WHERE later."threadId" = t.id AND later.seq > src.seq AND later.role = 'user'
               )
             THEN src."sourceDeviceId" END AS "sourceDeviceId"
      FROM runs r
      JOIN spaces s ON s.id = r."spaceId" AND s."deletingAt" IS NULL AND s."pausedAt" IS NULL
      JOIN space_members m ON m."spaceId" = s.id AND m."userId" = r."userId"
      JOIN "user" u ON u.id = m."userId" AND u."deactivatedAt" IS NULL AND NOT u."accountTeardownStarted"
      JOIN bots b ON b.id = r."botId" AND b."spaceId" = s.id AND b."userId" = u.id
      JOIN threads t ON t.id = r."threadId" AND t."spaceId" = s.id AND t."userId" = u.id
      JOIN messages src ON src.id = r."sourceMessageId" AND src."threadId" = t.id
        AND src.role = 'user' AND src."authorUserId" = u.id
      LEFT JOIN user_devices d ON ${includeDevices} AND d."userId" = u.id AND d."revokedAt" IS NULL
        AND d.kind IN (${PAIRED_DEVICE_KIND.computer}, ${PAIRED_DEVICE_KIND.mobile})
      LEFT JOIN user_device_connections c ON c."deviceId" = d.id AND d.kind = ${PAIRED_DEVICE_KIND.computer}
        AND c."heartbeatAt" > (${desktopHeartbeatAfter(now).toISOString()}::timestamptz AT TIME ZONE 'UTC')
      WHERE r.id = ${run.id} AND r."spaceId" = ${run.spaceId} AND r."userId" = ${run.userId}
        AND r."botId" = ${run.botId} AND r."threadId" = ${run.threadId}
        AND r."sourceMessageId" = ${run.sourceMessageId}
        AND r.trigger IN ('user', 'follow_up') AND r."delegatedFromRunId" IS NULL AND r."routineId" IS NULL
        AND r.status = 'running' AND r."leaseOwner" = ${lease.owner} AND r."leaseFence" = ${lease.fence}
        AND r."leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND b."archivedAt" IS NULL AND NOT (${LIST_DEVICES} = ANY(b."disabledBuiltinTools"))
        AND t."groupId" IS NULL AND t."helperBotId" IS NULL AND t."externalConversationId" IS NULL
        AND (
          (b."conversationMode" = 'private' AND t."memberBotId" = b.id AND t."memberUserId" = u.id)
          OR (b."conversationMode" = 'shared' AND t."botId" = b.id AND t."memberUserId" IS NULL
            AND NOT EXISTS (SELECT 1 FROM space_members p WHERE p."spaceId" = s.id AND p."userId" <> u.id))
        )
        AND NOT EXISTS (
          SELECT 1 FROM steering_messages sm
          WHERE sm."runId" = r.id AND sm."claimedAt" IS NOT NULL
            AND (sm."originTrigger" IS NOT NULL OR sm."userId" <> u.id)
        )
      ORDER BY d.id COLLATE "C"
    `;
}

export async function readPairedDeviceDirectory(
  prisma: PrismaClient,
  run: DirectoryRun,
  lease: RunLease,
  now = Date.now(),
): Promise<PairedDeviceDirectory | null> {
  const rows = await directoryRows(prisma, run, lease, true, now);
  if (!rows.length) return null;
  const devices: PairedDeviceDirectory["devices"] = [];
  for (const row of rows) {
    if (row.id === null) continue;
    const desktop = row.kind === PAIRED_DEVICE_KIND.computer;
    const observed = !desktop && row.platform === "android" && row.appUsageObservedAt;
    const supported = row.appUsageVersion === DeviceActions[APP_USAGE_TODAY].version;
    const name = userDevicePairRequest.shape.name.safeParse(
      stripDirectionalControls(row.name)
        .replace(/\p{Cc}/gu, " ")
        .trim(),
    );
    devices.push({
      deviceId: row.id,
      name: name.success ? name.data : "(unnamed)",
      kind: desktop ? "computer" : "phone",
      platform: row.platform,
      references: { aliases: [], roles: [] },
      connection: {
        status: desktop ? (row.connected ? "online" : "offline") : "unknown",
        lastSeenAt: desktop ? (row.lastSeenAt?.toISOString() ?? null) : null,
      },
      capabilities: observed
        ? [
            {
              actionId: APP_USAGE_TODAY,
              actionVersion: supported ? row.appUsageVersion : null,
              support: supported ? "supported" : "unknown",
              observedAt: observed.toISOString(),
            },
          ]
        : [],
    });
  }
  return { devices };
}
