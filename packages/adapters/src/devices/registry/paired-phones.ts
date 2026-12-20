import type {
  DeviceActionId,
  DevicePhone,
  PhoneAliasInput,
  ReportPhoneCapabilityInput,
  UserPhoneSummary,
} from "@rakazo/contracts";
import {
  DeviceActionId as DeviceActionIds,
  DeviceActions,
  PAIRED_DEVICE_KIND,
} from "@rakazo/contracts";
import { ClientError, pairedDeviceName, readablePhoneAlias } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { recordSecurityEvent, runAsSystem, withTransactionRetry } from "@rakazo/db";
import { hashUserDeviceToken } from "../../computers/host/user-device-gateway.js";
import type { DeviceInvocationDeps } from "../execution/device-invocations.js";
import {
  endPreviousPhoneWork,
  invocationScope,
  lockPhoneWork,
} from "../execution/device-invocations.js";

export type PairedPhone = { id: string; userId: string; platform: string; sessionId: string };

const NOT_PAIRED: DevicePhone = { paired: false, grants: [] };

/**
 * The phone a device credential names, when it is still paired under the sign-in making the call.
 * A credential from another sign-in, even the same user's, proves nothing.
 */
export async function pairedPhone(
  prisma: PrismaClient,
  token: string,
  session: { userId: string; sessionId: string | undefined },
): Promise<PairedPhone | null> {
  if (!session.sessionId) return null;
  const device = await runAsSystem("authenticate a paired phone", () =>
    prisma.userDevice.findUnique({
      where: { tokenHash: hashUserDeviceToken(token) },
      select: {
        id: true,
        userId: true,
        sessionId: true,
        kind: true,
        platform: true,
        revokedAt: true,
      },
    }),
  );
  if (
    !device ||
    device.kind !== PAIRED_DEVICE_KIND.mobile ||
    device.revokedAt !== null ||
    device.userId !== session.userId ||
    device.sessionId !== session.sessionId
  )
    return null;
  return {
    id: device.id,
    userId: device.userId,
    platform: device.platform,
    sessionId: session.sessionId,
  };
}

const phoneFields = { id: true, name: true, alias: true } as const;

function phoneSummary(phone: { id: string; name: string; alias: string | null }) {
  return {
    deviceId: phone.id,
    name: pairedDeviceName(phone.name),
    alias: readablePhoneAlias(phone.alias),
  };
}

export async function phoneState(prisma: PrismaClient, phone: PairedPhone | null) {
  if (!phone) return NOT_PAIRED;
  const device = await runAsSystem("read a paired phone's state", () =>
    prisma.userDevice.findFirst({
      where: { id: phone.id, userId: phone.userId, sessionId: phone.sessionId, revokedAt: null },
      select: { ...phoneFields, appUsageObservedAt: true, grants: { select: { action: true } } },
    }),
  );
  if (!device) return NOT_PAIRED;
  return {
    paired: true,
    ...phoneSummary(device),
    capabilityObservedAt: device.appUsageObservedAt?.toISOString() ?? null,
    grants: device.grants.flatMap(({ action }) => {
      const known = DeviceActionIds.safeParse(action);
      return known.success ? [known.data] : [];
    }),
  } satisfies DevicePhone;
}

/** The observation time doubles as a revision. A losing writer must read and probe again. */
export async function reportPhoneCapability(
  prisma: PrismaClient,
  phone: PairedPhone | null,
  { deviceToken, previousObservedAt, capability }: ReportPhoneCapabilityInput,
): Promise<boolean> {
  if (phone?.platform !== "android") return false;
  const { actionVersion, observedAt, support } = capability;
  const version = support === "supported" ? actionVersion : null;
  // Allow a minute of clock skew without letting a far-future timestamp block later updates.
  // Recheck the credential at the write and serialize with sign-out, re-pairing and revocation.
  const count = await runAsSystem(
    "record a paired phone's capability",
    () =>
      prisma.$executeRaw`
      UPDATE user_devices d SET
        "appUsageVersion" = ${version}::integer,
        "appUsageObservedAt" = ${observedAt}::timestamptz AT TIME ZONE 'UTC'
      WHERE d.id = ${phone.id} AND d."userId" = ${phone.userId} AND d."sessionId" = ${phone.sessionId}
        AND d."tokenHash" = ${hashUserDeviceToken(deviceToken)} AND d."revokedAt" IS NULL
        AND d.kind = ${PAIRED_DEVICE_KIND.mobile} AND d.platform = 'android'
        AND d."appUsageObservedAt" IS NOT DISTINCT FROM (${previousObservedAt}::timestamptz AT TIME ZONE 'UTC')
        AND (d."appUsageVersion" IS NULL OR d."appUsageVersion" <= ${actionVersion}::integer)
        AND (${observedAt}::timestamptz AT TIME ZONE 'UTC')
          > COALESCE(d."appUsageObservedAt", d."createdAt" - interval '1 minute')
        AND ${observedAt}::timestamptz <= clock_timestamp() + interval '1 minute'
        AND EXISTS (
          SELECT 1 FROM "session" s JOIN "user" u ON u.id = s."userId"
          WHERE s.id = d."sessionId" AND s."userId" = d."userId"
            AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
            AND u."deactivatedAt" IS NULL AND NOT u."accountTeardownStarted"
          FOR SHARE OF s, u
        )`,
  );
  return count === 1;
}

/** Granting needs the action to run on this phone's platform; the OS permission is the phone's. */
export async function setPhoneGrant(
  deps: DeviceInvocationDeps,
  phone: PairedPhone | null,
  action: DeviceActionId,
  granted: boolean,
): Promise<DevicePhone> {
  if (!phone) return NOT_PAIRED;
  const { prisma } = deps;
  const platforms: readonly string[] = DeviceActions[action].platforms;
  if (granted && !platforms.includes(phone.platform)) return phoneState(prisma, phone);
  const outcome = await runAsSystem("change a paired phone's grant", () =>
    withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // Revoke locks existing work first. A grant being inserted is invisible to phones
        // until commit, and a repeated enable must not make a claim skip locked work.
        const pending = granted ? undefined : await lockPhoneWork(tx, phone.id, action);
        const [live] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM user_devices
          WHERE id = ${phone.id} AND "revokedAt" IS NULL AND kind = ${PAIRED_DEVICE_KIND.mobile}
            AND "sessionId" = ${phone.sessionId}
          FOR SHARE`;
        if (!live) return null;
        const { count } = granted
          ? await tx.deviceGrant.createMany({
              data: { deviceId: phone.id, action },
              skipDuplicates: true,
            })
          : await tx.deviceGrant.deleteMany({ where: { deviceId: phone.id, action } });
        if (!count) return { changed: false, ended: [] };
        const ended = await endPreviousPhoneWork(
          tx,
          deps.jobs,
          phone.id,
          action,
          pending ?? (await lockPhoneWork(tx, phone.id, action)),
        );
        return { changed: true, ended };
      }),
    ),
  );
  if (!outcome) return NOT_PAIRED;
  if (outcome.changed) {
    await recordSecurityEvent({
      type: granted ? "device.granted" : "device.grant_revoked",
      userId: phone.userId,
      metadata: { deviceId: phone.id, action },
    });
    await Promise.all(
      outcome.ended.map((id) =>
        deps.events.publishSpaceChange?.(invocationScope(id), "deviceWork"),
      ),
    );
  }
  return phoneState(prisma, phone);
}

export async function listPhones(
  prisma: PrismaClient,
  userId: string,
): Promise<UserPhoneSummary[]> {
  const phones = await runAsSystem("list a user's phones", () =>
    prisma.userDevice.findMany({
      where: { userId, revokedAt: null, kind: PAIRED_DEVICE_KIND.mobile },
      orderBy: { createdAt: "asc" },
      select: phoneFields,
    }),
  );
  return phones.map(phoneSummary);
}

/** Owners can label their phones from any sign-in. This phone additionally proves its identity. */
export async function setPhoneAlias(
  prisma: PrismaClient,
  session: { userId: string; sessionId: string },
  { deviceId, alias, expectedAlias, deviceToken }: PhoneAliasInput,
): Promise<void> {
  if ([alias, expectedAlias].some((value) => readablePhoneAlias(value) !== value))
    throw new ClientError("BAD_REQUEST", "Enter a visible, single-line alias.");
  const tokenHash = deviceToken === undefined ? null : hashUserDeviceToken(deviceToken);
  const changed = await runAsSystem(
    "label an account's paired phone",
    () =>
      prisma.$executeRaw`
      UPDATE user_devices d SET alias = ${alias}
      WHERE d.id = ${deviceId} AND d."userId" = ${session.userId}
        AND d.kind = ${PAIRED_DEVICE_KIND.mobile} AND d."revokedAt" IS NULL
        AND d.alias IS NOT DISTINCT FROM ${expectedAlias}
        AND (${tokenHash === null} OR (d."sessionId" = ${session.sessionId} AND d."tokenHash" = ${tokenHash}))
        AND EXISTS (
          SELECT 1 FROM "session" pairing
          JOIN "session" editor ON editor."userId" = pairing."userId"
          JOIN "user" u ON u.id = pairing."userId"
          WHERE pairing.id = d."sessionId" AND pairing."userId" = d."userId"
            AND editor.id = ${session.sessionId}
            AND LEAST(pairing."expiresAt", editor."expiresAt") > (clock_timestamp() AT TIME ZONE 'UTC')
            AND u."deactivatedAt" IS NULL AND NOT u."accountTeardownStarted"
          FOR SHARE OF pairing, editor, u
        )`,
  );
  if (!changed)
    throw new ClientError(
      "CONFLICT",
      "The phone or its alias changed. Check your devices and try again.",
    );
}

/** The user's paired phones that may take `action` now. */
export function grantedPhones(prisma: PrismaClient, userId: string, action: DeviceActionId) {
  return runAsSystem("find a user's granted phones", () =>
    prisma.userDevice.findMany({
      where: {
        userId,
        revokedAt: null,
        kind: PAIRED_DEVICE_KIND.mobile,
        grants: { some: { action } },
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true },
    }),
  );
}
