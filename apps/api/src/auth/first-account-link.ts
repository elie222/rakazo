import { createHash, randomBytes } from "node:crypto";
import { MESSAGING_EMAIL_SUFFIX } from "@rakazo/core";
import type { Db, Prisma } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

const verificationId = "rakazo:first-account";
const linkLifetimeMs = 15 * 60 * 1000;
const availabilityTtlMs = 2_000;

type AvailabilityRead = { value: Promise<boolean>; expiresAt: number };

/** Coalesce public status checks. Account claims and link issuance still read the database. */
export function cacheFirstAccountAvailability(load: () => Promise<boolean>) {
  let entry: AvailabilityRead | undefined;
  return {
    read() {
      if (entry && Date.now() < entry.expiresAt) return entry.value;
      const next: AvailabilityRead = {
        value: load().then((available) => entry === next && available),
        expiresAt: Infinity,
      };
      entry = next;
      void next.value.then(
        () => {
          next.expiresAt = Date.now() + availabilityTtlMs;
        },
        () => {
          if (entry === next) entry = undefined;
        },
      );
      return next.value;
    },
    close() {
      entry = { value: Promise.resolve(false), expiresAt: Date.now() + availabilityTtlMs };
    },
  };
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function firstAccountAvailable(
  db: Pick<Db, "deploymentSettings" | "user">,
): Promise<boolean> {
  return runAsSystem("check whether first-account setup is available", async () => {
    const settings = await db.deploymentSettings.findUniqueOrThrow({
      where: { id: "default" },
      select: { firstAccountCreatedAt: true },
    });
    if (settings.firstAccountCreatedAt) return false;
    const account = await db.user.findFirst({
      where: { NOT: { email: { endsWith: MESSAGING_EMAIL_SUFFIX, mode: "insensitive" } } },
      select: { id: true },
    });
    return !account;
  });
}

/** Serialize link issuance with the account-creation transaction, while allowing rotation during hashing. */
export function withFirstAccountSetupTransaction<T>(
  prisma: Db,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "deployment_settings" WHERE "id" = 'default' FOR UPDATE`;
      return work(tx);
    },
    { timeout: 15_000 },
  );
}

export async function issueFirstAccountLink(prisma: Db, origin: string, now = Date.now()) {
  return runAsSystem("issue a private first-account link", () =>
    withFirstAccountSetupTransaction(prisma, async (tx) => {
      if (!(await firstAccountAvailable(tx))) return null;
      const token = randomBytes(32).toString("base64url");
      const value = tokenDigest(token);
      const expiresAt = new Date(now + linkLifetimeMs);
      await tx.verification.upsert({
        where: { id: verificationId },
        create: { id: verificationId, identifier: verificationId, value, expiresAt },
        update: { value, expiresAt },
      });
      const url = new URL("/sign-up", origin);
      url.hash = `setup=${token}`;
      return url;
    }),
  );
}

export function firstAccountTokenWhere(token: string) {
  return { id: verificationId, value: tokenDigest(token), expiresAt: { gt: new Date() } };
}
