import type { DeviceActionId, DevicePhone, UserPhoneSummary } from "@rakazo/contracts";
import {
  DeviceActionId as DeviceActionIds,
  DeviceActions,
  PAIRED_DEVICE_KIND,
} from "@rakazo/contracts";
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

export async function phoneState(prisma: PrismaClient, phone: PairedPhone | null) {
  if (!phone) return NOT_PAIRED;
  const grants = await runAsSystem("read a paired phone's grants", () =>
    prisma.deviceGrant.findMany({ where: { deviceId: phone.id }, select: { action: true } }),
  );
  return {
    paired: true,
    grants: grants.flatMap(({ action }) => {
      const known = DeviceActionIds.safeParse(action);
      return known.success ? [known.data] : [];
    }),
  } satisfies DevicePhone;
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
      select: { id: true, name: true },
    }),
  );
  return phones.map((phone) => ({ deviceId: phone.id, name: phone.name }));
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
