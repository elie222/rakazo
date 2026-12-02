import { createHash, randomBytes } from "node:crypto";
import type { Db } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

const verificationId = "rakazo:first-account";
const linkLifetimeMs = 15 * 60 * 1000;

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function issueFirstAccountLink(prisma: Db, origin: string, now = Date.now()) {
  const token = randomBytes(32).toString("base64url");
  const value = tokenDigest(token);
  const expiresAt = new Date(now + linkLifetimeMs);
  await runAsSystem("issue a private first-account link", () =>
    prisma.verification.upsert({
      where: { id: verificationId },
      create: { id: verificationId, identifier: verificationId, value, expiresAt },
      update: { value, expiresAt },
    }),
  );
  const url = new URL("/sign-up", origin);
  url.hash = `setup=${token}`;
  return url;
}

export function firstAccountTokenWhere(token: string) {
  return { id: verificationId, value: tokenDigest(token), expiresAt: { gt: new Date() } };
}
