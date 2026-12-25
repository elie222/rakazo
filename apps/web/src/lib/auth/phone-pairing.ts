import { t } from "@lingui/core/macro";
import type {
  PairedPhoneSession,
  PhonePairingCodeResponse,
  PhonePairingListResponse,
} from "@rakazo/contracts";
import { readBoundedJsonResponse } from "@rakazo/core";
import { authErrorText } from "../query/user-error";

async function parseError(response: Response, fallback: string): Promise<Error> {
  let body: unknown;
  try {
    body = await readBoundedJsonResponse<unknown>(response, 64 * 1024);
  } catch {
    // Gateways may return HTML or an empty body.
  }
  return new Error(authErrorText(body, fallback));
}

export async function listPairedPhones(): Promise<PairedPhoneSession[]> {
  const response = await fetch("/api/auth/phone-pairing/list", {
    signal: AbortSignal.timeout(8_000),
  });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return [];
  }
  if (!response.ok) throw await parseError(response, t`Could not load paired phones`);
  const parsed = await readBoundedJsonResponse<PhonePairingListResponse>(response, 64 * 1024);
  return Array.isArray(parsed.sessions) ? parsed.sessions : [];
}

export async function createPhonePairingCode(): Promise<PhonePairingCodeResponse> {
  const response = await fetch("/api/auth/phone-pairing/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw await parseError(response, t`Could not create a pairing code`);
  return readBoundedJsonResponse<PhonePairingCodeResponse>(response, 64 * 1024);
}

export async function revokePairedPhone(sessionId: string): Promise<void> {
  const response = await fetch("/api/auth/phone-pairing/revoke", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw await parseError(response, t`Could not revoke phone`);
  await response.body?.cancel().catch(() => undefined);
}

export async function revokeAllPairedPhones(): Promise<void> {
  const response = await fetch("/api/auth/phone-pairing/revoke", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ all: true }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw await parseError(response, t`Could not revoke paired phones`);
  await response.body?.cancel().catch(() => undefined);
}
