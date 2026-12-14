import type { PrismaClient } from "@autobots/db";
import { runAsSystem, withTransactionRetry } from "@autobots/db";
import { advisoryLock } from "../locks/advisory-lock.js";
import { credentialDigest } from "../secrets/credential-digest.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";

export interface PushRecord {
  token: string;
  sessionId?: string;
  presentation?: "android_sender";
}

/** Per-device registrations, shared by API replicas and notification workers. */
export interface PushTokenStore {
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
          // Password changes may retarget a live installation; sign-out revokes both transports.
          if (nextSessionId) {
            const session = await tx.session.findFirst({
              where: { id: nextSessionId, userId, expiresAt: { gt: new Date() } },
              select: { id: true },
            });
            if (!session) {
              await tx.pushRegistration.deleteMany({ where });
              return;
            }
            await tx.pushRegistration.updateMany({ where, data: { sessionId: nextSessionId } });
          } else await tx.pushRegistration.deleteMany({ where });
        }),
      ),
    );
  }
}
