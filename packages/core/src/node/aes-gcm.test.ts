import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openAesGcm, sealAesGcm } from "./aes-gcm.js";

const key = randomBytes(32);
const nonce = randomBytes(12);
const aad = Buffer.from("context");
const plaintext = Buffer.from("stored value");

// How the earlier hand-written copies sealed, so data they stored keeps opening.
function legacy(order: "nonce-ciphertext-tag" | "ciphertext-tag", withAad = true) {
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  if (withAad) cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return order === "ciphertext-tag"
    ? Buffer.concat([ciphertext, tag])
    : Buffer.concat([nonce, ciphertext, tag]);
}

describe("AES-GCM layouts", () => {
  it("seals and opens each stored byte order exactly as the earlier copies did", () => {
    for (const layout of ["nonce-ciphertext-tag", "ciphertext-tag"] as const) {
      const stored = legacy(layout);
      expect(sealAesGcm(plaintext, key, aad, { layout, nonce })).toEqual(stored);
      expect(openAesGcm(stored, key, aad, { layout, nonce })).toEqual(plaintext);
    }
  });

  it("opens a value sealed without associated data under an empty one", () => {
    const stored = legacy("nonce-ciphertext-tag", false);
    expect(openAesGcm(stored, key, Buffer.alloc(0), { layout: "nonce-ciphertext-tag" })).toEqual(
      plaintext,
    );
  });

  it("refuses a truncated, forged or wrongly laid out envelope", () => {
    const stored = legacy("nonce-ciphertext-tag");
    expect(
      openAesGcm(stored.subarray(0, 27), key, aad, { layout: "nonce-ciphertext-tag" }),
    ).toBeNull();
    expect(
      openAesGcm(stored, key, Buffer.from("other"), { layout: "nonce-ciphertext-tag" }),
    ).toBeNull();
    expect(openAesGcm(stored, key, aad)).toBeNull();
  });
});
