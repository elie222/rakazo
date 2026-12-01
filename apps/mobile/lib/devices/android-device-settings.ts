import { t } from "@lingui/core/macro";
import type { androidDeviceConsentCommand } from "@rakazo/contracts/android-device-enrollment";
import {
  ANDROID_DEVICE_AUTHORIZATION_HEADER,
  ANDROID_DEVICE_AVAILABILITY_PATH,
  ANDROID_DEVICE_ENROLL_PATH,
  androidDeviceAvailability,
  androidDeviceConsentPath,
  androidDeviceConsentResult,
  androidDeviceEnrollmentResult,
  androidDeviceGrantConfirmationPath,
  androidDeviceGrantResponse,
  androidDevicePendingPath,
  androidDevicePendingResult,
} from "@rakazo/contracts/android-device-enrollment";
import {
  ANDROID_DEVICE_LIST_PATH,
  androidDeviceListResponseSchema,
  androidUsageGrantPath,
  androidUsageGrantRevokedResponseSchema,
  androidUsageGrantStatusResponseSchema,
} from "@rakazo/contracts/devices/android-device-settings";
import { cancelResponseBody, readBoundedJsonResponse } from "@rakazo/core";
import { fetch as nativeFetch } from "expo/fetch";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { z } from "zod";
import type { ApiRequestContext } from "../api/api";
import {
  captureApiRequestContext,
  currentApiBase,
  MAX_MOBILE_AUTH_RESPONSE_BYTES,
} from "../api/api";
import { serverHeadersForUrl } from "../api/server-headers";
import { currentSessionGeneration } from "../api/session";
import {
  confirmAndroidTargetUsage,
  confirmAndroidUsageGrant,
} from "./confirm-android-target-usage";

type AccountScope = { apiBase: string; sessionGeneration: number };
export type AndroidSettings = AccountScope & { storageScope: string };
type Binding = z.infer<typeof androidDeviceEnrollmentResult>;
const storedPairing = z.object({
  pairingKey: z.uuidv4().optional().catch(undefined),
  binding: androidDeviceEnrollmentResult.optional().catch(undefined),
});

class AndroidDeviceRequestError extends Error {
  constructor(readonly status: number) {
    super(t`Could not complete the device request`);
  }
}

function requireCurrent(scope: {
  apiBase: string;
  sessionGeneration?: number;
}): asserts scope is AccountScope {
  if (scope.apiBase !== currentApiBase() || scope.sessionGeneration !== currentSessionGeneration())
    throw new Error(t`The account or server has changed`);
}

async function request(
  context: ApiRequestContext,
  path: string,
  options: {
    method?: "POST" | "DELETE";
    body?: unknown;
    proof?: string;
    signal?: AbortSignal;
  } = {},
) {
  requireCurrent(context);
  if (!context.headers.authorization) throw new AndroidDeviceRequestError(401);
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 8_000);
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  const url = `${context.apiBase}${path}`;
  try {
    // Expo's native HTTP client disables redirects before forwarding either credential.
    const response = await nativeFetch(url, {
      method: options.method ?? "GET",
      redirect: "error",
      credentials: "omit",
      headers: {
        ...serverHeadersForUrl(url, context.apiBase),
        ...context.headers,
        origin: "rakazo://",
        ...(options.body !== undefined && { "content-type": "application/json" }),
        ...(options.proof && { [ANDROID_DEVICE_AUTHORIZATION_HEADER]: `Bearer ${options.proof}` }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    if (!response.ok) {
      cancelResponseBody(response);
      throw new AndroidDeviceRequestError(response.status);
    }
    const json = await readBoundedJsonResponse<unknown>(
      response,
      MAX_MOBILE_AUTH_RESPONSE_BYTES,
      controller.signal,
    );
    requireCurrent(context);
    return json;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

export async function readAndroidSettings(): Promise<AndroidSettings | null> {
  const context = await captureApiRequestContext(null);
  try {
    const { storageScope } = androidDeviceAvailability.parse(
      await request(context, ANDROID_DEVICE_AVAILABILITY_PATH),
    );
    requireCurrent(context);
    return {
      apiBase: context.apiBase,
      sessionGeneration: context.sessionGeneration,
      storageScope,
    };
  } catch (error) {
    if (error instanceof AndroidDeviceRequestError && error.status === 404) return null;
    throw error;
  }
}

async function account(scope: AccountScope) {
  requireCurrent(scope);
  const context = await captureApiRequestContext(null);
  requireCurrent(scope);
  return context;
}

export async function listAndroidDevices(scope: AndroidSettings) {
  return androidDeviceListResponseSchema.parse(
    await request(await account(scope), ANDROID_DEVICE_LIST_PATH),
  ).devices;
}

export async function readAndroidGrant(scope: AndroidSettings, id: string) {
  return androidUsageGrantStatusResponseSchema.parse(
    await request(await account(scope), androidUsageGrantPath(id)),
  ).status;
}

export async function revokeAndroidGrant(scope: AndroidSettings, id: string) {
  androidUsageGrantRevokedResponseSchema.parse(
    await request(await account(scope), androidUsageGrantPath(id), { method: "DELETE" }),
  );
  publishPairingChange(scope, "revoked", id);
}

function storageKey(scope: AndroidSettings) {
  requireCurrent(scope);
  // Even a self-hosted server choosing its scope cannot select another server's secure record.
  const server = globalThis.expo.uuidv5(scope.apiBase, "6ba7b811-9dad-11d1-80b4-00c04fd430c8");
  return `rakazo.android_device.${server}.${scope.storageScope}`;
}

async function readPairing(key: string) {
  const value = await SecureStore.getItemAsync(key);
  if (value === null) return null;
  try {
    return storedPairing.parse(JSON.parse(value));
  } catch {
    // Only explicit pairing writes the replacement; a late lookup must never erase it.
    return null;
  }
}

type PairingChange = "paired" | "revoked" | "access-confirmed";
type PairingListener = (change: PairingChange, deviceId: string) => void;
const pairingListeners = new Set<PairingListener>();

function publishPairingChange(scope: AndroidSettings, change: PairingChange, deviceId: string) {
  if (scope.apiBase !== currentApiBase() || scope.sessionGeneration !== currentSessionGeneration())
    return;
  for (const listener of pairingListeners) listener(change, deviceId);
}

export function subscribeAndroidPairing(listener: PairingListener) {
  pairingListeners.add(listener);
  return () => {
    pairingListeners.delete(listener);
  };
}

/** Lookup only. Foreground delivery never registers a new device. */
export async function readAndroidPairing(scope: AndroidSettings) {
  const binding = (await readPairing(storageKey(scope)))?.binding;
  requireCurrent(scope);
  return binding;
}

export async function readAndroidPending(
  context: ApiRequestContext,
  binding: Binding,
  signal: AbortSignal,
) {
  const body = await request(context, androidDevicePendingPath(binding.deviceId), {
    proof: binding.token,
    signal,
  });
  return androidDevicePendingResult.parse(body).pending;
}

const enrolling = new Map<string, Promise<void>>();

/** Persists the retry key before sending, including when the first response never arrives. */
export function pairThisAndroid(
  scope: AndroidSettings,
  name: string,
  retiredId?: string,
  current: () => boolean = () => true,
) {
  if (Platform.OS !== "android") throw new Error(t`Pairing is unavailable`);
  const key = storageKey(scope);
  const active = enrolling.get(key);
  if (active) return active;
  const paired = (async () => {
    const previous = await readPairing(key);
    requireCurrent(scope);
    if (!current() || (previous?.binding && previous.binding.deviceId !== retiredId)) return;
    const pairingKey =
      previous?.pairingKey && !previous.binding ? previous.pairingKey : globalThis.expo.uuidv4();
    await SecureStore.setItemAsync(key, JSON.stringify({ pairingKey }));
    const context = await account(scope);
    if (!current()) return;
    const response = await request(context, ANDROID_DEVICE_ENROLL_PATH, {
      method: "POST",
      body: { name, pairingKey },
    }).catch(async (error: unknown) => {
      // A rejected intent can never replay a successful pairing in this session.
      if (error instanceof AndroidDeviceRequestError && error.status === 409)
        await SecureStore.deleteItemAsync(key);
      throw error;
    });
    const binding = androidDeviceEnrollmentResult.parse(response);
    await SecureStore.setItemAsync(key, JSON.stringify({ pairingKey, binding }));
    if (current()) publishPairingChange(scope, "paired", binding.deviceId);
  })().finally(() => enrolling.delete(key));
  enrolling.set(key, paired);
  return paired;
}

async function consent(
  context: ApiRequestContext,
  binding: Binding,
  body: z.infer<typeof androidDeviceConsentCommand>,
  signal?: AbortSignal,
) {
  return androidDeviceConsentResult.parse(
    await request(context, androidDeviceConsentPath(binding.deviceId), {
      method: "POST",
      proof: binding.token,
      body,
      signal,
    }),
  );
}

export async function readThisAndroid(scope: AndroidSettings) {
  const binding = (await readPairing(storageKey(scope)))?.binding;
  if (!binding) return { paired: false as const };
  try {
    const state = await consent(await account(scope), binding, { type: "read" });
    return { paired: true as const, id: binding.deviceId, enabled: state.status === "confirmed" };
  } catch (error) {
    if (error instanceof AndroidDeviceRequestError && error.status === 403)
      return { paired: false as const, retiredId: binding.deviceId };
    throw error;
  }
}

export async function setThisAndroidConsent(
  scope: AndroidSettings,
  id: string,
  enabled: boolean,
  visible: () => boolean,
) {
  const binding = (await readPairing(storageKey(scope)))?.binding;
  requireCurrent(scope);
  if (!visible() || !binding || binding.deviceId !== id) return;
  if (!enabled) {
    const context = await account(scope);
    if (!visible()) return;
    if ((await consent(context, binding, { type: "disable" })).status !== "disabled")
      throw new Error(t`Could not update this phone`);
    publishPairingChange(scope, "revoked", id);
    return;
  }
  const result = await confirmAndroidTargetUsage(
    { deviceId: id, isCurrent: visible },
    {
      prepare: async (_id, context, signal) => {
        const result = await consent(context, binding, { type: "prepare" }, signal);
        return result.status === "disabled" ? { status: "rejected" } : result;
      },
      confirm: async (_id, challenge, context, signal) =>
        (await consent(context, binding, { type: "confirm", challenge }, signal)).status ===
        "confirmed",
    },
  );
  if (result === "unavailable" && visible()) throw new Error(t`Could not update this phone`);
  if (result === "confirmed") publishPairingChange(scope, "access-confirmed", id);
}

/** Only the target phone can submit this second confirmation, using its own stored proof. */
export async function allowThisAndroidUsage(
  scope: AndroidSettings,
  id: string,
  visible: () => boolean,
) {
  const binding = (await readPairing(storageKey(scope)))?.binding;
  requireCurrent(scope);
  if (!visible() || !binding || binding.deviceId !== id) return;
  const submit = async (
    context: ApiRequestContext,
    body: { type: "prepare" } | { type: "confirm"; challenge: string },
    signal: AbortSignal,
  ) =>
    androidDeviceGrantResponse.parse(
      await request(context, androidDeviceGrantConfirmationPath(id), {
        method: "POST",
        proof: binding.token,
        body,
        signal,
      }),
    );
  const result = await confirmAndroidUsageGrant(
    { deviceId: id, isCurrent: visible },
    {
      prepareUsageGrant: async (_id, context, signal) => {
        const result = await submit(context, { type: "prepare" }, signal);
        return result.status === "confirmed" ? { status: "denied" } : result;
      },
      confirmUsageGrant: async (_id, challenge, context, signal) =>
        (await submit(context, { type: "confirm", challenge }, signal)).status === "confirmed",
    },
  );
  if (result === "unavailable" && visible()) throw new Error(t`Could not allow access`);
  if (result === "confirmed") publishPairingChange(scope, "access-confirmed", id);
}
