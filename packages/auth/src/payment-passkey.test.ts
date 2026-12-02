import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { describe, expect, it } from "vitest";
import { paymentPasskeyOptions, verifyPaymentPasskey } from "./payment-passkey.js";

const relyingParty = { rpID: "chat.example.org", origins: ["https://chat.example.org"] };

function authenticator(credentialID: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
    ]),
  );
  return {
    stored: {
      id: `row-${credentialID}`,
      credentialID,
      publicKey: Buffer.from(cose).toString("base64"),
      counter: 0,
      transports: "internal",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    },
    assert(challenge: string, origin = relyingParty.origins[0]!): AuthenticationResponseJSON {
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: "webauthn.get", challenge, origin }),
      );
      const authenticatorData = Buffer.concat([
        createHash("sha256").update(relyingParty.rpID).digest(),
        // User present and verified.
        Buffer.from([0x05]),
        Buffer.from([0, 0, 0, 1]),
      ]);
      const signature = sign(
        "sha256",
        Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]),
        privateKey,
      );
      return {
        id: credentialID,
        rawId: credentialID,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientDataJSON.toString("base64url"),
          authenticatorData: authenticatorData.toString("base64url"),
          signature: signature.toString("base64url"),
        },
      };
    },
  };
}

function setup() {
  const owner = authenticator("cred-owner");
  const other = authenticator("cred-other");
  const passkeys = [
    { ...owner.stored, userId: "user-1" },
    { ...other.stored, userId: "user-2" },
  ];
  const rows = new Map<string, { value: string; expiresAt: Date }>();
  type Where = { userId: string; credentialID?: string; createdAt?: { lt: Date } };
  const matches = (passkey: (typeof passkeys)[number], where: Where) =>
    passkey.userId === where.userId &&
    (where.credentialID === undefined || passkey.credentialID === where.credentialID) &&
    (where.createdAt === undefined || passkey.createdAt < where.createdAt.lt);
  const prisma = {
    passkey: {
      findMany: async ({ where }: { where: Where }) =>
        passkeys.filter((passkey) => matches(passkey, where)),
      // A copy, as a row read from the database is.
      findFirst: async ({ where }: { where: Where }) => {
        const found = passkeys.find((passkey) => matches(passkey, where));
        return found ? { ...found } : null;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; counter: number };
        data: { counter: number };
      }) => {
        const passkey = passkeys.find(
          (row) => row.id === where.id && row.counter === where.counter,
        );
        if (passkey) passkey.counter = data.counter;
        return { count: passkey ? 1 : 0 };
      },
    },
  };
  const adapter = {
    createVerificationValue: async ({
      identifier,
      ...row
    }: {
      identifier: string;
      value: string;
      expiresAt: Date;
    }) => {
      rows.set(identifier, row);
    },
    consumeVerificationValue: async (identifier: string) => {
      const row = rows.get(identifier) ?? null;
      rows.delete(identifier);
      return row;
    },
  };
  const deps = { prisma, adapter, relyingParty } as unknown as Parameters<
    typeof verifyPaymentPasskey
  >[0];
  return { deps, owner, other, passkeys, rows };
}

describe("payment passkeys", () => {
  it("accepts the user's passkey once, for the purpose it was asked for", async () => {
    const { deps, owner, passkeys } = setup();
    const options = await paymentPasskeyOptions(deps, "user-1", "approval:effect-1", null);
    expect(options?.allowCredentials?.map((credential) => credential.id)).toEqual(["cred-owner"]);
    expect(options?.userVerification).toBe("required");
    const assertion = owner.assert(options!.challenge);

    expect(await verifyPaymentPasskey(deps, "user-1", "approval:effect-1", null, assertion)).toBe(
      true,
    );
    expect(passkeys[0]!.counter).toBe(1);
    // Replaying the same assertion finds no challenge left.
    expect(await verifyPaymentPasskey(deps, "user-1", "approval:effect-1", null, assertion)).toBe(
      false,
    );
  });

  it("does not let an assertion for one approval approve another", async () => {
    const { deps, owner } = setup();
    const options = await paymentPasskeyOptions(deps, "user-1", "approval:effect-1", null);
    const assertion = owner.assert(options!.challenge);

    expect(await verifyPaymentPasskey(deps, "user-1", "approval:effect-2", null, assertion)).toBe(
      false,
    );
    // The failed attempt used the challenge up.
    expect(await verifyPaymentPasskey(deps, "user-1", "approval:effect-1", null, assertion)).toBe(
      false,
    );
  });

  it("refuses another user's passkey and a challenge issued to someone else", async () => {
    const { deps, owner, other } = setup();
    const mine = await paymentPasskeyOptions(deps, "user-1", "approval:effect-1", null);
    expect(
      await verifyPaymentPasskey(
        deps,
        "user-1",
        "approval:effect-1",
        null,
        other.assert(mine!.challenge),
      ),
    ).toBe(false);

    const theirs = await paymentPasskeyOptions(deps, "user-2", "approval:effect-1", null);
    expect(
      await verifyPaymentPasskey(
        deps,
        "user-1",
        "approval:effect-1",
        null,
        owner.assert(theirs!.challenge),
      ),
    ).toBe(false);
  });

  it("refuses an expired challenge and an assertion from another origin", async () => {
    const { deps, owner, rows } = setup();
    const expired = await paymentPasskeyOptions(deps, "user-1", "setting:off", null);
    for (const row of rows.values()) row.expiresAt = new Date(Date.now() - 1);
    expect(
      await verifyPaymentPasskey(
        deps,
        "user-1",
        "setting:off",
        null,
        owner.assert(expired!.challenge),
      ),
    ).toBe(false);

    const options = await paymentPasskeyOptions(deps, "user-1", "setting:off", null);
    expect(
      await verifyPaymentPasskey(
        deps,
        "user-1",
        "setting:off",
        null,
        owner.assert(options!.challenge, "https://phish.example"),
      ),
    ).toBe(false);
  });

  it("counts only passkeys added by the time the setting was turned on", async () => {
    const { deps, owner, passkeys } = setup();
    const added = authenticator("cred-added");
    passkeys.push({
      ...added.stored,
      userId: "user-1",
      createdAt: new Date("2026-03-01T00:00:00Z"),
    });
    const since = new Date("2026-02-01T00:00:00Z");

    const options = await paymentPasskeyOptions(deps, "user-1", "approval:effect-1", since);
    expect(options?.allowCredentials?.map((credential) => credential.id)).toEqual(["cred-owner"]);
    expect(
      await verifyPaymentPasskey(
        deps,
        "user-1",
        "approval:effect-1",
        since,
        added.assert(options!.challenge),
      ),
    ).toBe(false);

    const again = await paymentPasskeyOptions(deps, "user-1", "approval:effect-1", since);
    expect(
      await verifyPaymentPasskey(
        deps,
        "user-1",
        "approval:effect-1",
        since,
        owner.assert(again!.challenge),
      ),
    ).toBe(true);
  });

  it("refuses the second of two uses at once rather than roll the counter back", async () => {
    const { deps, owner, passkeys } = setup();
    const first = await paymentPasskeyOptions(deps, "user-1", "approval:effect-1", null);
    const second = await paymentPasskeyOptions(deps, "user-1", "approval:effect-2", null);
    const results = await Promise.all([
      verifyPaymentPasskey(
        deps,
        "user-1",
        "approval:effect-1",
        null,
        owner.assert(first!.challenge),
      ),
      verifyPaymentPasskey(
        deps,
        "user-1",
        "approval:effect-2",
        null,
        owner.assert(second!.challenge),
      ),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(passkeys[0]!.counter).toBe(1);
  });

  it("does not count a passkey added in the same instant the setting was turned on", async () => {
    const { deps, passkeys } = setup();
    const since = passkeys[0]!.createdAt;
    expect(await paymentPasskeyOptions(deps, "user-1", "setting:off", since)).toBeNull();
  });

  it("has nothing to ask a user without a passkey", async () => {
    const { deps } = setup();
    expect(await paymentPasskeyOptions(deps, "user-3", "setting:on", null)).toBeNull();
  });
});
