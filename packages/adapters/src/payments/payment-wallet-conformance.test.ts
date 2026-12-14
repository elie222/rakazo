import type {
  AdapterContext,
  PaymentWalletCredential,
  PaymentWalletProvider,
  PurchaseRequest,
} from "@autobots/adapter-kit";
import { PaymentWalletDisconnected, PaymentWalletRequestRejected } from "@autobots/adapter-kit";
import { Challenge, Credential } from "mppx";
import { describe, expect, it } from "vitest";
import { EmulatorPaymentWalletProvider } from "./payment-wallet-emulator.js";

const ctx: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "test-space",
  userId: "test-user",
  signal: new AbortController().signal,
};

const reason =
  "Buy one ticket for the community theater show on Friday evening, as requested in chat by the owner.";

function purchase(overrides: Partial<PurchaseRequest> = {}): PurchaseRequest {
  return {
    credential: {
      kind: "card",
      merchantName: "Example Theater",
      merchantUrl: "https://tickets.example.com/checkout",
    },
    amount: 2500,
    currency: "usd",
    reason,
    idempotencyKey: "op-1",
    ...overrides,
  };
}

async function connect(provider: PaymentWalletProvider): Promise<PaymentWalletCredential> {
  const start = await provider.beginConnect({ clientName: "Autobots" }, ctx);
  expect(start.verificationUrl).toMatch(/^https:\/\//);
  expect(start.userCode).toBeTruthy();
  expect(start.expiresAt.getTime()).toBeGreaterThan(Date.now());
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await provider.pollConnect(start.state, ctx);
    if (result.status === "connected") return result.credential;
    expect(result.status).toBe("pending");
  }
  throw new Error("Sign-in never completed.");
}

const suites: [string, () => PaymentWalletProvider][] = [
  ["emulator", () => new EmulatorPaymentWalletProvider()],
];

/** Reads until the owner's decision lands; a provider may take one extra read. */
async function settle(
  provider: PaymentWalletProvider,
  credential: PaymentWalletCredential,
  id: string,
) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snapshot = await provider.getPurchase(credential, id, ctx);
    if (snapshot.status !== "pending_approval") return snapshot;
  }
  throw new Error("Purchase never settled.");
}

const realm = "api.example.test";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function paymentRequired(amount = "500", id = "challenge-1") {
  return [
    `Payment id="tempo-1", realm="${realm}", method="tempo", intent="charge", request="${encode({ amount, currency: "0x01", recipient: "0x02" })}"`,
    Challenge.serialize({
      id,
      realm,
      method: "stripe",
      intent: "charge",
      request: { amount, currency: "usd", methodDetails: { networkId: "net_fake_seller" } },
    }),
  ].join(", ");
}

/** A paid API that takes a credential only for the challenge it issued last. */
function fakePaidApi() {
  let issued = 0;
  let amount = "500";
  const paid: string[] = [];
  return {
    paid,
    raise: (next: string) => {
      amount = next;
    },
    challenge: () => paymentRequired(amount, `challenge-${++issued}`),
    accept(authorization: string) {
      const credential = Credential.deserialize<{ spt: string }>(authorization);
      if (credential.challenge.id !== `challenge-${issued}`) return false;
      paid.push(credential.payload.spt);
      return true;
    },
  };
}

for (const [name, create] of suites) {
  describe(`payment wallet conformance: ${name}`, () => {
    it("connects, refreshes, and keeps working with the refreshed credential", async () => {
      const provider = create();
      const credential = await connect(provider);
      expect(credential.secret).toBeTruthy();
      expect(credential.refreshAt!.getTime()).toBeGreaterThan(Date.now());
      const refreshed = await provider.refresh(credential, ctx);
      expect(refreshed.secret).not.toBe(credential.secret);
      const created = await provider.createPurchase(refreshed, purchase(), ctx);
      expect(created.status).toBe("pending_approval");
    });

    it("waits for approval, then shows a card summary without the number", async () => {
      const provider = create();
      const credential = await connect(provider);
      const created = await provider.createPurchase(credential, purchase(), ctx);
      expect(created).toMatchObject({ status: "pending_approval" });
      expect(created.approvalUrl).toMatch(/^https:\/\//);
      expect(created.card).toBeUndefined();
      await expect(provider.revealCard(credential, created.id, ctx)).rejects.toBeInstanceOf(
        PaymentWalletRequestRejected,
      );

      const replay = await provider.createPurchase(credential, purchase(), ctx);
      expect(replay.id).toBe(created.id);

      const approved = await settle(provider, credential, created.id);
      expect(approved.status).toBe("approved");
      expect(approved.card).toMatchObject({ brand: "visa", last4: "4242", expMonth: 12 });
      expect(approved.card?.billingAddress).toMatchObject({ name: "Test User", country: "US" });
      expect(JSON.stringify(approved)).not.toContain("4242424242424242");
      expect(JSON.stringify(approved)).not.toContain('"123"');

      expect(await provider.revealCard(credential, created.id, ctx)).toEqual({
        number: "4242424242424242",
        cvc: "123",
      });
    });

    it("reports a denied purchase and refuses its card", async () => {
      const provider = create();
      const credential = await connect(provider);
      const created = await provider.createPurchase(
        credential,
        purchase({ amount: 500_000, idempotencyKey: "op-big" }),
        ctx,
      );
      const denied = await settle(provider, credential, created.id);
      expect(denied.status).toBe("denied");
      expect(denied.card).toBeUndefined();
      await expect(provider.revealCard(credential, created.id, ctx)).rejects.toBeInstanceOf(
        PaymentWalletRequestRejected,
      );
    });

    it("treats a revoked credential as disconnected", async () => {
      const provider = create();
      const credential = await connect(provider);
      const created = await provider.createPurchase(credential, purchase(), ctx);
      await provider.disconnect(credential, ctx);
      await expect(provider.getPurchase(credential, created.id, ctx)).rejects.toBeInstanceOf(
        PaymentWalletDisconnected,
      );
      await expect(provider.createPurchase(credential, purchase(), ctx)).rejects.toBeInstanceOf(
        PaymentWalletDisconnected,
      );
      await expect(provider.refresh(credential, ctx)).rejects.toBeInstanceOf(
        PaymentWalletDisconnected,
      );
    });

    it("hands over a pay token only once approved, and no card", async () => {
      const provider = create();
      const credential = await connect(provider);
      const created = await provider.createPurchase(
        credential,
        purchase({
          credential: { kind: "pay_token", merchantAccountId: "acct_fake123" },
          idempotencyKey: "op-pay-token",
        }),
        ctx,
      );
      expect(created.status).toBe("pending_approval");
      await expect(provider.revealPayToken(credential, created.id, ctx)).rejects.toBeInstanceOf(
        PaymentWalletRequestRejected,
      );
      const approved = await settle(provider, credential, created.id);
      expect(approved.status).toBe("approved");
      expect(approved.card).toBeUndefined();
      const token = await provider.revealPayToken(credential, created.id, ctx);
      expect(token).toMatch(/\S{8,}/);
      expect(JSON.stringify(approved)).not.toContain(token);
      await expect(provider.revealCard(credential, created.id, ctx)).rejects.toBeInstanceOf(
        PaymentWalletRequestRejected,
      );
    });

    it("pays the Stripe challenge of a 402 response after approval", async () => {
      const provider = create();
      const credential = await connect(provider);
      const api = fakePaidApi();
      const read = await provider.readHttpPaymentChallenge(api.challenge());
      expect(read).toMatchObject({ amount: 500, currency: "usd" });
      expect(
        await provider.readHttpPaymentChallenge(paymentRequired().split(", Payment ")[0]!),
      ).toBeNull();
      await expect(
        provider.createPurchase(
          credential,
          purchase({
            credential: { kind: "http_payment", challenge: read!.challenge },
            amount: 600,
            idempotencyKey: "op-http-wrong",
          }),
          ctx,
        ),
      ).rejects.toBeInstanceOf(PaymentWalletRequestRejected);
      const created = await provider.createPurchase(
        credential,
        purchase({
          credential: { kind: "http_payment", challenge: read!.challenge },
          amount: 500,
          idempotencyKey: "op-http",
        }),
        ctx,
      );
      await expect(
        provider.authorizeHttpPayment(
          credential,
          created.id,
          read!.challenge,
          api.challenge(),
          ctx,
        ),
      ).rejects.toBeInstanceOf(PaymentWalletRequestRejected);
      expect((await settle(provider, credential, created.id)).status).toBe("approved");

      const payment = await provider.authorizeHttpPayment(
        credential,
        created.id,
        read!.challenge,
        api.challenge(),
        ctx,
      );
      expect(Object.keys(payment.headers)).toEqual(["authorization"]);
      expect(api.accept(payment.headers.authorization!)).toBe(true);
      expect(api.paid).toEqual(payment.secrets);

      api.raise("900");
      await expect(
        provider.authorizeHttpPayment(
          credential,
          created.id,
          read!.challenge,
          api.challenge(),
          ctx,
        ),
      ).rejects.toBeInstanceOf(PaymentWalletRequestRejected);
    });

    it("honors abort", async () => {
      const provider = create();
      const credential = await connect(provider);
      await expect(
        provider.createPurchase(credential, purchase(), { ...ctx, signal: AbortSignal.abort() }),
      ).rejects.toThrow();
    });
  });
}
