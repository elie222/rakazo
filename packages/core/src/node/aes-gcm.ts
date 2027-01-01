import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const AES_GCM_NONCE_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
export const AES_GCM_OVERHEAD_BYTES = AES_GCM_NONCE_BYTES + AES_GCM_TAG_BYTES;

/**
 * Byte order of a sealed envelope. Stored data fixes its layout, so a reader must name the one
 * its writer used. `ciphertext-tag` stores no nonce: the caller derives it and passes it to both
 * sides.
 */
type AesGcmLayout = "nonce-tag-ciphertext" | "nonce-ciphertext-tag" | "ciphertext-tag";

type Options = { layout?: AesGcmLayout; nonce?: Uint8Array };

/** Seal a payload under a 96-bit nonce with a 128-bit tag, by default as nonce, tag, ciphertext. */
export function sealAesGcm(
  plaintext: Uint8Array,
  key: Uint8Array,
  aad: Uint8Array,
  { layout = "nonce-tag-ciphertext", nonce }: Options = {},
): Buffer {
  if (!nonce && layout === "ciphertext-tag") throw new Error("This layout needs a nonce");
  // A caller that supplies a nonce must maintain nonce uniqueness for its key.
  const iv = nonce ?? randomBytes(AES_GCM_NONCE_BYTES);
  if (iv.byteLength !== AES_GCM_NONCE_BYTES) throw new Error("Invalid AES-GCM nonce length");
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: AES_GCM_TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  if (layout === "ciphertext-tag") return Buffer.concat([ciphertext, tag]);
  if (layout === "nonce-ciphertext-tag") return Buffer.concat([iv, ciphertext, tag]);
  return Buffer.concat([iv, tag, ciphertext]);
}

/** Return authenticated plaintext, or null for a truncated or unauthenticated envelope. */
export function openAesGcm(
  sealed: Uint8Array,
  key: Uint8Array,
  aad: Uint8Array,
  { layout = "nonce-tag-ciphertext", nonce }: Options = {},
): Buffer | null {
  const parts = split(sealed, layout, nonce);
  if (!parts) return null;
  const decipher = createDecipheriv("aes-256-gcm", key, parts.nonce, {
    authTagLength: AES_GCM_TAG_BYTES,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(parts.tag);
  const plaintext = decipher.update(parts.ciphertext);
  try {
    return Buffer.concat([plaintext, decipher.final()]);
  } catch {
    // The tag does not authenticate the supplied bytes, key and associated data.
    return null;
  }
}

function split(sealed: Uint8Array, layout: AesGcmLayout, nonce: Uint8Array | undefined) {
  if (layout === "ciphertext-tag") {
    if (nonce?.byteLength !== AES_GCM_NONCE_BYTES) throw new Error("This layout needs a nonce");
    if (sealed.byteLength < AES_GCM_TAG_BYTES) return null;
    const end = sealed.byteLength - AES_GCM_TAG_BYTES;
    return { nonce, ciphertext: sealed.subarray(0, end), tag: sealed.subarray(end) };
  }
  if (sealed.byteLength < AES_GCM_OVERHEAD_BYTES) return null;
  const iv = sealed.subarray(0, AES_GCM_NONCE_BYTES);
  if (layout === "nonce-ciphertext-tag") {
    const end = sealed.byteLength - AES_GCM_TAG_BYTES;
    return {
      nonce: iv,
      ciphertext: sealed.subarray(AES_GCM_NONCE_BYTES, end),
      tag: sealed.subarray(end),
    };
  }
  return {
    nonce: iv,
    tag: sealed.subarray(AES_GCM_NONCE_BYTES, AES_GCM_OVERHEAD_BYTES),
    ciphertext: sealed.subarray(AES_GCM_OVERHEAD_BYTES),
  };
}
