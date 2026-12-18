import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem, withTransactionRetry } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { advisoryLock } from "../locks/advisory-lock.js";
import { credentialDigest } from "../secrets/credential-digest.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";

export interface PushRecord {
  token: string;
  sessionId?: string;
  presentation?: "android_sender";
}

export type CallPushRegistration = {
  deviceId: string;
  platform: "ios" | "android";
  expoToken?: string;
  voipToken?: string;
  voipAppId?: string;
};
export type CallPushDevice = CallPushRegistration & {
  userId: string;
  sessionId: string;
  revision: string;
};

/** Desktop apps per account that get pushes; the oldest registration beyond it is dropped. */
const MAX_DESKTOP_DEVICES = 10;

/** Only the registration that received a rejection can be removed. */
export type DesktopPushTarget = { id: string; token: string; revision: string };

/** Per-device registrations, shared by API replicas and notification workers. */
export interface PushTokenStore {
  /** False when the session ended before the registration could commit, as on sign-out. */
  saveDesktop?(userId: string, token: string, sessionId: string): Promise<boolean>;
  /** The desktop tokens to push to, leaving out apps showing this Space's alerts themselves. */
  desktopTargets?(
    userId: string,
    spaceId: string,
    publishedAt?: Date | null,
  ): Promise<DesktopPushTarget[]>;
  /** Whether any desktop app would get a push for this Space, without decrypting tokens. */
  hasDesktopTarget?(userId: string, spaceId: string): Promise<boolean>;
  removeDesktop?(userId: string, target: DesktopPushTarget): Promise<void>;
  /**
   * Marks this session's desktop apps as showing a Space's alerts until `live.until`. Null clears
   * the mark, but only the one `written` names, so an older stream cannot clear a newer one's.
   */
  markDesktopLive?(
    userId: string,
    sessionId: string,
    live: { spaceId: string; since: Date; until: Date } | null,
    written?: Date,
  ): Promise<void>;
  saveDevice?(userId: string, registration: CallPushRegistration, sessionId: string): Promise<void>;
  devices?(userId: string): Promise<CallPushDevice[]>;
  removeDevice?(
    userId: string,
    deviceId: string,
    revision: string,
    transport?: "voip" | "expo",
  ): Promise<void>;
  list(userId: string): Promise<PushRecord[]>;
  save(
    userId: string,
    token: string,
    sessionId: string,
    presentation?: "android_sender",
  ): Promise<void>;
  /** Import only when neither the account nor the device is registered already. */
  importLegacy(userId: string, token: string, sessionId: string): Promise<boolean>;
  remove(userId: string, tokenDigest?: string): Promise<void>;
  endSession(userId: string, sessionId: string, nextSessionId?: string): Promise<void>;
}

export class PushSessionEndedError extends Error {
  constructor() {
    super("Push session ended");
  }
}

export class PrismaPushTokenStore implements PushTokenStore {
  private readonly encryption: EncryptedSecretStore;

  constructor(
    private readonly prisma: PrismaClient,
    encryptionKey: string,
  ) {
    this.encryption = new EncryptedSecretStore(encryptionKey);
  }

  async saveDevice(
    userId: string,
    registration: CallPushRegistration,
    sessionId: string,
  ): Promise<void> {
    const id = credentialDigest(registration.deviceId);
    await runAsSystem("register a call notification device", () =>
      withTransactionRetry(() =>
        this.prisma.$transaction(async (tx) => {
          // Locks are taken in sorted key order so concurrent registrations never deadlock.
          await advisoryLock(tx, "push-device", id, "joined");
          if (registration.expoToken)
            await advisoryLock(tx, "push-expo", credentialDigest(registration.expoToken), "joined");
          await advisoryLock(tx, "push-user", userId, "joined");
          if (registration.voipToken)
            await advisoryLock(tx, "push-voip", credentialDigest(registration.voipToken), "joined");
          const sessions = await tx.$queryRaw<
            Array<{ id: string }>
          >`SELECT id FROM "session" WHERE id = ${sessionId} AND "userId" = ${userId} AND "expiresAt" > CURRENT_TIMESTAMP FOR UPDATE`;
          if (!sessions.length) throw new PushSessionEndedError();
          const existing = await tx.callPushDevice.findUnique({ where: { id } });
          const previous =
            existing?.userId === userId
              ? (JSON.parse(
                  await this.encryption.load(existing.ciphertext, `call-push:${id}`),
                ) as CallPushRegistration)
              : undefined;
          const merged = { ...previous, ...registration };
          if (registration.voipToken && !registration.voipAppId) delete merged.voipAppId;
          const sealed = await this.encryption.put(
            JSON.stringify(merged),
            {
              operationId: "push.register",
              traceId: "push.register",
              spaceId: "",
              userId,
              signal: new AbortController().signal,
            },
            { recordId: `call-push:${id}` },
          );
          const expoTokenDigest = merged.expoToken ? credentialDigest(merged.expoToken) : null;
          const voipTokenDigest = merged.voipToken ? credentialDigest(merged.voipToken) : null;
          // One physical push token has one owner, even after reinstall or account handover.
          const duplicates = [
            ...(expoTokenDigest ? [{ expoTokenDigest }] : []),
            ...(voipTokenDigest ? [{ voipTokenDigest }] : []),
          ];
          if (duplicates.length)
            await tx.callPushDevice.deleteMany({ where: { id: { not: id }, OR: duplicates } });
          const data = {
            userId,
            sessionId,
            ciphertext: sealed.ciphertext,
            expoTokenDigest,
            voipTokenDigest,
          };
          await tx.callPushDevice.upsert({ where: { id }, create: { id, ...data }, update: data });
        }),
      ),
    );
  }

  async devices(userId: string): Promise<CallPushDevice[]> {
    return runAsSystem("load the call owner's devices", async () => {
      const rows = await this.prisma.callPushDevice.findMany({ where: { userId } });
      return Promise.all(
        rows.map(async (row) => ({
          ...(JSON.parse(
            await this.encryption.load(row.ciphertext, `call-push:${row.id}`),
          ) as CallPushRegistration),
          userId,
          sessionId: row.sessionId,
          revision: row.ciphertext,
        })),
      );
    });
  }

  async removeDevice(
    userId: string,
    deviceId: string,
    revision: string,
    transport?: "voip" | "expo",
  ): Promise<void> {
    const id = credentialDigest(deviceId);
    const failed = JSON.parse(
      await this.encryption.load(revision, `call-push:${id}`),
    ) as CallPushRegistration;
    await runAsSystem("remove an invalid call notification token", () =>
      withTransactionRetry(() =>
        this.prisma.$transaction(async (tx) => {
          // Serialized with registration: concurrent invalidations each apply to the latest row.
          await advisoryLock(tx, "push-device", id, "joined");
          const row = await tx.callPushDevice.findUnique({ where: { id } });
          if (row?.userId !== userId) return;
          const registration =
            row.ciphertext === revision
              ? { ...failed }
              : (JSON.parse(
                  await this.encryption.load(row.ciphertext, `call-push:${id}`),
                ) as CallPushRegistration);
          // Only the token that actually failed goes; a newer one registered meanwhile stays.
          if (transport !== "expo" && registration.voipToken === failed.voipToken) {
            delete registration.voipToken;
            delete registration.voipAppId;
          }
          if (transport !== "voip" && registration.expoToken === failed.expoToken)
            delete registration.expoToken;
          if (!registration.voipToken && !registration.expoToken) {
            await tx.callPushDevice.deleteMany({ where: { id, userId } });
            return;
          }
          const sealed = await this.encryption.put(
            JSON.stringify(registration),
            {
              operationId: "push.invalidate",
              traceId: "push.invalidate",
              spaceId: "",
              userId,
              signal: new AbortController().signal,
            },
            { recordId: `call-push:${id}` },
          );
          await tx.callPushDevice.updateMany({
            where: { id, userId },
            data: {
              ciphertext: sealed.ciphertext,
              voipTokenDigest: registration.voipToken
                ? credentialDigest(registration.voipToken)
                : null,
              expoTokenDigest: registration.expoToken
                ? credentialDigest(registration.expoToken)
                : null,
            },
          });
        }),
      ),
    );
  }

  async saveDesktop(userId: string, token: string, sessionId: string): Promise<boolean> {
    const value = token.trim().toLowerCase();
    if (!value) throw new Error("Push token is empty");
    // One physical token has one owner, so its digest is the row id across accounts.
    const id = credentialDigest(value);
    const sealed = await this.encryption.put(
      value,
      {
        operationId: "push.register",
        traceId: "push.register",
        spaceId: "",
        userId,
        signal: new AbortController().signal,
      },
      { recordId: `desktop-push:${id}` },
    );
    return runAsSystem("register a desktop notification token", () =>
      withTransactionRetry(() =>
        this.prisma.$transaction(async (tx) => {
          await advisoryLock(tx, "push-desktop", id, "joined");
          await advisoryLock(tx, "push-user", userId, "joined");
          // A registration that lost a race with sign-out must not publish the token.
          const sessions = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "session" WHERE id = ${sessionId} AND "userId" = ${userId}
          AND "expiresAt" > CURRENT_TIMESTAMP FOR UPDATE`;
          if (!sessions.length) return false;
          const data = { userId, sessionId, ciphertext: sealed.ciphertext };
          const existing = await tx.desktopPushDevice.findUnique({
            where: { id },
            select: { userId: true, sessionId: true },
          });
          // A Mac can connect to several servers. Knowing its shared APNs token does not
          // authorize a different account to take it from a still signed-in owner.
          if (existing && existing.userId !== userId) {
            const owner = await tx.session.findFirst({
              where: {
                id: existing.sessionId,
                userId: existing.userId,
                expiresAt: { gt: new Date() },
              },
              select: { id: true },
            });
            if (owner)
              throw new ClientError("CONFLICT", "Desktop notification registration unavailable.");
          }
          // The same app registering again keeps the live mark its open stream may have set. A new
          // token for that app takes over the mark from the row it replaces, so the open stream
          // keeps covering its own alerts until its next renewal.
          const sameApp = existing?.userId === userId && existing.sessionId === sessionId;
          const replaced = sameApp
            ? null
            : await tx.desktopPushDevice.findFirst({
                where: { userId, sessionId, id: { not: id }, liveUntil: { gt: new Date() } },
                orderBy: { liveUntil: "desc" },
                select: { liveSpaceId: true, liveSince: true, liveUntil: true },
              });
          const live = {
            liveSpaceId: replaced?.liveSpaceId ?? null,
            liveSince: replaced?.liveSince ?? null,
            liveUntil: replaced?.liveUntil ?? null,
          };
          await tx.desktopPushDevice.upsert({
            where: { id },
            create: { id, ...data, ...live },
            update: sameApp ? data : { ...data, ...live },
          });
          // One token per signed-in app, and a few apps per account, so a client cannot make
          // every alert fan out to an unbounded number of APNs requests.
          // Expired registrations must not displace a Mac that can still receive alerts.
          await tx.$executeRaw`
            DELETE FROM desktop_push_devices d
            WHERE d."userId" = ${userId} AND d.id <> ${id}
              AND (d."sessionId" = ${sessionId} OR NOT EXISTS (
                SELECT 1 FROM "session" s WHERE s.id = d."sessionId"
                  AND s."userId" = d."userId" AND s."expiresAt" > CURRENT_TIMESTAMP
              ))`;
          const kept = await tx.desktopPushDevice.findMany({
            where: { userId },
            orderBy: { updatedAt: "desc" },
            skip: MAX_DESKTOP_DEVICES,
            select: { id: true },
          });
          if (kept.length)
            await tx.desktopPushDevice.deleteMany({
              where: { userId, id: { in: kept.map((row) => row.id) } },
            });
          return true;
        }),
      ),
    );
  }

  async desktopTargets(
    userId: string,
    spaceId: string,
    publishedAt?: Date | null,
  ): Promise<DesktopPushTarget[]> {
    return runAsSystem("load an account's desktop notification tokens", async () => {
      const rows = await this.eligibleDesktopRows(userId, spaceId, publishedAt);
      const results = await Promise.allSettled(
        rows.map(async (row) => ({
          id: row.id,
          revision: row.ciphertext,
          token: await this.encryption.load(row.ciphertext, `desktop-push:${row.id}`),
        })),
      );
      const targets: DesktopPushTarget[] = [];
      for (const result of results) {
        if (result.status === "fulfilled") targets.push(result.value);
        else getLogger().error("desktop token decryption failed", { error: result.reason });
      }
      if (rows.length && !targets.length) throw new Error("No desktop token could be decrypted.");
      return targets;
    });
  }

  async hasDesktopTarget(userId: string, spaceId: string): Promise<boolean> {
    return runAsSystem("check an account's desktop notification tokens", async () => {
      return (await this.eligibleDesktopRows(userId, spaceId)).length > 0;
    });
  }

  /** Registrations of live sessions, except apps already showing this Space's alerts. */
  private async eligibleDesktopRows(userId: string, spaceId: string, publishedAt?: Date | null) {
    const rows = await this.prisma.desktopPushDevice.findMany({
      // Spelled out: a NOT over nullable columns would also drop rows that were never live.
      where: {
        userId,
        OR:
          publishedAt === null
            ? undefined
            : [
                ...(publishedAt ? [{ liveSince: { gte: publishedAt } }] : []),
                { liveSpaceId: null },
                { liveSpaceId: { not: spaceId } },
                { liveUntil: null },
                { liveUntil: { lte: new Date() } },
              ],
      },
      select: { id: true, ciphertext: true, sessionId: true },
    });
    if (!rows.length) return [];
    // A signed-out or expired session no longer receives its chats' contents.
    const live = await this.prisma.session.findMany({
      where: {
        id: { in: [...new Set(rows.map((row) => row.sessionId))] },
        userId,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    const sessions = new Set(live.map((session) => session.id));
    return rows.filter((row) => sessions.has(row.sessionId));
  }

  async removeDesktop(userId: string, target: DesktopPushTarget): Promise<void> {
    await runAsSystem("remove an invalid desktop notification token", () =>
      this.prisma.desktopPushDevice.deleteMany({
        where: { id: target.id, userId, ciphertext: target.revision },
      }),
    );
  }

  async markDesktopLive(
    userId: string,
    sessionId: string,
    live: { spaceId: string; since: Date; until: Date } | null,
    written?: Date,
  ): Promise<void> {
    await runAsSystem("mark a desktop app as showing its own alerts", () =>
      this.prisma.desktopPushDevice.updateMany({
        // A late heartbeat from the previous Space cannot take back a newer stream's mark.
        where: {
          userId,
          sessionId,
          ...(live ? { OR: [{ liveSince: null }, { liveSince: { lte: live.since } }] } : {}),
          ...(written ? { liveUntil: written } : {}),
        },
        data: {
          liveSpaceId: live?.spaceId ?? null,
          liveSince: live?.since ?? null,
          liveUntil: live?.until ?? null,
        },
      }),
    );
  }

  async list(userId: string): Promise<PushRecord[]> {
    return runAsSystem("load an account's notification devices", async () => {
      const rows = await this.prisma.pushRegistration.findMany({ where: { userId } });
      return Promise.all(
        rows.map(async (row) => ({
          token: await this.encryption.load(row.ciphertext, `push-token:${userId}`),
          sessionId: row.sessionId,
          ...(row.presentation === "android_sender"
            ? { presentation: "android_sender" as const }
            : {}),
        })),
      );
    });
  }

  async save(
    userId: string,
    token: string,
    sessionId: string,
    presentation?: "android_sender",
  ): Promise<void> {
    await this.register(userId, token, sessionId, "register", presentation);
  }

  importLegacy(userId: string, token: string, sessionId: string): Promise<boolean> {
    return this.register(userId, token, sessionId, "import");
  }

  private async register(
    userId: string,
    token: string,
    sessionId: string,
    mode: "register" | "import",
    presentation?: "android_sender",
  ): Promise<boolean> {
    const value = token.trim();
    if (!value) throw new Error("Push token is empty");
    const tokenDigest = credentialDigest(value);
    const sealed = await this.encryption.put(
      value,
      {
        operationId: "push.register",
        traceId: "push.register",
        spaceId: "",
        userId,
        signal: new AbortController().signal,
      },
      { recordId: `push-token:${userId}` },
    );
    return runAsSystem("register or import a notification device", () =>
      withTransactionRetry(() =>
        this.prisma.$transaction(async (tx) => {
          // Account locks serialize sign-out/replacement; token locks serialize device handover.
          // Keep advisory acquisition ordered; row-lock conflicts during handover are retried.
          await advisoryLock(tx, "push-token", tokenDigest, "joined");
          await advisoryLock(tx, "push-user", userId, "joined");
          // Legacy files are weaker evidence than any existing database registration.
          // Use the same locks as live registration so the check and insert are atomic.
          if (
            mode === "import" &&
            (await tx.pushRegistration.findFirst({
              where: { OR: [{ userId }, { tokenDigest }] },
              select: { userId: true },
            }))
          )
            return false;
          // Lock the session against deletion until registration commits. A late registration
          // after sign-out cannot publish a token, even when its request authenticated earlier.
          const sessions = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "session" WHERE id = ${sessionId} AND "userId" = ${userId}
          AND "expiresAt" > CURRENT_TIMESTAMP FOR UPDATE`;
          if (!sessions.length) throw new PushSessionEndedError();
          const data = {
            ciphertext: sealed.ciphertext,
            sessionId,
            presentation: presentation ?? null,
          };
          if (mode === "import")
            await tx.pushRegistration.create({ data: { userId, tokenDigest, ...data } });
          else {
            // A device's token belongs to one account, and one session is one device,
            // so a rotated token replaces the session's previous one.
            await tx.pushRegistration.deleteMany({
              where: {
                OR: [
                  { tokenDigest, userId: { not: userId } },
                  { userId, sessionId, tokenDigest: { not: tokenDigest } },
                ],
              },
            });
            await tx.pushRegistration.upsert({
              where: { userId_tokenDigest: { userId, tokenDigest } },
              create: { userId, tokenDigest, ...data },
              update: data,
            });
          }
          return true;
        }),
      ),
    );
  }

  async remove(userId: string, tokenDigest?: string): Promise<void> {
    await runAsSystem("remove an account's notification devices", () =>
      withTransactionRetry(() =>
        this.prisma.$transaction(async (tx) => {
          await advisoryLock(tx, "push-user", userId, "joined");
          await tx.pushRegistration.deleteMany({
            where: { userId, ...(tokenDigest ? { tokenDigest } : {}) },
          });
        }),
      ),
    );
  }

  async endSession(userId: string, sessionId: string, nextSessionId?: string): Promise<void> {
    await runAsSystem("revoke or retarget a session's notification registration", () =>
      withTransactionRetry(() =>
        this.prisma.$transaction(async (tx) => {
          await advisoryLock(tx, "push-user", userId, "joined");
          const where = { userId, sessionId };
          // Password changes may retarget a live installation; sign-out revokes every transport.
          if (!nextSessionId) {
            await tx.callPushDevice.deleteMany({ where });
            await tx.desktopPushDevice.deleteMany({ where });
          }
          if (nextSessionId) {
            const session = await tx.session.findFirst({
              where: { id: nextSessionId, userId, expiresAt: { gt: new Date() } },
              select: { id: true },
            });
            if (!session) {
              await tx.callPushDevice.deleteMany({ where });
              await tx.desktopPushDevice.deleteMany({ where });
              await tx.pushRegistration.deleteMany({ where });
              return;
            }
            await tx.callPushDevice.updateMany({ where, data: { sessionId: nextSessionId } });
            await tx.desktopPushDevice.updateMany({
              where,
              data: {
                sessionId: nextSessionId,
                liveSpaceId: null,
                liveSince: null,
                liveUntil: null,
              },
            });
            await tx.pushRegistration.updateMany({ where, data: { sessionId: nextSessionId } });
          } else await tx.pushRegistration.deleteMany({ where });
        }),
      ),
    );
  }
}
