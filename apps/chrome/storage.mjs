export const STORAGE_KEY = "rakazoBrowserSyncConfig";
export const ORIGINS_KEY = "rakazoBrowserSyncOrigins";
export const HASHES_KEY = "rakazoBrowserSyncHashes";
export const PENDING_KEY = "rakazoBrowserSyncPending";
export const RETRY_COUNT_KEY = "rakazoBrowserSyncRetryCount";
export const FLUSH_ALARM_NAME = "rakazo-browser-sync-flush";
export const STORAGE_REFRESH_ALARM_NAME = "rakazo-browser-sync-storage-refresh";
export const COOKIE_DEBOUNCE_MS = 1200;

const STORAGE_REFRESH_PERIOD_MINUTES = 5;
const MAX_PENDING_RETRIES = 8;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;

const UTF8 = new TextEncoder();

let queueMutationChain = Promise.resolve();

export function utf8ByteLength(value) {
  return UTF8.encode(JSON.stringify(value)).byteLength;
}

export function enqueueQueueMutation(fn) {
  const next = queueMutationChain.then(fn, fn);
  queueMutationChain = next.catch(() => undefined);
  return next;
}

export async function syncAlarmState(config) {
  // Keep the refresh alarm active while connected (including while paused) so a server-side
  // Resume in Settings is picked up automatically without reopening the popup.
  if (config?.token && !config.pendingDisconnect) {
    const existing = await chrome.alarms.get(STORAGE_REFRESH_ALARM_NAME);
    if (!existing) {
      chrome.alarms.create(STORAGE_REFRESH_ALARM_NAME, {
        periodInMinutes: STORAGE_REFRESH_PERIOD_MINUTES,
      });
    }
  } else {
    await chrome.alarms.clear(STORAGE_REFRESH_ALARM_NAME);
  }
}

export async function updateBadge(config, lastError) {
  if (!config?.token) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }
  if (config.pendingDisconnect || lastError) {
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#b91c1c" });
    return;
  }
  if (config.paused) {
    await chrome.action.setBadgeText({ text: "||" });
    await chrome.action.setBadgeBackgroundColor({ color: "#52525b" });
    return;
  }
  await chrome.action.setBadgeText({ text: "ON" });
  await chrome.action.setBadgeBackgroundColor({ color: "#18181b" });
}

export async function loadConfig() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return result[STORAGE_KEY] ?? null;
}

export async function loadKnownOrigins() {
  const result = await chrome.storage.local.get(ORIGINS_KEY);
  return result[ORIGINS_KEY] ?? {};
}

export async function rememberOrigin(siteKey, origin) {
  if (!siteKey || !origin) return;
  const origins = await loadKnownOrigins();
  if (origins[siteKey] !== origin) {
    origins[siteKey] = origin;
    await chrome.storage.local.set({ [ORIGINS_KEY]: origins });
  }
}

export async function loadPayloadHashes() {
  const result = await chrome.storage.local.get(HASHES_KEY);
  return result[HASHES_KEY] ?? {};
}

export async function savePayloadHashes(hashes) {
  await chrome.storage.local.set({ [HASHES_KEY]: hashes });
}

export async function loadPendingQueue() {
  const result = await chrome.storage.local.get(PENDING_KEY);
  return result[PENDING_KEY] ?? {};
}

export async function savePendingQueue(queue) {
  await chrome.storage.local.set({ [PENDING_KEY]: queue });
}

export async function resetPendingRetry() {
  await chrome.storage.local.remove(RETRY_COUNT_KEY);
}

export async function schedulePendingRetry() {
  const result = await chrome.storage.local.get(RETRY_COUNT_KEY);
  const attempts = Number(result[RETRY_COUNT_KEY] ?? 0) + 1;
  if (attempts > MAX_PENDING_RETRIES) return false;
  await chrome.storage.local.set({ [RETRY_COUNT_KEY]: attempts });
  const delayMs = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
  chrome.alarms.create(FLUSH_ALARM_NAME, { when: Date.now() + delayMs });
  return true;
}

export async function digestPayload(payload) {
  const bytes = UTF8.encode(JSON.stringify(payload));
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function apiRequest(config, path, options = {}) {
  const response = await fetch(`${config.apiUrl}${path}`, {
    method: options.method ?? "GET",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const err = new Error(data?.error || `Request failed (${response.status})`);
    err.status = response.status;
    throw err;
  }
  return data;
}

/**
 * Reconcile server state into local config while enforcing Chrome-side consent authority:
 * the server may pause, revoke, narrow allowedHosts, or add excludedHosts, but may NEVER
 * silently expand Chrome's upload scope (e.g. switching allowlist -> all or adding allowedHosts).
 */
export function reconcileServerNarrowing(localConfig, serverConn, spaceName) {
  const localAllowed = Array.isArray(localConfig.allowedHosts) ? localConfig.allowedHosts : [];
  const serverAllowedSet = new Set(
    Array.isArray(serverConn.allowedHosts) ? serverConn.allowedHosts : [],
  );
  const narrowedAllowed = localAllowed.filter((host) => serverAllowedSet.has(host));
  const mergedExcluded = [
    ...new Set([
      ...(Array.isArray(localConfig.excludedHosts) ? localConfig.excludedHosts : []),
      ...(Array.isArray(serverConn.excludedHosts) ? serverConn.excludedHosts : []),
    ]),
  ].sort();
  // Never accept a server-initiated upgrade from "allowlist" to "all".
  const nextMode = localConfig.mode === "all" && serverConn.mode === "all" ? "all" : "allowlist";
  return {
    ...localConfig,
    spaceName: spaceName || localConfig.spaceName || "",
    mode: nextMode,
    allowedHosts: narrowedAllowed,
    excludedHosts: mergedExcluded,
    paused: Boolean(serverConn.paused) || Boolean(localConfig.pendingDisconnect),
  };
}
