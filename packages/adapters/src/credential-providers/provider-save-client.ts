import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import * as z from "zod";
import type { ProviderPairing } from "./external-credentials.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  decodeBase64Url,
} from "./external-credentials.js";

/**
 * Saving a login into a provider (docs/external-credentials.md, "Saving a login"). The values are
 * sealed under a request-side key bound to the request's own timestamp, nonce and id; the provider
 * holds the request until its owner approves it on the provider's machine.
 */

export type ProviderSaveField = { label: string; value: string; hidden: boolean };

export type ProviderSaveRequest = {
  /** A bot id, or `*` for any login bot. */
  bot: string;
  fields: ProviderSaveField[];
  origin: string;
  /** An `otpauth://totp/` URI. */
  otp?: string;
  title: string;
};

const SavedFields = z
  .array(z.object({ label: z.string().min(1).max(64), hidden: z.boolean() }).strict())
  .min(1)
  .max(8);

const StatusBase = z.object({
  requestId: z.string(),
  saveId: z.string().regex(/^[a-z2-7]{8}$/),
});

const ProviderSaveStatusSchema = z.discriminatedUnion("state", [
  StatusBase.extend({
    state: z.literal("pending"),
    // No later than the last time a Date can hold, so it always reads as one.
    expiresAt: z.number().int().positive().max(8_640_000_000_000_000),
  }).strict(),
  StatusBase.extend({
    state: z.literal("saved"),
    itemId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    fields: SavedFields,
    code: z.literal(true).optional(),
  }).strict(),
  StatusBase.extend({ state: z.enum(["rejected", "expired"]) }).strict(),
]);
export type ProviderSaveStatus = z.infer<typeof ProviderSaveStatusSchema>;

const ProbeSchema = z.object({
  v: z.literal(1),
  maxPending: z.number().int().positive(),
  ttlMs: z.number().int().positive(),
});

export type SaveRequestScope = {
  connectionId: string;
  ts: string;
  nonce: string;
  requestId: string;
};

/** The per-request key a save is sealed with; never the answer key of the same nonce. */
export function providerSaveRequestKey(key: Buffer, nonce: string): Buffer {
  const salt = decodeBase64Url(nonce);
  if (salt?.length !== 16) throw new Error("bad nonce");
  return Buffer.from(hkdfSync("sha256", key, salt, Buffer.from("ecp1 save req"), 32));
}

export function saveRequestAad(scope: SaveRequestScope): string {
  return ["save-req", scope.connectionId, "/v1/save", scope.ts, scope.nonce, scope.requestId].join(
    "\n",
  );
}

export function sealSaveRequest(
  key: Buffer,
  scope: SaveRequestScope,
  plaintext: string,
  iv: Buffer = randomBytes(12),
): string {
  const cipher = createCipheriv("aes-256-gcm", providerSaveRequestKey(key, scope.nonce), iv);
  cipher.setAAD(Buffer.from(saveRequestAad(scope)));
  const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url");
}

/** The provider's side; the client opens its own requests only in tests. */
export function openSaveRequest(key: Buffer, scope: SaveRequestScope, payload: string): string {
  const bytes = decodeBase64Url(payload);
  if (!bytes || bytes.length < 12 + 16) throw new Error("bad payload");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    providerSaveRequestKey(key, scope.nonce),
    bytes.subarray(0, 12),
  );
  decipher.setAAD(Buffer.from(saveRequestAad(scope)));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return Buffer.concat([
    decipher.update(bytes.subarray(12, bytes.length - 16)),
    decipher.final(),
  ]).toString("utf8");
}

/**
 * The plaintext with sorted keys and optional ones left out, so a resend of the same save is
 * byte-identical, which is how the provider recognizes it.
 */
export function encodeSaveRequest(request: ProviderSaveRequest): string {
  return JSON.stringify({
    bot: request.bot,
    fields: request.fields.map((field) => ({
      hidden: field.hidden,
      label: field.label,
      value: field.value,
    })),
    origin: request.origin,
    ...(request.otp ? { otp: request.otp } : {}),
    title: request.title,
  });
}

type CallOptions = { fetch?: typeof fetch; signal?: AbortSignal; now?: () => number };

function parsed<T>(schema: z.ZodType<T>, plaintext: string | undefined): T {
  let value: unknown;
  try {
    value = JSON.parse(plaintext ?? "null");
  } catch {
    throw new CredentialProviderError("invalid");
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new CredentialProviderError("invalid");
  return result.data;
}

function parseStatus(plaintext: string | undefined, requestId: string): ProviderSaveStatus {
  const status = parsed(ProviderSaveStatusSchema, plaintext);
  if (status.requestId !== requestId) throw new CredentialProviderError("invalid");
  return status;
}

/** Whether the provider saves logins. Any answer but a verified probe means it does not. */
export async function providerSaves(
  pairing: ProviderPairing,
  options: CallOptions = {},
): Promise<boolean> {
  try {
    const opened = await callCredentialProvider(
      pairing,
      { method: "GET", path: "/v1/save", payload: { kind: "save", itemId: "", origin: "" } },
      options,
    );
    parsed(ProbeSchema, opened);
    return true;
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof CredentialProviderError) return false;
    throw error;
  }
}

export async function requestProviderSave(
  pairing: ProviderPairing,
  requestId: string,
  request: ProviderSaveRequest,
  options: CallOptions = {},
): Promise<ProviderSaveStatus> {
  const plaintext = encodeSaveRequest(request);
  const opened = await callCredentialProvider(
    pairing,
    {
      method: "POST",
      path: "/v1/save",
      body: ({ ts, nonce }) =>
        JSON.stringify({
          payload: sealSaveRequest(
            pairing.key,
            { connectionId: pairing.connectionId, ts, nonce, requestId },
            plaintext,
          ),
          requestId,
          userId: pairing.userId,
        }),
      payload: { kind: "save", itemId: requestId, origin: "" },
    },
    options,
  );
  return parseStatus(opened, requestId);
}

export async function providerSaveStatus(
  pairing: ProviderPairing,
  requestId: string,
  options: CallOptions = {},
): Promise<ProviderSaveStatus> {
  const opened = await callCredentialProvider(
    pairing,
    {
      method: "GET",
      path: `/v1/save/${requestId}`,
      payload: { kind: "save", itemId: requestId, origin: "" },
    },
    options,
  );
  return parseStatus(opened, requestId);
}
