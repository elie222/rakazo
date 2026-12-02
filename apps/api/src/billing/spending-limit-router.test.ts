import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { appHandler } from "../router-test-support.js";

// Offline boundary: fake tables drive the real router handlers and spending ledger.

const actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: false,
} satisfies Actor;

const paid = {
  id: "payment-1",
  site: "shop.example.test",
  amount: 1_250,
  currency: "usd",
  botId: "bot-1",
  createdAt: new Date("2026-11-05T09:30:00Z"),
};

function spendingDeps({ card = false, payments = [] as Array<typeof paid> } = {}) {
  let limit: Record<string, unknown> | null = null;
  // The fake runs a transaction on itself.
  let self: unknown;
  const prisma = {
    spendingLimit: {
      findUnique: vi.fn(async () => limit),
      upsert: vi.fn(async ({ create, update }: { create: object; update: object }) => {
        limit = limit
          ? { ...limit, ...update }
          : { ...create, startsAt: new Date(), updatedAt: new Date() };
        return limit;
      }),
      deleteMany: vi.fn(async () => {
        const count = limit ? 1 : 0;
        limit = null;
        return { count };
      }),
    },
    payment: {
      aggregate: vi.fn(async () => ({ _sum: { amount: 1_250 } })),
      findFirst: vi.fn(async () => payments[0] ?? null),
      findMany: vi.fn(async () => payments),
    },
    bot: { findMany: vi.fn(async () => [{ id: "bot-1", name: "Shopper" }]) },
    user: {
      findUnique: vi.fn(async () => ({
        timezone: "Europe/London",
        paymentPasskeySince: null as Date | null,
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    externalEffect: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === "effect-1" ? { id: "effect-1" } : null,
      ),
    },
    vaultCredential: { findFirst: vi.fn(async () => (card ? { id: "card" } : null)) },
    paymentWallet: { findFirst: vi.fn(async () => null) },
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(self)),
  };
  self = prisma;
  const auth = {
    paymentPasskeyOptions: vi.fn(async (_userId: string, purpose: string) => ({
      challenge: `challenge-${purpose}`,
    })),
    verifyPaymentPasskey: vi.fn(async (_userId: string, purpose: string) => purpose === verified),
  };
  let verified = "";
  const deps = {
    prisma: prisma as unknown as PrismaClient,
    auth,
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      webOrigin: "http://127.0.0.1:5173",
      screenProxySecret: "fake-test-secret",
      sandboxProvider: "fake",
    },
    dataDir: "/tmp/rakazo-router-test",
  } as unknown as RouterDeps;
  const handler = appHandler(deps);
  async function call(path: string, json: unknown = {}) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path.includes("/") ? path : `spendingLimit/${path}`}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    if (!response) throw new Error("Procedure did not match");
    return { status: response.status, body: (await response.json()) as { json: unknown } };
  }
  return {
    prisma,
    auth,
    call,
    verify: (purpose: string) => {
      verified = purpose;
    },
  };
}

describe("spendingLimit routes", () => {
  it("hides the setting until the user can pay", async () => {
    expect((await spendingDeps().call("get")).body.json).toEqual({
      limit: null,
      spent: 0,
      shown: false,
      passkey: false,
    });
    expect((await spendingDeps({ card: true }).call("get")).body.json).toEqual({
      limit: null,
      spent: 0,
      shown: true,
      passkey: false,
    });
  });

  it("shows the setting once a bot has paid, and lists the user's payments", async () => {
    const { call, prisma } = spendingDeps({
      payments: [paid, { ...paid, id: "payment-2", botId: "gone" }],
    });
    expect((await call("get")).body.json).toMatchObject({ shown: true });
    expect((await call("payments")).body.json).toEqual([
      {
        id: "payment-1",
        site: "shop.example.test",
        amount: 1_250,
        currency: "usd",
        botName: "Shopper",
        createdAt: "2026-11-05T09:30:00.000Z",
      },
      expect.objectContaining({ id: "payment-2", botName: null }),
    ]);
    expect(prisma.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-1", releasedAt: null } }),
    );
  });

  it("sets, reads and removes the user's own limit", async () => {
    const { call, prisma } = spendingDeps();
    const limit = { amount: 20_000, currency: "usd", period: "month" };
    expect((await call("set", { limit })).body.json).toEqual({
      limit,
      spent: 1_250,
      shown: true,
      passkey: false,
    });
    expect(prisma.spendingLimit.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-1" } }),
    );
    expect((await call("set", { limit: null })).body.json).toEqual({
      limit: null,
      spent: 0,
      shown: false,
      passkey: false,
    });
  });

  it.each([
    { amount: 0, currency: "usd", period: "month" },
    { amount: 1.5, currency: "usd", period: "month" },
    { amount: 100, currency: "jpy", period: "month" },
    { amount: 100, currency: "usd", period: "year" },
  ])("refuses %j", async (limit) => {
    const { call, prisma } = spendingDeps();
    expect((await call("set", { limit })).status).toBe(400);
    expect(prisma.spendingLimit.upsert).not.toHaveBeenCalled();
  });
});

describe("paymentPasskey routes", () => {
  const assertion = {
    id: "cred-1",
    rawId: "cred-1",
    type: "public-key",
    response: { clientDataJSON: "e30", authenticatorData: "", signature: "" },
    clientExtensionResults: {},
  };

  it("asks for a passkey for one of the user's waiting cards, or for one change", async () => {
    const { call, auth, prisma } = spendingDeps();
    const since = new Date("2026-02-01T00:00:00Z");
    prisma.user.findUnique.mockResolvedValue({ timezone: "UTC", paymentPasskeySince: since });
    expect((await call("paymentPasskey/options", { approvalId: "effect-1" })).body.json).toEqual({
      challenge: "challenge-approval:effect-1",
    });
    expect(prisma.externalEffect.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "effect-1",
          spaceId: "space-1",
          status: "intended",
          run: { userId: "user-1" },
        },
      }),
    );
    // Only passkeys the user had when they turned it on may answer.
    expect(auth.paymentPasskeyOptions).toHaveBeenLastCalledWith(
      "user-1",
      "approval:effect-1",
      since,
    );
    expect((await call("paymentPasskey/options", { approvalId: "effect-2" })).status).toBe(404);
    expect((await call("paymentPasskey/options", { on: false })).body.json).toEqual({
      challenge: "challenge-setting:off",
    });
    expect(auth.paymentPasskeyOptions).toHaveBeenLastCalledWith("user-1", "setting:off", since);
    // Every passkey is newer than the setting: adding another would not help.
    auth.paymentPasskeyOptions.mockResolvedValueOnce(null as never);
    expect((await call("paymentPasskey/options", { on: false })).body.json).toMatchObject({
      code: "NO_TRUSTED_PASSKEY",
    });
    auth.paymentPasskeyOptions.mockResolvedValueOnce(null as never);
    expect((await call("paymentPasskey/options", { on: true })).body.json).toMatchObject({
      code: "NO_PASSKEY",
    });
    expect(auth.paymentPasskeyOptions).toHaveBeenLastCalledWith("user-1", "setting:on", null);
  });

  it("changes the setting only with a passkey checked for that change", async () => {
    const { call, prisma, verify } = spendingDeps();
    verify("setting:on");
    expect((await call("paymentPasskey/set", { on: false, passkey: assertion })).status).toBe(403);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect((await call("paymentPasskey/set", { on: true, passkey: assertion })).status).toBe(200);
    // Turning it on again keeps when it started.
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: "user-1", paymentPasskeySince: null },
      data: { paymentPasskeySince: expect.any(Date) },
    });
  });

  it("turns the setting off only if it still has the cutoff the passkey was checked against", async () => {
    const { call, prisma, verify } = spendingDeps();
    const since = new Date("2026-02-01T00:00:00Z");
    prisma.user.findUnique.mockResolvedValue({ timezone: "UTC", paymentPasskeySince: since });
    verify("setting:off");
    expect((await call("paymentPasskey/set", { on: false, passkey: assertion })).status).toBe(200);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: "user-1", paymentPasskeySince: since },
      data: { paymentPasskeySince: null },
    });
  });
});
