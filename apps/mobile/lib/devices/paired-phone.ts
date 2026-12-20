import { t } from "@lingui/core/macro";
import type { DevicePhone } from "@rakazo/contracts";
import { APP_USAGE_TODAY, DevicePhoneSchema, USER_DEVICE_PAIR_PATH } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as SecureStore from "expo-secure-store";
import type * as ReactNative from "react-native";
import * as z from "zod";
import {
  captureApiRequestContext,
  clearStoredValue,
  currentApiBase,
  fetchAuthenticatedAccountJson,
  httpError,
  isServerReachable,
  rpc,
  subscribeApiBase,
  subscribeServerReachable,
  writeStoredValue,
} from "../api/api";
import {
  forgetServerSession,
  loadServerSession,
  parkedAccountsForRestore,
} from "../api/server-sessions";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  registerSessionDiskCache,
  sessionSwitchInProgress,
  snapshotSessionToken,
  subscribeSessionGeneration,
} from "../api/session";
import { matchesStoredLogin } from "../artifacts/artifact-cache-session";
import type { SaveSend } from "../query/query";

const STORAGE_KEY = "rakazo.paired_phone";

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
let confirmed = false;
let loading: Promise<boolean> | undefined;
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

// Only a parked copy of the current login can complete an interrupted switch.
// An unread store is different from no copy.
async function parkedPhone(apiBase: string) {
  const active = await snapshotSessionToken();
  if (!active.ok) return undefined;
  if (!active.value) return null;
  // Before the first account response a switch keeps the login under the server alone.
  const accounts = await parkedAccountsForRestore();
  const users = accounts?.filter((entry) => entry.apiBase === apiBase).map((entry) => entry.userId);
  for (const userId of ["", ...(users ?? [])]) {
    const kept = await loadServerSession(apiBase, userId);
    if (!kept.ok) return undefined;
    if (!kept.value?.phone) continue;
    const phone = parseStored(kept.value.phone);
    if (phone?.apiBase !== apiBase) continue;
    const matches = await matchesStoredLogin(
      active.value,
      kept.value.token,
      kept.value.phoneNamespace,
    );
    if (matches === undefined) return undefined;
    if (matches) return { userId, phone };
  }
  return accounts ? null : undefined;
}

// A failed clear and write can leave another login's phone on the same server.
// Resolve both stores before publishing a snapshot, even if the slot looks usable.
async function readStoredPhone(): Promise<boolean> {
  const generation = currentSessionGeneration();
  const apiBase = currentApiBase();
  const read = await bestEffort("read the paired phone", SecureStore.getItemAsync(STORAGE_KEY));
  if (writes) return true;
  if (read === undefined) return false;
  const slot = parseStored(read);
  const kept = await parkedPhone(apiBase);
  if (kept === undefined || writes || generation !== currentSessionGeneration()) return false;
  // The active copy can have a later pairing response for the same key.
  if (
    kept &&
    (slot?.apiBase !== apiBase ||
      slot.pairingKey !== kept.phone.pairingKey ||
      (!slot.token && kept.phone.token))
  ) {
    if (!(await persist(kept.phone)) || writes || generation !== currentSessionGeneration())
      return false;
    stored = kept.phone;
  } else {
    stored = slot;
  }
  if (kept) await forgetServerSession(apiBase, kept.userId);
  return true;
}

function load(): Promise<boolean> {
  if (writes) return Promise.resolve(true);
  loading ??= readStoredPhone().then((ok) => {
    if (!ok) loading = undefined;
    return ok;
  });
  return loading;
}

export async function snapshotPhone(
  apiBase: string,
): Promise<{ ok: true; value?: string } | { ok: false }> {
  if (!(await load())) return { ok: false };
  return { ok: true, value: stored?.apiBase === apiBase ? JSON.stringify(stored) : undefined };
}

/** Publish an unconfirmed phone immediately. Its backup stays until the queued write lands. */
export async function restoreParkedPhone(raw: string): Promise<boolean> {
  const phone = parseStored(raw);
  if (!phone || phone.apiBase !== currentApiBase()) return true;
  writes += 1;
  stored = phone;
  confirmed = false;
  const saved = persist(phone);
  if (listeners.size) checkPhone();
  return saved;
}

// A slow write must not restore a pairing cleared by sign-out.
let saving = Promise.resolve(true);
function persist(next: Stored | null) {
  saving = saving.then(() =>
    next ? writeStoredValue(STORAGE_KEY, JSON.stringify(next)) : clearStoredValue(STORAGE_KEY),
  );
  return saving;
}

async function store(next: Stored | null) {
  writes += 1;
  stored = next;
  confirmed = !!next?.token;
  const saved = persist(next);
  notify();
  // A pairing kept only in memory is lost on restart, so the save fails instead.
  if (!(await saved) && next) {
    if (stored === next) {
      stored = null;
      notify();
    }
    throw new Error(t`Could not pair this phone`);
  }
}

/** A credential pairs this phone with one server's sign-in only. */
function credential(): PhoneCredential | null {
  return confirmed && stored?.deviceId && stored.token && stored.apiBase === currentApiBase()
    ? { deviceId: stored.deviceId, token: stored.token }
    : null;
}

// A disk record can survive a failed wipe. The runtime must wait until this sign-in
// confirms the pairing with the server.
let checking: { phone: Stored; generation: number; done: Promise<void> } | undefined;

async function confirmPhone(phone: Stored, token: string) {
  const requestContext = await captureApiRequestContext(null);
  if (
    stored !== phone ||
    requestContext.apiBase !== phone.apiBase ||
    !requestContext.headers.authorization
  )
    return;
  const state = DevicePhoneSchema.parse(
    await rpc("devices/phone", { deviceToken: token }, { requestContext }),
  );
  if (stored !== phone || requestContext.sessionGeneration !== currentSessionGeneration()) return;
  if (!state.paired) {
    await store(null);
    return;
  }
  confirmed = true;
  notify();
}

export async function loadPhoneCredential(): Promise<PhoneCredential | null> {
  const generation = currentSessionGeneration();
  if (!(await load())) throw new Error(t`Something went wrong. Try again.`);
  if (generation !== currentSessionGeneration()) return null;
  const phone = stored;
  if (!confirmed && phone?.token && phone.deviceId && phone.apiBase === currentApiBase()) {
    if (checking?.phone !== phone || checking.generation !== generation) {
      const done = confirmPhone(phone, phone.token).finally(() => {
        if (checking?.done === done) checking = undefined;
      });
      checking = { phone, generation, done };
    }
    await checking.done;
  }
  return generation === currentSessionGeneration() ? credential() : null;
}

function checkPhone() {
  if (
    !confirmed &&
    isServerReachable() &&
    currentReadySessionGeneration() === currentSessionGeneration()
  )
    void bestEffort("confirm this phone", loadPhoneCredential());
}

export function subscribePhoneCredential(listener: () => void): () => void {
  listeners.add(listener);
  const unfollow = subscribeApiBase(listener);
  const stopNetwork = subscribeServerReachable(() => checkPhone());
  const stopSession = subscribeSessionGeneration(() => checkPhone());
  checkPhone();
  return () => {
    listeners.delete(listener);
    unfollow();
    stopNetwork();
    stopSession();
  };
}

export function phoneCredentialId(): string | null {
  return credential()?.deviceId ?? null;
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
  const { Platform }: typeof ReactNative = require("react-native");
  const model = (Platform.constants as { Model?: unknown }).Model;
  return (typeof model === "string" && model.trim() ? model.trim() : "Phone").slice(0, 128);
}

function requireCurrentLogin(owner: number, version = writes) {
  if (owner !== currentSessionGeneration() || sessionSwitchInProgress() || version !== writes)
    throw new Error(t`Could not save`);
}

async function pairThisPhone(owner: number, retried = false): Promise<PhoneCredential> {
  const existing = await loadPhoneCredential();
  requireCurrentLogin(owner);
  if (existing) return existing;
  const apiBase = currentApiBase();
  if (stored?.apiBase === apiBase && stored.token) throw new Error(t`Could not save`);
  const reusedKey = stored?.apiBase === apiBase && !stored.token;
  if (!reusedKey) {
    // If cleanup failed after a restore, its obsolete copy must not replace a new
    // pairing on the next launch. Only retire a copy of the active sign-in.
    const before = writes;
    const kept = await parkedPhone(apiBase);
    requireCurrentLogin(owner, before);
    if (kept === undefined || (kept && !(await forgetServerSession(apiBase, kept.userId))))
      throw new Error(t`Could not pair this phone`);
    requireCurrentLogin(owner, before);
  }
  const pairingKey = reusedKey && stored ? stored.pairingKey : newPairingKey();
  const pending = { apiBase, pairingKey };
  await store(pending);
  requireCurrentLogin(owner);
  if (stored !== pending) throw new Error(t`Could not save`);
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
  if (writes !== generation || owner !== currentSessionGeneration())
    throw new Error(t`The server changed while starting the request`);
  if (!response.ok || typeof body.deviceId !== "string" || typeof body.token !== "string") {
    // A reused key may belong to another sign-in, so a refusal starts over with a new one. Only a
    // fresh key's refusal means the phone limit.
    if (response.status === 401 || response.status === 409) await store(null);
    if (response.status === 409 && reusedKey && !retried) return pairThisPhone(owner, true);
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

async function readPairedPhone(): Promise<DevicePhone> {
  const owner = currentSessionGeneration();
  const paired = await loadPhoneCredential();
  if (!paired || owner !== currentSessionGeneration()) return NOT_PAIRED;
  const requestContext = await captureApiRequestContext(null);
  if (paired.token !== credential()?.token) return NOT_PAIRED;
  const state = await rpc("devices/phone", { deviceToken: paired.token }, { requestContext });
  if (owner !== currentSessionGeneration() || paired.token !== credential()?.token)
    return NOT_PAIRED;
  if (!state.paired) await forget(paired);
  return state;
}

/** What the server holds for this phone, and whether Android still lets the app read usage. */
export async function readThisPhone(): Promise<ThisPhone> {
  const state = await readPairedPhone();
  return { ...state, usageAccess: (await import("./app-usage")).hasUsageAccess() };
}

/** Turning the grant on pairs this phone first; a pairing the server no longer knows is replaced. */
export async function setAppUsageGrant(granted: boolean, send: SaveSend): Promise<DevicePhone> {
  const owner = currentSessionGeneration();
  const paired = granted ? await pairThisPhone(owner) : await loadPhoneCredential();
  if (!paired) return NOT_PAIRED;
  const grant = async (deviceToken: string) => {
    requireCurrentLogin(owner);
    if (credential()?.token !== deviceToken) throw new Error(t`Could not save`);
    const saved = await send("devices/grant", {
      deviceToken,
      action: APP_USAGE_TODAY,
      granted,
    });
    if (owner !== currentSessionGeneration() || credential()?.token !== deviceToken)
      throw new Error(t`Could not save`);
    if (saved.paired && saved.grants.includes(APP_USAGE_TODAY) !== granted)
      throw new Error(t`Could not save`);
    return saved;
  };
  const state = await grant(paired.token);
  if (state.paired) return state;
  await forget(paired);
  return granted ? grant((await pairThisPhone(owner)).token) : state;
}
