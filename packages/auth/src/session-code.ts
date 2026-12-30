import { createHash, randomInt } from "node:crypto";
import { secretEquals } from "@rakazo/core/node/secret-equals";
import type { AuthContext } from "better-auth";
import { APIError } from "better-auth/api";

type Adapter = AuthContext["internalAdapter"];
const CODE_EXPIRES_MS = 10 * 60_000;
const CODE_SLOTS = [0, 1, 2] as const;
// Reserve before sending or checking. A separate row per account, window and slot
// lets all replicas enforce the same limit, even while the code is replaced.
export async function reserveDeletionAttempt(
  adapter: Adapter,
  userId: string,
  action: "send" | "verify",
) {
  const window = Math.floor(Date.now() / CODE_EXPIRES_MS);
  for (const slot of CODE_SLOTS) {
    if (
      await adapter.reserveVerificationValue({
        identifier: `deletion-${action}-${userId}-${window}-${slot}`,
        value: userId,
        expiresAt: new Date((window + 1) * CODE_EXPIRES_MS),
      })
    )
      return;
  }
  throw new APIError("TOO_MANY_REQUESTS", {
    message: "Too many attempts. Try again later.",
    code: "TOO_MANY_REQUESTS",
  });
}

const hashCode = (code: string) => createHash("sha256").update(code).digest("hex");

function sameHash(stored: string, candidate: string): boolean {
  const left = Buffer.from(stored, "hex");
  const right = Buffer.from(candidate, "hex");
  return secretEquals(right, left);
}

const expiredCode = () =>
  new APIError("BAD_REQUEST", { message: "Request a new code", code: "OTP_EXPIRED" });

export async function issueSessionCode(adapter: Adapter, key: string, userId: string) {
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  await adapter.deleteVerificationByIdentifier(key);
  await adapter.createVerificationValue({
    identifier: key,
    value: `${userId}:${hashCode(code)}:0`,
    expiresAt: new Date(Date.now() + CODE_EXPIRES_MS),
  });
  return code;
}
export async function verifySessionCode(
  adapter: Adapter,
  key: string,
  expectedUser: string,
  code: string,
) {
  if (!code) throw expiredCode();
  // Consuming first makes each stored code single use, even under concurrent guesses.
  const stored = await adapter.consumeVerificationValue(key);
  const [userId, codeHash, attempts] = stored?.value.split(":") ?? [];
  if (!stored || stored.expiresAt.getTime() <= Date.now() || userId !== expectedUser)
    throw expiredCode();
  if (!sameHash(codeHash ?? "", hashCode(code))) {
    const next = Number(attempts) + 1;
    if (next >= CODE_SLOTS.length) {
      throw new APIError("BAD_REQUEST", {
        message: "Request a new code",
        code: "TOO_MANY_ATTEMPTS",
      });
    }
    await adapter.createVerificationValue({
      identifier: key,
      value: `${userId}:${codeHash}:${next}`,
      expiresAt: stored.expiresAt,
    });
    throw new APIError("BAD_REQUEST", { message: "Invalid code", code: "INVALID_OTP" });
  }
}
