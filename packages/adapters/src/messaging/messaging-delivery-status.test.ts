import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  applyMessagingOutboundStatus,
  consumeEarlyDeliveryReceipt,
  mergeDeliveryStatus,
  normalizeDeliveryStatus,
  pruneStaleDeliveryReceipts,
} from "./messaging-delivery-status.js";

type OutboundRow = {
  id: string;
  provider: string | null;
  identityId: string | null;
  threadId: string | null;
  providerHandle: string | null;
  status: string;
  deliveryStatus: string | null;
  deliveryTransport: string | null;
  deliveryErrorCode: string | null;
  deliveredAt: Date | null;
};

type ReceiptRow = {
  id: string;
  provider: string;
  handle: string;
  status: string;
  transport: string | null;
  errorCode: string | null;
  occurredAt: Date;
  updatedAt: Date;
};

function createFakePrisma(
  seed: {
    outbound?: OutboundRow[];
    identities?: Array<{ id: string; provider: string }>;
    receipts?: ReceiptRow[];
  } = {},
) {
  const outbound = [...(seed.outbound ?? [])];
  const identities = [...(seed.identities ?? [])];
  const receipts = [...(seed.receipts ?? [])];

  const tx = {
    messagingOutbound: {
      findMany: vi.fn(async ({ where }: { where: { providerHandle: string } }) =>
        outbound
          .filter((row) => row.providerHandle === where.providerHandle)
          .map((row) => ({ ...row })),
      ),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Partial<OutboundRow> }) => {
          const row = outbound.find((candidate) => candidate.id === where.id)!;
          Object.assign(row, data);
          return { ...row };
        },
      ),
    },
    messagingIdentity: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        identities.filter((identity) => where.id.in.includes(identity.id)),
      ),
    },
    messagingDeliveryReceipt: {
      findUnique: vi.fn(
        async ({ where }: { where: { provider_handle: { provider: string; handle: string } } }) => {
          const found = receipts.find(
            (r) =>
              r.provider === where.provider_handle.provider &&
              r.handle === where.provider_handle.handle,
          );
          return found ? { ...found } : null;
        },
      ),
      create: vi.fn(async ({ data }: { data: Omit<ReceiptRow, "id" | "updatedAt"> }) => {
        const row: ReceiptRow = {
          id: `rcpt-${receipts.length + 1}`,
          updatedAt: new Date(),
          ...data,
        };
        receipts.push(row);
        return { ...row };
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Partial<ReceiptRow> }) => {
          const row = receipts.find((candidate) => candidate.id === where.id)!;
          Object.assign(row, data, { updatedAt: new Date() });
          return { ...row };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const index = receipts.findIndex((candidate) => candidate.id === where.id);
        if (index >= 0) receipts.splice(index, 1);
      }),
      deleteMany: vi.fn(async ({ where }: { where: { updatedAt: { lt: Date } } }) => {
        const kept = receipts.filter((row) => row.updatedAt >= where.updatedAt.lt);
        const count = receipts.length - kept.length;
        receipts.splice(0, Infinity, ...kept);
        return { count };
      }),
    },
  };

  const prisma = {
    ...tx,
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaClient;

  return { prisma, tx, outbound, receipts };
}

describe("delivery status transitions", () => {
  it("normalizes provider status tokens and ignores unknown values", () => {
    expect(normalizeDeliveryStatus("sent")).toBe("sent");
    expect(normalizeDeliveryStatus("DELIVERED")).toBe("delivered");
    expect(normalizeDeliveryStatus("read")).toBe("read");
    expect(normalizeDeliveryStatus("ERROR")).toBe("failed");
    expect(normalizeDeliveryStatus("DECLINED")).toBe("failed");
    expect(normalizeDeliveryStatus("FAILED")).toBe("failed");
    expect(normalizeDeliveryStatus("QUEUED")).toBeNull();
  });

  it("merges delivery states monotonically and keeps failures terminal over delayed sent", () => {
    expect(mergeDeliveryStatus("accepted", "sent")).toBe("sent");
    expect(mergeDeliveryStatus("sent", "delivered")).toBe("delivered");
    expect(mergeDeliveryStatus("delivered", "read")).toBe("read");
    // Out-of-order callbacks never downgrade.
    expect(mergeDeliveryStatus("delivered", "sent")).toBe("delivered");
    expect(mergeDeliveryStatus("delivered", "failed")).toBe("delivered");
    expect(mergeDeliveryStatus("read", "delivered")).toBe("read");
    expect(mergeDeliveryStatus("read", "failed")).toBe("read");
    // Failure overrides accepted/sent and cannot be undone by delayed sent.
    expect(mergeDeliveryStatus("accepted", "failed")).toBe("failed");
    expect(mergeDeliveryStatus("failed", "sent")).toBe("failed");
  });
});

describe("provider-scoped receipt correlation and early callbacks", () => {
  it("scopes delivery status updates to the matching provider when handles collide", async () => {
    const db = createFakePrisma({
      outbound: [
        {
          id: "out-linq",
          provider: "linq",
          identityId: "id-linq",
          threadId: null,
          providerHandle: "shared-handle",
          status: "sent",
          deliveryStatus: "accepted",
          deliveryTransport: null,
          deliveryErrorCode: null,
          deliveredAt: null,
        },
        {
          id: "out-sendblue",
          provider: "sendblue",
          identityId: "id-sb",
          threadId: null,
          providerHandle: "shared-handle",
          status: "sent",
          deliveryStatus: "accepted",
          deliveryTransport: null,
          deliveryErrorCode: null,
          deliveredAt: null,
        },
      ],
    });

    await applyMessagingOutboundStatus(db.prisma, {
      type: "status",
      provider: "linq",
      handle: "shared-handle",
      status: "FAILED",
      transport: "SMS",
      errorCode: "4005",
    });

    expect(db.outbound[0]).toMatchObject({
      status: "failed",
      deliveryStatus: "failed",
      deliveryTransport: "SMS",
      deliveryErrorCode: "4005",
    });
    expect(db.outbound[1]).toMatchObject({
      status: "sent",
      deliveryStatus: "accepted",
      deliveryTransport: null,
      deliveryErrorCode: null,
    });
  });

  it("buffers callbacks that arrive before providerHandle is stored and reconciles them on finish", async () => {
    const db = createFakePrisma();

    // Delivered arrives first, then an out-of-order sent arrives — both before finish().
    await applyMessagingOutboundStatus(db.prisma, {
      type: "status",
      provider: "linq",
      handle: "msg-early-1",
      status: "DELIVERED",
      transport: "iMessage",
    });
    await applyMessagingOutboundStatus(db.prisma, {
      type: "status",
      provider: "linq",
      handle: "msg-early-1",
      status: "SENT",
      transport: "SMS",
    });

    expect(db.receipts).toHaveLength(1);
    expect(db.receipts[0]).toMatchObject({
      provider: "linq",
      handle: "msg-early-1",
      status: "delivered",
      transport: "iMessage",
    });

    const merged = await consumeEarlyDeliveryReceipt(
      db.tx as unknown as Parameters<typeof consumeEarlyDeliveryReceipt>[0],
      { provider: "linq", handle: "msg-early-1" },
    );

    expect(merged).toMatchObject({
      status: "sent",
      deliveryStatus: "delivered",
      deliveryTransport: "iMessage",
      deliveryErrorCode: null,
    });
    expect(merged.deliveredAt).toBeInstanceOf(Date);
    expect(db.receipts).toHaveLength(0);
  });

  it("reconciles an early failure receipt so finish records status=failed immediately", async () => {
    const db = createFakePrisma();

    await applyMessagingOutboundStatus(db.prisma, {
      type: "status",
      provider: "linq-whatsapp",
      handle: "wa-msg-1",
      status: "FAILED",
      errorCode: "recipient_country_restricted",
    });

    const merged = await consumeEarlyDeliveryReceipt(
      db.tx as unknown as Parameters<typeof consumeEarlyDeliveryReceipt>[0],
      { provider: "linq-whatsapp", handle: "wa-msg-1" },
    );

    expect(merged).toEqual({
      status: "failed",
      deliveryStatus: "failed",
      deliveryTransport: null,
      deliveryErrorCode: "recipient_country_restricted",
      deliveredAt: null,
    });
  });

  it("prunes orphaned early receipts older than 24 hours", async () => {
    const now = new Date("2026-12-08T12:00:00.000Z");
    const db = createFakePrisma({
      receipts: [
        {
          id: "old",
          provider: "linq",
          handle: "h-old",
          status: "delivered",
          transport: null,
          errorCode: null,
          occurredAt: new Date("2026-12-07T10:00:00.000Z"),
          updatedAt: new Date("2026-12-07T10:00:00.000Z"),
        },
        {
          id: "fresh",
          provider: "linq",
          handle: "h-fresh",
          status: "delivered",
          transport: null,
          errorCode: null,
          occurredAt: new Date("2026-12-08T11:30:00.000Z"),
          updatedAt: new Date("2026-12-08T11:30:00.000Z"),
        },
      ],
    });

    await pruneStaleDeliveryReceipts(db.prisma, now);
    expect(db.receipts.map((r) => r.id)).toEqual(["fresh"]);
  });
});
