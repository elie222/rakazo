import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deriveKey, signedToken } from "./signed-token.js";

type Value = { exp: number; id?: string };
const schema = {
  safeParse: (input: unknown): { success: true; data: Value } | { success: false } =>
    typeof input === "object" &&
    input !== null &&
    typeof (input as { exp?: unknown }).exp === "number"
      ? { success: true as const, data: input as Value }
      : { success: false as const },
};

// The construction the earlier hand-written copies used, so values they issued keep verifying.
function legacySign(root: string, label: string, value: unknown) {
  const key = createHmac("sha256", root).update(label).digest();
  const encoded = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encoded}.${createHmac("sha256", key).update(encoded).digest("base64url")}`;
}

describe("deriveKey", () => {
  it("derives the same key as an HMAC of the exact label", () => {
    const legacy = createHmac("sha256", "root").update("rakazo:watch-live-call:v1").digest("hex");
    expect(deriveKey("root", "rakazo:watch-live-call:v1").toString("hex")).toBe(legacy);
  });
});

describe("signedToken", () => {
  const label = "rakazo:app-trigger-oauth-state:v1";
  const tokens = signedToken(deriveKey("root", label), schema, (value) => value.exp);

  it("signs byte for byte as before and verifies values issued the old way", () => {
    const value = { id: "a", exp: 2_000 };
    expect(tokens.sign(value)).toBe(legacySign("root", label, value));
    expect(tokens.verify(legacySign("root", label, value), 1_000)).toEqual(value);
  });

  it("refuses an expired, tampered or malformed value", () => {
    const token = tokens.sign({ exp: 2_000 });
    expect(tokens.verify(token, 2_000)).toBeNull();
    expect(tokens.verify(legacySign("other", label, { exp: 2_000 }), 1_000)).toBeNull();
    expect(tokens.verify(`${token}.x`, 1_000)).toBeNull();
    const notJson = Buffer.from("{").toString("base64url");
    const mac = createHmac("sha256", deriveKey("root", label)).update(notJson).digest("base64url");
    expect(tokens.verify(`${notJson}.${mac}`, 1_000)).toBeNull();
  });
});
