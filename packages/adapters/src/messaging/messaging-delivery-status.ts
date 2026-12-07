import type { MessagingOutboundStatus } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { isUniqueViolation } from "@rakazo/db";

/**
 * Distinct delivery lifecycle states stored separately from outbox queue status:
 * `accepted` marks the vendor's HTTP acceptance; `sent` / `delivered` / `read` / `failed`
 * come from signed provider callbacks.
 */
type MessagingDeliveryState = "accepted" | "sent" | "delivered" | "read" | "failed";

const PROGRESS_RANK: Readonly<Record<Exclude<MessagingDeliveryState, "failed">, number>> = {
  accepted: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

const RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Normalizes a provider status token onto the delivery lifecycle; unknown tokens return null. */
export function normalizeDeliveryStatus(
  status: string,
): Exclude<MessagingDeliveryState, "accepted"> | null {
  const upper = status.trim().toUpperCase();
  if (upper === "ERROR" || upper === "DECLINED" || upper === "FAILED") return "failed";
  if (upper === "SENT") return "sent";
  if (upper === "DELIVERED") return "delivered";
  if (upper === "READ") return "read";
  return null;
}

/**
 * Monotonic merge so out-of-order or duplicate callbacks never downgrade a newer delivery state.
 * `failed` is terminal once observed (except after handset `read`), so a delayed `sent` cannot
 * mask a delivery failure.
 */
export function mergeDeliveryStatus(
  current: string | null | undefined,
  incoming: MessagingDeliveryState,
): MessagingDeliveryState {
  if (!current || !isDeliveryState(current)) return incoming;
  if (current === incoming) return current;
  if (current === "failed") return "failed";
  if (incoming === "failed") return current === "read" ? "read" : "failed";
  return PROGRESS_RANK[incoming] >= PROGRESS_RANK[current] ? incoming : current;
}

function isDeliveryState(value: string): value is MessagingDeliveryState {
  return (
    value === "accepted" ||
    value === "sent" ||
    value === "delivered" ||
    value === "read" ||
    value === "failed"
  );
}

/** Outbound row status corresponding to a delivery state (`failed` fails the outbox row). */
function outboxStatusForDelivery(state: MessagingDeliveryState): "sent" | "failed" {
  return state === "failed" ? "failed" : "sent";
}

function deliveredTimestamp(
  existing: Date | null | undefined,
  state: MessagingDeliveryState,
  now: Date,
): Date | null {
  if (existing) return existing;
  return state === "delivered" || state === "read" ? now : null;
}

/**
 * Applies a signed provider delivery-status callback, scoped to `event.provider` and `event.handle`.
 * If the callback arrives before the send response commits `providerHandle`, it is buffered in
 * `messaging_delivery_receipts` and reconciled when `finish()` records the handle.
 */
export async function applyMessagingOutboundStatus(
  prisma: PrismaClient,
  event: MessagingOutboundStatus,
): Promise<void> {
  const incoming = normalizeDeliveryStatus(event.status);
  if (!incoming || !event.provider || !event.handle) return;
  const now = new Date();
  const apply = () =>
    prisma.$transaction(async (tx) => {
      const rows = await findProviderOutboundRows(tx, event.provider, event.handle);
      if (rows.length > 0) {
        for (const row of rows) {
          const nextDelivery = mergeDeliveryStatus(row.deliveryStatus, incoming);
          const nextStatus = outboxStatusForDelivery(nextDelivery);
          await tx.messagingOutbound.update({
            where: { id: row.id },
            data: {
              provider: row.provider ?? event.provider,
              status: nextStatus,
              deliveryStatus: nextDelivery,
              ...(event.transport ? { deliveryTransport: event.transport } : {}),
              ...(nextDelivery === "failed" && event.errorCode
                ? { deliveryErrorCode: event.errorCode }
                : {}),
              deliveredAt: deliveredTimestamp(row.deliveredAt, nextDelivery, now),
            },
          });
        }
        return;
      }
      const existing = await tx.messagingDeliveryReceipt.findUnique({
        where: { provider_handle: { provider: event.provider, handle: event.handle } },
      });
      if (existing) {
        const merged = mergeDeliveryStatus(existing.status, incoming);
        await tx.messagingDeliveryReceipt.update({
          where: { id: existing.id },
          data: {
            status: merged,
            ...(event.transport ? { transport: event.transport } : {}),
            ...(merged === "failed" && event.errorCode ? { errorCode: event.errorCode } : {}),
            occurredAt: deliveredTimestamp(existing.occurredAt, merged, now) ?? existing.occurredAt,
          },
        });
        return;
      }
      await tx.messagingDeliveryReceipt.create({
        data: {
          provider: event.provider,
          handle: event.handle,
          status: incoming,
          transport: event.transport ?? null,
          errorCode: incoming === "failed" ? (event.errorCode ?? null) : null,
          occurredAt: now,
        },
      });
    });
  try {
    await apply();
  } catch (error) {
    // Two early webhooks for the same handle raced on create; retry once to merge monotonically.
    if (!isUniqueViolation(error)) throw error;
    await apply();
  }
}

/**
 * Reconciles a send's API acceptance with any early signed receipt that arrived before `finish()`
 * persisted `providerHandle`. Runs inside `finish()`'s transaction.
 */
export async function consumeEarlyDeliveryReceipt(
  tx: Prisma.TransactionClient,
  input: { provider: string; handle: string; transport?: string | null },
): Promise<{
  status: "sent" | "failed";
  deliveryStatus: MessagingDeliveryState;
  deliveryTransport: string | null;
  deliveryErrorCode: string | null;
  deliveredAt: Date | null;
}> {
  const receipt = input.handle
    ? await tx.messagingDeliveryReceipt.findUnique({
        where: { provider_handle: { provider: input.provider, handle: input.handle } },
      })
    : null;
  if (!receipt) {
    return {
      status: "sent",
      deliveryStatus: "accepted",
      deliveryTransport: input.transport ?? null,
      deliveryErrorCode: null,
      deliveredAt: null,
    };
  }
  await tx.messagingDeliveryReceipt.delete({ where: { id: receipt.id } });
  const normalized = normalizeDeliveryStatus(receipt.status);
  const deliveryStatus = normalized ? mergeDeliveryStatus("accepted", normalized) : "accepted";
  return {
    status: outboxStatusForDelivery(deliveryStatus),
    deliveryStatus,
    deliveryTransport: receipt.transport ?? input.transport ?? null,
    deliveryErrorCode: deliveryStatus === "failed" ? receipt.errorCode : null,
    deliveredAt:
      deliveryStatus === "delivered" || deliveryStatus === "read" ? receipt.occurredAt : null,
  };
}

/** Deletes orphaned early receipts whose sends never matched within the retention window. */
export async function pruneStaleDeliveryReceipts(
  prisma: PrismaClient,
  now = new Date(),
): Promise<void> {
  const cutoff = new Date(now.getTime() - RECEIPT_RETENTION_MS);
  await prisma.messagingDeliveryReceipt.deleteMany({
    where: { updatedAt: { lt: cutoff } },
  });
}

async function findProviderOutboundRows(
  tx: Prisma.TransactionClient,
  provider: string,
  handle: string,
) {
  const candidates = await tx.messagingOutbound.findMany({
    where: { providerHandle: handle },
    select: {
      id: true,
      provider: true,
      identityId: true,
      threadId: true,
      status: true,
      deliveryStatus: true,
      deliveredAt: true,
    },
  });
  if (candidates.length === 0) return [];
  const legacyIdentityIds = candidates
    .filter((row) => row.provider === null && row.identityId !== null)
    .map((row) => row.identityId!);
  const identities = legacyIdentityIds.length
    ? new Map(
        (
          await tx.messagingIdentity.findMany({
            where: { id: { in: legacyIdentityIds } },
            select: { id: true, provider: true },
          })
        ).map((identity) => [identity.id, identity.provider]),
      )
    : new Map<string, string>();
  return candidates.filter((row) => {
    if (row.provider !== null) return row.provider === provider;
    if (row.identityId) return identities.get(row.identityId) === provider;
    if (row.threadId) {
      return row.threadId.startsWith(`${provider}:`) || row.threadId.startsWith(`${provider}~`);
    }
    return false;
  });
}
