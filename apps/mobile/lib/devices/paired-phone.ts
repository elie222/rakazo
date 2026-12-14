import type { DevicePhone } from "@autobots/contracts";
import { APP_USAGE_TODAY, USER_DEVICE_PAIR_PATH } from "@autobots/contracts";
import { newClientId } from "@autobots/core";
import { bestEffort } from "@autobots/logging/best-effort";
import { t } from "@lingui/core/macro";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import * as z from "zod";
import {
  clearStoredValue,
  currentApiBase,
  fetchAuthenticatedAccountJson,
  httpError,
  rpc,
  subscribeApiBase,
  writeStoredValue,
} from "../api/api";
import { registerSessionDiskCache } from "../api/session";
import type { SaveSend } from "../query/query";
import { hasUsageAccess } from "./app-usage";

const STORAGE_KEY = "autobots.paired_phone";

/** The pairing key is kept before the request, so a lost answer pairs the same device again. */
const Stored = z.object({
  apiBase: z.string(),
  pairingKey: z.string(),
  deviceId: z.string().optional(),
  token: z.string().optional(),
});
type Stored = z.infer<typeof Stored>;

export type PhoneCredential = { deviceId: string; token: string };
export type ThisPhone = DevicePhone & { usageAccess: boolean };

const NOT_PAIRED: DevicePhone = { paired: false, grants: [] };

let stored: Stored | null = null;
let loading: Promise<void> | undefined;
let writes = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function parseStored(raw: string | null | undefined): Stored | null {
  if (!raw) return null;
  try {
    const parsed = Stored.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function load(): Promise<void> {
  loading ??= (async () => {
    const generation = writes;
    const read = parseStored(
      await bestEffort("read the paired phone", SecureStore.getItemAsync(STORAGE_KEY)),
    );
    // A write made while reading is newer than what was read.
    if (generation === writes) stored = read;
    notify();
  })();
  return loading;
}

async function store(next: Stored | null) {
  writes += 1;
  stored = next;
  notify();
  if (!next) await clearStoredValue(STORAGE_KEY);
  // A pairing kept only in memory is lost on restart, so the save fails instead.
  else if (!(await writeStoredValue(STORAGE_KEY, JSON.stringify(next)))) {
    stored = null;
    notify();
    throw new Error(t`Could not pair this phone`);
  }
}

/** A credential pairs this phone with one server's sign-in only. */
function credential(): PhoneCredential | null {
  return stored?.deviceId && stored.token && stored.apiBase === currentApiBase()
    ? { deviceId: stored.deviceId, token: stored.token }
    : null;
}

export async function loadPhoneCredential(): Promise<PhoneCredential | null> {
  await load();
  return credential();
}

export function subscribePhoneCredential(listener: () => void): () => void {
  listeners.add(listener);
  const unfollow = subscribeApiBase(listener);
  void load();
  return () => {
    listeners.delete(listener);
    unfollow();
  };
}

export function phoneCredentialToken(): string | null {
  return credential()?.token ?? null;
}

// The pairing and its pending key belong to one sign-in. A new sign-in starts unpaired; the
// server moves a pairing to a same-account replacement, so that keeps it.
registerSessionDiskCache((sameAccount) => (sameAccount ? undefined : store(null)));

async function forget(old: PhoneCredential) {
  if (credential()?.token === old.token) await store(null);
}

function newPairingKey() {
  return `${newClientId()}${newClientId()}`.replaceAll("-", "");
}

function phoneName() {
  const model = (Platform.constants as { Model?: unknown }).Model;
  return (typeof model === "string" && model.trim() ? model.trim() : "Phone").slice(0, 128);
}

async function pairThisPhone(retried = false): Promise<PhoneCredential> {
  await load();
  const existing = credential();
  if (existing) return existing;
  const apiBase = currentApiBase();
  const reusedKey = stored?.apiBase === apiBase && !stored.token;
  const pairingKey = reusedKey && stored ? stored.pairingKey : newPairingKey();
  await store({ apiBase, pairingKey });
  // A sign-out while this request is out clears the pairing, and its answer must not restore it.
  const generation = writes;
  const { response, body } = await fetchAuthenticatedAccountJson<{
    deviceId?: unknown;
    token?: unknown;
  }>(
    USER_DEVICE_PAIR_PATH,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: phoneName(), platform: "android", pairingKey }),
    },
    {},
  );
  if (writes !== generation) throw new Error(t`The server changed while starting the request`);
  if (!response.ok || typeof body.deviceId !== "string" || typeof body.token !== "string") {
    // A reused key may belong to another sign-in, so a refusal starts over with a new one. Only a
    // fresh key's refusal means the phone limit.
    if (response.status === 401 || response.status === 409) await store(null);
    if (response.status === 409 && reusedKey && !retried) return pairThisPhone(true);
    throw httpError(
      response.status === 409
        ? t`Remove a phone before adding another`
        : t`Could not pair this phone`,
      response,
    );
  }
  if (currentApiBase() !== apiBase)
    throw new Error(t`The server changed while starting the request`);
  await store({ apiBase, pairingKey, deviceId: body.deviceId, token: body.token });
  return { deviceId: body.deviceId, token: body.token };
}

/** What the server holds for this phone, and whether Android still lets the app read usage. */
export async function readThisPhone(): Promise<ThisPhone> {
  const paired = await loadPhoneCredential();
  const state = paired ? await rpc("devices/phone", { deviceToken: paired.token }) : NOT_PAIRED;
  if (paired && !state.paired) await forget(paired);
  return { ...state, usageAccess: hasUsageAccess() };
}

/** Turning the grant on pairs this phone first; a pairing the server no longer knows is replaced. */
export async function setAppUsageGrant(granted: boolean, send: SaveSend): Promise<DevicePhone> {
  const paired = granted ? await pairThisPhone() : await loadPhoneCredential();
  if (!paired) return NOT_PAIRED;
  const grant = (deviceToken: string) =>
    send("devices/grant", { deviceToken, action: APP_USAGE_TODAY, granted });
  const state = await grant(paired.token);
  if (state.paired) return state;
  await forget(paired);
  return granted ? grant((await pairThisPhone()).token) : state;
}
