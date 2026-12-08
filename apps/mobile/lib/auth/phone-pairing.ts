import { t } from "@lingui/core/macro";
import { PHONE_PAIRING_CODE_PATTERN } from "@rakazo/contracts";
import type { PendingSignOut } from "../api/api";
import {
  currentApiBase,
  deliverSignOutRecord,
  endpointChangeInProgress,
  fetchMobileJson,
  savePendingSignOut,
} from "../api/api";
import { saveApiBase } from "../api/api-server";
import { normalizeApiBase, probeApiBase } from "../api/endpoint";
import { serverHeaders } from "../api/server-headers";
import {
  currentSessionGeneration,
  saveSessionToken,
  snapshotSessionToken,
  tokenFromAuthResponse,
} from "../api/session";
import { authResponseErrorText, sessionSaveErrorText } from "../api/user-error";

async function revokeStrandedToken(apiBase: string, token: string): Promise<void> {
  const revocation: PendingSignOut = {
    apiBase,
    token,
    headers: {},
    recordedAt: Date.now(),
  };
  void deliverSignOutRecord(revocation, await savePendingSignOut(revocation));
}

export async function pairWithDesktopServer(input: {
  server: string;
  code: string;
  deviceName?: string;
  signal?: AbortSignal;
}): Promise<{ server: string }> {
  const normalized = normalizeApiBase(input.server);
  if (!normalized.ok) throw new Error(normalized.error);
  const code = input.code.trim();
  if (!PHONE_PAIRING_CODE_PATTERN.test(code)) {
    throw new Error(t`This pairing code is invalid or has expired.`);
  }
  if (input.signal?.aborted) throw new Error(t`Could not continue`);

  const targetHeaders = serverHeaders(normalized.url);
  const probed = await probeApiBase(normalized.url, fetch, targetHeaders);
  if (!probed.ok) throw new Error(probed.error);
  if (input.signal?.aborted) throw new Error(t`Could not continue`);

  const exchangeHeaders =
    Object.keys(serverHeaders(probed.url)).length > 0 ? serverHeaders(probed.url) : targetHeaders;
  const { response, body, invalidJson } = await fetchMobileJson<unknown>(
    `${probed.url}/api/auth/phone-pairing/exchange`,
    {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      signal: input.signal,
      headers: {
        "content-type": "application/json",
        origin: "rakazo://",
      },
      body: JSON.stringify({
        code,
        deviceName: input.deviceName ?? "Phone",
      }),
    },
    exchangeHeaders,
  );
  if (!response.ok || invalidJson) {
    throw new Error(
      authResponseErrorText(
        response.status,
        body,
        invalidJson,
        t`Could not pair with that computer`,
      ),
    );
  }
  const token = tokenFromAuthResponse(response, body);
  if (!token) throw new Error(t`Pairing did not return a session`);

  if (input.signal?.aborted) {
    await revokeStrandedToken(probed.url, token);
    throw new Error(t`Could not continue`);
  }

  const previousApiBase = currentApiBase();
  const previousHeaders = serverHeaders(previousApiBase);
  const previousToken = await snapshotSessionToken();
  const switched = await saveApiBase(probed.url, exchangeHeaders, null);
  if (!switched.ok) {
    await revokeStrandedToken(probed.url, token);
    throw new Error(switched.error);
  }

  const generation = currentSessionGeneration();
  const restorePreviousSession = async () => {
    if (
      endpointChangeInProgress() ||
      currentApiBase() !== probed.url ||
      currentSessionGeneration() !== generation
    ) {
      return;
    }
    if (previousApiBase !== probed.url) {
      await saveApiBase(previousApiBase, previousHeaders);
    } else if (previousToken.ok && previousToken.value) {
      await saveSessionToken(previousToken.value);
    }
  };

  const stillOwnsEndpoint = () =>
    !input.signal?.aborted &&
    currentApiBase() === probed.url &&
    generation === currentSessionGeneration() &&
    !endpointChangeInProgress();

  let saved = false;
  if (stillOwnsEndpoint()) {
    try {
      await saveSessionToken(token);
      saved =
        !input.signal?.aborted &&
        currentApiBase() === probed.url &&
        currentSessionGeneration() === generation + 1;
    } catch (error) {
      await revokeStrandedToken(probed.url, token);
      await restorePreviousSession();
      throw new Error(sessionSaveErrorText(error));
    }
  }
  if (!saved) {
    await revokeStrandedToken(probed.url, token);
    await restorePreviousSession();
    throw new Error(t`Could not continue`);
  }

  return { server: probed.url };
}
