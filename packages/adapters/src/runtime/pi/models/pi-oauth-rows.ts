import type { PrismaClient } from "@rakazo/db";
import { runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { agentCli } from "../../../cli-models/agent-clis.js";
import { logModelSignIn } from "./model-sign-in-log.js";
import type { PiOAuthEnd, PiOAuthPending } from "./pi-oauth-ended.js";
import { PENDING_SIGN_IN_COLUMNS, pendingSignInOfRow, SIGN_IN_EXPIRED } from "./pi-oauth-ended.js";

type SignInRows = Pick<PrismaClient, "modelOAuthSession">;
export type RowRef = { id: string; userId: string; spaceId: string };

/** A sign-in whose process stops renewing this long is reported as interrupted. */
const SIGN_IN_LEASE_MS = 30_000;
/** How long a sign-in that hands back a code stays open, on any API process. */
export const PASTED_CODE_TTL_SECONDS = 15 * 60;

export const SIGN_IN_INTERRUPTED = "Sign-in was interrupted. Start sign-in again.";

/** Keep the measured attempt on failure until the reader consumes the stored outcome. */
export async function readSignInOutcome(prisma: SignInRows, ref: RowRef) {
  const row = await readSignInRow(prisma, ref);
  if (!row) return undefined;
  const { provider } = row;
  if (row.status === "connected")
    return { status: "connected", provider, result: row.result } as const;
  if (
    row.status !== "failed" &&
    (row.leaseExpiresAt
      ? agentCli(provider)?.signInOwner || row.leaseExpiresAt.getTime() >= Date.now()
      : row.createdAt >= pastedCodeCutoff())
  )
    return {
      status: "pending",
      savingCli: row.status === "saving" && !!agentCli(provider)?.signInOwner,
    } as const;
  const error =
    row.status === "failed"
      ? (row.error ?? "Subscription sign-in failed.")
      : row.leaseExpiresAt
        ? SIGN_IN_INTERRUPTED
        : SIGN_IN_EXPIRED;
  const measure =
    !row.leftAt && row.connectNumber
      ? { attempt: row.connectNumber, surface: row.surface ?? undefined }
      : undefined;
  return { status: "failed", provider, error, ...(measure && { measure }) } as const;
}

export function rowOf(ref: RowRef) {
  return { id: ref.id, userId: ref.userId, spaceId: ref.spaceId };
}

export function activeRow(ref: RowRef & { provider: string }) {
  return agentCli(ref.provider)?.signInOwner
    ? { ...rowOf(ref), leaseExpiresAt: { gt: new Date() } }
    : rowOf(ref);
}

export function unclaimedRow(ref: RowRef) {
  return { ...rowOf(ref), status: "pending", leaseExpiresAt: null };
}

export function leaseEnd(): Date {
  return new Date(Date.now() + SIGN_IN_LEASE_MS);
}

export function pastedCodeCutoff(): Date {
  return new Date(Date.now() - PASTED_CODE_TTL_SECONDS * 1000);
}

/** A new sign-in replaces a pending one for the same connection, or for a new connection. */
export function oauthScopeKey(
  userId: string,
  spaceId: string,
  provider: string,
  credentialId?: string | null,
): string {
  return JSON.stringify([userId, spaceId, provider, credentialId ?? null]);
}

/** How every scope key for one connection ends, whichever member and Space started it. */
export function oauthScopeConnectionSuffix(credentialId: string): string {
  return `,${JSON.stringify(credentialId)}]`;
}

// Begins and disconnect cancellation share one lock per user+provider so a
// mid-flight begin cannot install a session after disconnect retires them.
export function oauthProviderKey(userId: string, provider: string): string {
  return JSON.stringify([userId, provider]);
}

/** Marks a device-code sign-in its app left, on the row the process exchanging with the
 *  provider holds; false when no such row is waiting. Logs the leave when `log` is set. */
export async function markLeft(
  prisma: SignInRows,
  ref: RowRef,
  log: boolean,
  deviceProviders: string[],
): Promise<boolean> {
  const held = {
    ...rowOf(ref),
    provider: { in: deviceProviders },
    status: { in: ["pending", "saving"] },
    ciphertext: null,
    leaseExpiresAt: { gt: new Date() },
  };
  const row = await runAsTenant(ref, async () => {
    const marked = await prisma.modelOAuthSession.updateMany({
      where: held,
      data: { leftAt: new Date() },
    });
    return marked.count === 1
      ? prisma.modelOAuthSession.findFirst({ where: rowOf(ref), select: PENDING_SIGN_IN_COLUMNS })
      : null;
  });
  if (log && row) logModelSignIn({ ...pendingSignInOfRow(row), id: ref.id }, "left");
  return row !== null;
}

/** The sign-in as it ended, marked left when its app left through another process. */
export async function withLeftElsewhere(
  prisma: SignInRows,
  ref: RowRef,
  waiting: PiOAuthPending,
): Promise<PiOAuthPending> {
  try {
    const row = await runAsTenant(ref, () =>
      prisma.modelOAuthSession.findFirst({ where: rowOf(ref), select: { leftAt: true } }),
    );
    return row?.leftAt ? { ...waiting, left: true } : waiting;
  } catch (error) {
    getLogger().error("model sign-in leave not read", error, { "model.sign_in.id": ref.id });
    return waiting;
  }
}

/** A sign-in the app left ends as left, unless the provider refused it or its save failed. */
export function endAfterLeaving(end: PiOAuthEnd): PiOAuthEnd {
  return end.reason === "provider_refused" || end.reason === "save_failed"
    ? end
    : { reason: "left" };
}

async function readSignInRow(prisma: SignInRows, ref: RowRef) {
  const where = rowOf(ref);
  return runAsTenant(ref, async () => {
    const read = () =>
      prisma.modelOAuthSession.findFirst({
        where,
        select: {
          provider: true,
          status: true,
          error: true,
          result: true,
          leaseExpiresAt: true,
          createdAt: true,
          connectNumber: true,
          surface: true,
          leftAt: true,
        },
      });
    const row = await read();
    const now = new Date();
    if (!row?.leaseExpiresAt || row.leaseExpiresAt > now || !agentCli(row.provider)?.signInOwner)
      return row;

    // Serialize interruption with an in-flight profile commit or renewal.
    const failed = {
      status: "failed",
      error: SIGN_IN_INTERRUPTED,
      ciphertext: null,
      leaseExpiresAt: null,
    };
    const interrupted = await prisma.modelOAuthSession.updateMany({
      where: { ...where, status: { in: ["pending", "saving"] }, leaseExpiresAt: { lte: now } },
      data: failed,
    });
    return interrupted.count ? { ...row, ...failed } : read();
  });
}
