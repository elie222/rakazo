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
import { savedServers } from "../api/saved-servers";
import { serverHeaders } from "../api/server-headers";
import {
  currentSessionGeneration,
  saveSessionToken,
  snapshotSessionToken,
  tokenFromAuthResponse,
} from "../api/session";
import { authResponseErrorText, sessionSaveErrorText } from "../api/user-error";

function headersForServer(apiBase: string): Record<string, string> {
  const active = serverHeaders(apiBase);
  if (Object.keys(active).length > 0) return active;
  return savedServers().find((entry) => entry.apiBase === apiBase)?.headers ?? {};
}

async function revokeStrandedToken(
  apiBase: string,
  token: string,
  headers: Record<string, string> = {},
): Promise<void> {
  const revocation: PendingSignOut = {
    apiBase,
    token,
    headers,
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

  const targetHeaders = headersForServer(normalized.url);
  const probed = await probeApiBase(normalized.url, fetch, targetHeaders);
  if (!probed.ok) throw new Error(probed.error);
  if (input.signal?.aborted) throw new Error(t`Could not continue`);

  const probedHeaders = headersForServer(probed.url);
  const exchangeHeaders = Object.keys(probedHeaders).length > 0 ? probedHeaders : targetHeaders;
  const { response, body, invalidJson } = await fetchMobileJson<unknown>(
    `${probed.url}/api/auth/phone-pairing/exchange`,
    {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      signal: input.signal,
      headers: {
        ...exchangeHeaders,
        "content-type": "application/json",
        origin: "rakazo://",
      },
      body: JSON.stringify({
        code,
        deviceName: input.deviceName ?? "Phone",
      }),
    },
    {},
    probed.url,
  );
  if (
    response.redirected ||
    (response.url && new URL(response.url).origin !== new URL(probed.url).origin)
  ) {
    throw new Error(t`Could not pair with that computer`);
  }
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
    await revokeStrandedToken(probed.url, token, exchangeHeaders);
    throw new Error(t`Could not continue`);
  }

  const previousApiBase = currentApiBase();
  const previousHeaders = serverHeaders(previousApiBase);
  const previousToken = await snapshotSessionToken();
  const switched = await saveApiBase(probed.url, exchangeHeaders, null);
  if (!switched.ok) {
    await revokeStrandedToken(probed.url, token, exchangeHeaders);
    throw new Error(switched.error);
  }

  const generation = currentSessionGeneration();
  const restorePreviousSession = async (expectedGeneration: number) => {
    if (
      endpointChangeInProgress() ||
      currentApiBase() !== probed.url ||
      currentSessionGeneration() !== expectedGeneration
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
  let saveAttempted = false;
  if (stillOwnsEndpoint()) {
    saveAttempted = true;
    try {
      await saveSessionToken(token);
      saved =
        !input.signal?.aborted &&
        currentApiBase() === probed.url &&
        currentSessionGeneration() === generation + 1;
    } catch (error) {
      await revokeStrandedToken(probed.url, token, exchangeHeaders);
      await restorePreviousSession(generation + 1);
      throw new Error(sessionSaveErrorText(error));
    }
  }
  if (!saved) {
    await revokeStrandedToken(probed.url, token, exchangeHeaders);
    await restorePreviousSession(saveAttempted ? generation + 1 : generation);
    throw new Error(t`Could not continue`);
  }

  return { server: probed.url };
}
