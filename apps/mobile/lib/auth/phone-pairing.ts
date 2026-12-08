import { t } from "@lingui/core/macro";
import { PHONE_PAIRING_CODE_PATTERN } from "@rakazo/contracts";
import type { PendingSignOut } from "../api/api";
import { deliverSignOutRecord, fetchMobileJson, savePendingSignOut } from "../api/api";
import { clearSpace, saveApiBase } from "../api/api-server";
import { normalizeApiBase, probeApiBase } from "../api/endpoint";
import { saveSessionToken, tokenFromAuthResponse } from "../api/session";
import { authResponseErrorText, sessionSaveErrorText } from "../api/user-error";

export async function pairWithDesktopServer(input: {
  server: string;
  code: string;
  deviceName?: string;
}): Promise<{ server: string }> {
  const normalized = normalizeApiBase(input.server);
  if (!normalized.ok) throw new Error(normalized.error);
  const code = input.code.trim();
  if (!PHONE_PAIRING_CODE_PATTERN.test(code)) {
    throw new Error(t`This pairing code is invalid or has expired.`);
  }

  const probed = await probeApiBase(normalized.url, fetch);
  if (!probed.ok) throw new Error(probed.error);

  const { response, body, invalidJson } = await fetchMobileJson<unknown>(
    `${probed.url}/api/auth/phone-pairing/exchange`,
    {
      method: "POST",
      credentials: "omit",
      headers: {
        "content-type": "application/json",
        origin: "rakazo://",
      },
      body: JSON.stringify({
        code,
        deviceName: input.deviceName ?? "Phone",
      }),
    },
    {},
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

  const switched = await saveApiBase(probed.url, {}, null);
  if (!switched.ok) {
    const revocation: PendingSignOut = {
      apiBase: probed.url,
      token,
      headers: {},
      recordedAt: Date.now(),
    };
    void deliverSignOutRecord(revocation, await savePendingSignOut(revocation));
    throw new Error(switched.error);
  }

  try {
    if (!(await clearSpace())) {
      throw new Error(t`Could not save your sign-in on this device. Try again.`);
    }
    await saveSessionToken(token);
  } catch (error) {
    const revocation: PendingSignOut = {
      apiBase: probed.url,
      token,
      headers: {},
      recordedAt: Date.now(),
    };
    void deliverSignOutRecord(revocation, await savePendingSignOut(revocation));
    throw new Error(sessionSaveErrorText(error));
  }

  return { server: probed.url };
}
