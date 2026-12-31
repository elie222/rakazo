import { captureOriginStorage } from "./capture.mjs";
import {
  cookieDomainAppliesToSite,
  cookieDomainCrossesExcluded,
  decodeConnectionCode,
  hostMatchesList,
  hostnameOf,
  isLoopbackHost,
  isSiteAllowed,
  mapChromeCookie,
  normalizeHost,
  originFromUrl,
  siteKeyFromUrl,
} from "./site-policy.mjs";
import {
  apiRequest,
  COOKIE_DEBOUNCE_MS,
  digestPayload,
  enqueueQueueMutation,
  FLUSH_ALARM_NAME,
  HASHES_KEY,
  loadConfig,
  loadKnownOrigins,
  loadPayloadHashes,
  loadPendingQueue,
  ORIGINS_KEY,
  PENDING_KEY,
  RETRY_COUNT_KEY,
  reconcileServerNarrowing,
  rememberOrigin,
  updateBadge as renderBadge,
  resetPendingRetry,
  STORAGE_KEY,
  STORAGE_REFRESH_ALARM_NAME,
  savePayloadHashes,
  savePendingQueue,
  schedulePendingRetry,
  syncAlarmState,
  utf8ByteLength,
} from "./storage.mjs";

const MAX_UPLOAD_BATCH_SITES = 15;
const MAX_UPLOAD_BATCH_BYTES = 1_500_000;
/** Keep individual serialized site payloads below the server's 600 KiB limit. */
const MAX_SINGLE_SITE_BYTES = 580 * 1024;

let syncing = false;
let lastError = "";
// Opening the popup reads the status, so that read's own error is kept apart from a sync error.
let statusError = "";
let cachedStatus = null;
let flushTimer = null;
let activeFlushPromise = null;
let flushAgain = false;
let uploadQueue = Promise.resolve();

function enqueueUpload(fn) {
  const next = uploadQueue.then(fn, fn);
  uploadQueue = next.catch(() => undefined);
  return next;
}

async function saveConfig(config) {
  if (!config) {
    await chrome.storage.local.remove([
      STORAGE_KEY,
      ORIGINS_KEY,
      HASHES_KEY,
      PENDING_KEY,
      RETRY_COUNT_KEY,
    ]);
  } else {
    await chrome.storage.local.set({ [STORAGE_KEY]: config });
  }
  await syncAlarmState(config);
  await updateBadge(config);
}

function updateBadge(config) {
  return renderBadge(config, lastError || statusError);
}

async function tryCompletePendingDisconnect(config) {
  if (!config?.token || !config.pendingDisconnect) return false;
  try {
    await apiRequest(config, "/api/browser-sync/disconnect", { method: "POST" });
    await chrome.alarms.clear(FLUSH_ALARM_NAME);
    cachedStatus = null;
    lastError = "";
    await saveConfig(null);
    return true;
  } catch (error) {
    if (error.status === 401) {
      await chrome.alarms.clear(FLUSH_ALARM_NAME);
      cachedStatus = null;
      lastError = "";
      await saveConfig(null);
      return true;
    }
    lastError =
      error.status === 403
        ? "Browser sync is disabled on this server. Disconnect stays pending until the server confirms revocation."
        : "Could not reach Rakazo to finish disconnecting. Sync stays paused until revocation succeeds.";
    await schedulePendingRetry();
    await updateBadge(config);
    return false;
  }
}

async function refreshServerStatus(config) {
  statusError = "";
  if (!config?.token) return null;
  if (config.pendingDisconnect) {
    const finished = await tryCompletePendingDisconnect(config);
    return finished ? null : { config, status: cachedStatus };
  }
  try {
    const status = await apiRequest(config, "/api/browser-sync/status");
    cachedStatus = status;
    const conn = status.connection;
    if (conn) {
      const merged = reconcileServerNarrowing(config, conn, status.spaceName);
      await saveConfig(merged);
      const origins = await loadKnownOrigins();
      let changed = false;
      for (const site of status.sites ?? []) {
        if (site.siteKey && site.origin && origins[site.siteKey] !== site.origin) {
          origins[site.siteKey] = site.origin;
          changed = true;
        }
      }
      if (changed) await chrome.storage.local.set({ [ORIGINS_KEY]: origins });
      return { config: merged, status };
    }
    await updateBadge(config);
    return { config, status };
  } catch (error) {
    if (error.status === 401) {
      lastError = error.message;
      await chrome.alarms.clear(FLUSH_ALARM_NAME);
      await saveConfig(null);
      cachedStatus = null;
      return null;
    }
    statusError = error.message;
    await updateBadge(config);
    throw error;
  }
}

async function captureTabStorage(tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: captureOriginStorage,
    });
    if (result?.result?.origin) {
      return result.result;
    }
  } catch {
    // Tab may be restricted, closed, or navigating.
  }
  return null;
}

function candidateCookieDomains(host) {
  const clean = host.replace(/^\[|\]$/g, "");
  if (!clean) return [];
  // IPv4 / IPv6 literals and single-label hosts (e.g. localhost) have no parent cookie domains.
  if (clean.includes(":") || /^\d+(?:\.\d+){3}$/.test(clean) || !clean.includes(".")) {
    return [clean];
  }
  const labels = clean.split(".");
  const domains = [];
  for (let i = 0; i <= labels.length - 2; i += 1) {
    domains.push(labels.slice(i).join("."));
  }
  return domains;
}

/**
 * Collect all cookies (including path-scoped and parent-domain SSO cookies) applicable to
 * `siteKey` & `origin`, while strictly excluding sibling subdomains and any parent cookie whose
 * scope crosses `excludedHosts`.
 */
async function collectCookiesForSite(siteKey, origin, excludedHosts) {
  const seen = new Map();
  const host = hostnameOf(siteKey);
  if (!host) return [];
  const isHttp = origin.startsWith("http://");
  for (const domain of candidateCookieDomains(host)) {
    try {
      const cookies = await chrome.cookies.getAll({ domain });
      for (const cookie of cookies) {
        if (!cookieDomainAppliesToSite(cookie.domain, siteKey, Boolean(cookie.hostOnly))) continue;
        if (cookieDomainCrossesExcluded(cookie.domain, excludedHosts, Boolean(cookie.hostOnly))) {
          continue;
        }
        if (cookie.secure && isHttp) continue;
        const key = `${cookie.domain}|${cookie.path}|${cookie.name}`;
        if (!seen.has(key)) seen.set(key, mapChromeCookie(cookie));
      }
    } catch {
      // Ignore invalid domain queries.
    }
  }
  return [...seen.values()];
}

async function findOpenTabForSite(siteKey) {
  const tabs = await chrome.tabs.query({});
  return tabs.find((tab) => tab.id !== undefined && siteKeyFromUrl(tab.url) === siteKey) ?? null;
}

async function buildSitePayload(siteKey, explicitOrigin, explicitTabId, config) {
  if (!isSiteAllowed(siteKey, config)) return null;
  let tab = null;
  if (explicitTabId !== undefined) {
    try {
      const found = await chrome.tabs.get(explicitTabId);
      if (siteKeyFromUrl(found.url) === siteKey) tab = found;
    } catch {
      tab = null;
    }
  }
  if (!tab) tab = await findOpenTabForSite(siteKey);
  const knownOrigins = await loadKnownOrigins();
  const expectedOrigin =
    explicitOrigin ||
    (tab ? originFromUrl(tab.url) : null) ||
    knownOrigins[siteKey] ||
    cachedStatus?.sites?.find((s) => s.siteKey === siteKey)?.origin ||
    `https://${siteKey}`;

  let captured = null;
  if (tab?.id !== undefined) {
    captured = await captureTabStorage(tab.id);
    if (captured?.origin) {
      // Guard against tab navigation racing with executeScript: verify captured origin matches siteKey & policy.
      const capturedSiteKey = siteKeyFromUrl(captured.origin);
      if (capturedSiteKey !== siteKey || !isSiteAllowed(capturedSiteKey, config)) {
        return null;
      }
    }
  }
  const finalOrigin = captured?.origin || expectedOrigin;
  const finalSiteKey = siteKeyFromUrl(finalOrigin);
  if (finalSiteKey !== siteKey || !isSiteAllowed(finalSiteKey, config)) {
    return null;
  }
  await rememberOrigin(siteKey, finalOrigin);

  const cookies = await collectCookiesForSite(siteKey, finalOrigin, config.excludedHosts ?? []);
  // Omit localStorage/indexedDB when no open tab was captured so the server preserves prior storage.
  return {
    siteKey,
    origin: finalOrigin,
    cookies,
    ...(captured
      ? {
          localStorage: captured.localStorage ?? [],
          indexedDB: captured.indexedDB ?? [],
          storageComplete: captured.storageComplete !== false,
        }
      : {}),
  };
}

function chunkPayloads(payloads) {
  const batches = [];
  const oversized = [];
  let current = [];
  let bytes = 0;
  for (const item of payloads) {
    const size = utf8ByteLength(item);
    if (size > MAX_SINGLE_SITE_BYTES) {
      oversized.push(item.siteKey);
      continue;
    }
    if (
      current.length > 0 &&
      (current.length >= MAX_UPLOAD_BATCH_SITES || bytes + size > MAX_UPLOAD_BATCH_BYTES)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return { batches, oversized };
}

async function pushSites(config, payloads, { force = false } = {}) {
  if (!config?.token || config.paused || config.pendingDisconnect || payloads.length === 0) {
    return cachedStatus;
  }
  return enqueueUpload(async () => {
    const latestConfig = await loadConfig();
    if (!latestConfig?.token || latestConfig.paused || latestConfig.pendingDisconnect) {
      return cachedStatus;
    }
    const hashes = await loadPayloadHashes();
    const changed = [];
    const candidateHashes = new Map();
    for (const payload of payloads) {
      if (!isSiteAllowed(payload.siteKey, latestConfig)) continue;
      const hash = await digestPayload(payload);
      if (force || hashes[payload.siteKey] !== hash) {
        changed.push(payload);
        candidateHashes.set(payload.siteKey, hash);
      }
    }
    if (changed.length === 0) return cachedStatus;

    const { batches, oversized } = chunkPayloads(changed);
    if (batches.length === 0) {
      if (oversized.length > 0) {
        lastError = `Skipped ${oversized.join(", ")}: session data exceeds 600 KiB limit.`;
        await updateBadge(latestConfig);
      }
      return cachedStatus;
    }

    syncing = true;
    try {
      let latest = cachedStatus;
      const committedHashes = { ...hashes };
      for (const batch of batches) {
        latest = await apiRequest(latestConfig, "/api/browser-sync/sites", {
          method: "PUT",
          body: { sites: batch },
        });
        // Checkpoint hashes per batch so a later batch failure never re-uploads completed batches.
        for (const item of batch) {
          const hash = candidateHashes.get(item.siteKey);
          if (hash) committedHashes[item.siteKey] = hash;
        }
        await savePayloadHashes(committedHashes);
      }
      cachedStatus = latest;
      statusError = "";
      lastError =
        oversized.length > 0
          ? `Skipped ${oversized.join(", ")}: session data exceeds 600 KiB limit.`
          : "";
      await updateBadge(latestConfig);
      return latest;
    } catch (error) {
      if (error.status === 401) {
        await chrome.alarms.clear(FLUSH_ALARM_NAME);
        await saveConfig(null);
        cachedStatus = null;
      }
      lastError = error.message;
      await updateBadge(latestConfig);
      throw error;
    } finally {
      syncing = false;
    }
  });
}

async function syncSingleSite(siteKey, explicitOrigin, explicitTabId, options = {}) {
  const config = await loadConfig();
  if (!config?.token || config.paused || config.pendingDisconnect) return null;
  if (!isSiteAllowed(siteKey, config)) return null;
  const payload = await buildSitePayload(siteKey, explicitOrigin, explicitTabId, config);
  if (!payload) return null;
  const hasStorage =
    (payload.localStorage?.length ?? 0) > 0 || (payload.indexedDB?.length ?? 0) > 0;
  if (payload.cookies.length === 0 && !hasStorage && !options.allowEmpty) {
    return null;
  }
  return pushSites(config, [payload], { force: Boolean(options.force) });
}

/**
 * Persist pending site sync work to chrome.storage.local so MV3 service worker suspension never
 * drops cookie/tab updates, and wake with a one-shot debounce alarm + bounded retry backoff on outage.
 */
async function enqueuePendingSiteSync(siteKey, origin, tabId, options = {}) {
  await enqueueQueueMutation(async () => {
    const queue = await loadPendingQueue();
    const prev = queue[siteKey];
    queue[siteKey] = {
      origin: origin ?? prev?.origin ?? null,
      tabId: tabId ?? prev?.tabId ?? null,
      allowEmpty: Boolean(options.allowEmpty) || Boolean(prev?.allowEmpty),
      version: crypto.randomUUID(),
    };
    await savePendingQueue(queue);
    await resetPendingRetry();
  });

  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushPendingQueue().catch(() => undefined);
  }, COOKIE_DEBOUNCE_MS);
  // One-shot alarm guarantees flush even if Chrome suspends the service worker before setTimeout fires.
  chrome.alarms.create(FLUSH_ALARM_NAME, { when: Date.now() + COOKIE_DEBOUNCE_MS + 500 });
}

async function runPendingQueueFlushOnce() {
  const config = await loadConfig();
  if (!config?.token || config.paused || config.pendingDisconnect) {
    return;
  }
  const queue = await enqueueQueueMutation(() => loadPendingQueue());
  const entries = Object.entries(queue);
  if (entries.length === 0) {
    await resetPendingRetry();
    return;
  }
  const hashes = await loadPayloadHashes();
  const previouslySyncedKeys = new Set([
    ...Object.keys(hashes),
    ...(cachedStatus?.sites ?? []).map((s) => s.siteKey),
  ]);
  const payloads = [];
  const processedKeys = new Set();
  for (const [siteKey, info] of entries) {
    if (!isSiteAllowed(siteKey, config)) {
      processedKeys.add(siteKey);
      continue;
    }
    const payload = await buildSitePayload(siteKey, info.origin, info.tabId ?? undefined, config);
    if (!payload) continue;
    const hasStorage =
      (payload.localStorage?.length ?? 0) > 0 || (payload.indexedDB?.length ?? 0) > 0;
    if (
      payload.cookies.length > 0 ||
      hasStorage ||
      info.allowEmpty ||
      previouslySyncedKeys.has(siteKey)
    ) {
      payloads.push(payload);
    }
    processedKeys.add(siteKey);
  }
  if (payloads.length > 0) {
    try {
      await pushSites(config, payloads);
    } catch (error) {
      if (error?.status !== 401 && error?.status !== 409) {
        await schedulePendingRetry();
      }
      throw error;
    }
  }
  await resetPendingRetry();
  // Remove only entries whose unique version matches what we captured, preserving newer updates.
  await enqueueQueueMutation(async () => {
    const latestQueue = await loadPendingQueue();
    let changed = false;
    for (const key of processedKeys) {
      const orig = queue[key];
      const curr = latestQueue[key];
      if (curr && curr.version === orig?.version) {
        delete latestQueue[key];
        changed = true;
      }
    }
    if (changed) await savePendingQueue(latestQueue);
  });
}

function flushPendingQueue() {
  if (activeFlushPromise) {
    flushAgain = true;
    return activeFlushPromise;
  }
  activeFlushPromise = (async () => {
    try {
      do {
        flushAgain = false;
        await runPendingQueueFlushOnce();
      } while (flushAgain);
    } finally {
      activeFlushPromise = null;
    }
  })();
  return activeFlushPromise;
}

async function syncOpenAllowedTabs() {
  const config = await loadConfig();
  if (!config?.token || config.paused || config.pendingDisconnect) return;
  const hashes = await loadPayloadHashes();
  const previouslySyncedKeys = new Set([
    ...Object.keys(hashes),
    ...(cachedStatus?.sites ?? []).map((s) => s.siteKey),
  ]);
  const targets = new Map();
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    const key = siteKeyFromUrl(tab.url);
    const origin = originFromUrl(tab.url);
    if (key && origin && isSiteAllowed(key, config) && !targets.has(key)) {
      targets.set(key, { origin, tabId: tab.id });
    }
  }
  const payloads = [];
  for (const [siteKey, info] of targets.entries()) {
    const payload = await buildSitePayload(siteKey, info.origin, info.tabId, config);
    if (!payload) continue;
    const hasStorage =
      (payload.localStorage?.length ?? 0) > 0 || (payload.indexedDB?.length ?? 0) > 0;
    if (payload.cookies.length > 0 || hasStorage || previouslySyncedKeys.has(siteKey)) {
      payloads.push(payload);
    }
  }
  if (payloads.length === 0) return;
  // pushSites deduplicates by SHA-256 hash so unchanged storage triggers zero network traffic.
  await pushSites(config, payloads);
}

async function syncAllAllowedSites({ force = false } = {}) {
  const config = await loadConfig();
  if (!config?.token || config.paused || config.pendingDisconnect) return cachedStatus;
  const knownOrigins = await loadKnownOrigins();
  const hashes = await loadPayloadHashes();
  const previouslySyncedKeys = new Set([
    ...Object.keys(hashes),
    ...(cachedStatus?.sites ?? []).map((s) => s.siteKey),
  ]);
  const targets = new Map();
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    const key = siteKeyFromUrl(tab.url);
    const origin = originFromUrl(tab.url);
    if (key && origin && isSiteAllowed(key, config) && !targets.has(key)) {
      targets.set(key, { origin, tabId: tab.id });
    }
  }
  if (config.mode === "allowlist") {
    for (const host of config.allowedHosts ?? []) {
      const key = normalizeHost(host);
      if (key && isSiteAllowed(key, config) && !targets.has(key)) {
        const existingOrigin =
          knownOrigins[key] || cachedStatus?.sites?.find((s) => s.siteKey === key)?.origin;
        targets.set(key, { origin: existingOrigin || `https://${key}`, tabId: undefined });
      }
    }
  }
  for (const siteKey of previouslySyncedKeys) {
    if (isSiteAllowed(siteKey, config) && !targets.has(siteKey)) {
      const existingOrigin =
        knownOrigins[siteKey] || cachedStatus?.sites?.find((s) => s.siteKey === siteKey)?.origin;
      targets.set(siteKey, { origin: existingOrigin || `https://${siteKey}`, tabId: undefined });
    }
  }
  const payloads = [];
  for (const [siteKey, info] of targets.entries()) {
    const payload = await buildSitePayload(siteKey, info.origin, info.tabId, config);
    if (!payload) continue;
    const hasStorage =
      (payload.localStorage?.length ?? 0) > 0 || (payload.indexedDB?.length ?? 0) > 0;
    // Propagate empty snapshots for previously synced sites so missed logouts clear stored credentials.
    if (payload.cookies.length > 0 || hasStorage || previouslySyncedKeys.has(siteKey)) {
      payloads.push(payload);
    }
  }
  if (payloads.length === 0) return cachedStatus;
  return pushSites(config, payloads, { force });
}

chrome.runtime.onInstalled.addListener(() => {
  void loadConfig().then(async (cfg) => {
    await syncAlarmState(cfg);
    await updateBadge(cfg);
    if (cfg?.pendingDisconnect) {
      await tryCompletePendingDisconnect(cfg);
    } else if (cfg?.token) {
      await flushPendingQueue().catch(() => undefined);
    }
  });
});

chrome.runtime.onStartup.addListener(() => {
  void loadConfig().then(async (cfg) => {
    await syncAlarmState(cfg);
    await updateBadge(cfg);
    if (cfg?.pendingDisconnect) {
      await tryCompletePendingDisconnect(cfg);
    } else if (cfg?.token) {
      const refreshed = await refreshServerStatus(cfg).catch(() => null);
      if (refreshed?.config && !refreshed.config.paused) {
        await flushPendingQueue().catch(() => undefined);
        await syncAllAllowedSites().catch(() => undefined);
      }
    }
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FLUSH_ALARM_NAME) {
    void loadConfig().then(async (cfg) => {
      if (cfg?.pendingDisconnect) {
        await tryCompletePendingDisconnect(cfg);
      } else {
        await flushPendingQueue().catch(() => undefined);
      }
    });
    return;
  }
  if (alarm.name === STORAGE_REFRESH_ALARM_NAME) {
    void loadConfig().then(async (cfg) => {
      if (!cfg?.token || cfg.pendingDisconnect) return;
      if (cfg.paused) {
        const refreshed = await refreshServerStatus(cfg).catch(() => null);
        if (refreshed?.config && !refreshed.config.paused) {
          await flushPendingQueue().catch(() => undefined);
          await syncAllAllowedSites().catch(() => undefined);
        }
      } else {
        await syncOpenAllowedTabs().catch(() => undefined);
      }
    });
  }
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  void loadConfig().then(async (config) => {
    if (!config?.token || config.paused || config.pendingDisconnect) return;
    const cookieHost = normalizeHost(changeInfo.cookie.domain);
    if (!cookieHost) return;
    if (
      cookieDomainCrossesExcluded(
        changeInfo.cookie.domain,
        config.excludedHosts ?? [],
        Boolean(changeInfo.cookie.hostOnly),
      )
    ) {
      return;
    }
    const knownOrigins = await loadKnownOrigins();
    const hashes = await loadPayloadHashes();
    const tabs = await chrome.tabs.query({});
    const matchedKeys = new Set();
    for (const tab of tabs) {
      const key = siteKeyFromUrl(tab.url);
      if (!key) continue;
      if (
        cookieDomainAppliesToSite(
          changeInfo.cookie.domain,
          key,
          Boolean(changeInfo.cookie.hostOnly),
        ) &&
        isSiteAllowed(key, config)
      ) {
        matchedKeys.add(key);
        await enqueuePendingSiteSync(key, originFromUrl(tab.url), tab.id, { allowEmpty: true });
      }
    }
    // Also update remembered, previously synced, and allowlisted sites whose tabs are closed
    // so parent-domain cookie rotations/logouts still update child-only allowlist snapshots.
    const fallbackScheme = changeInfo.cookie.secure ? "https" : "http";
    const candidateKeys = new Set([
      ...Object.keys(knownOrigins),
      ...Object.keys(hashes),
      ...(cachedStatus?.sites ?? []).map((s) => s.siteKey),
      ...(config.mode === "allowlist"
        ? (config.allowedHosts ?? []).map((h) => normalizeHost(h)).filter(Boolean)
        : []),
    ]);
    for (const key of candidateKeys) {
      if (!key || matchedKeys.has(key)) continue;
      if (
        cookieDomainAppliesToSite(
          changeInfo.cookie.domain,
          key,
          Boolean(changeInfo.cookie.hostOnly),
        ) &&
        isSiteAllowed(key, config)
      ) {
        matchedKeys.add(key);
        const origin =
          knownOrigins[key] ||
          cachedStatus?.sites?.find((s) => s.siteKey === key)?.origin ||
          `${fallbackScheme}://${key}`;
        await enqueuePendingSiteSync(key, origin, undefined, { allowEmpty: true });
      }
    }
    if (matchedKeys.size === 0 && isSiteAllowed(cookieHost, config)) {
      const origin = knownOrigins[cookieHost] || `${fallbackScheme}://${cookieHost}`;
      await enqueuePendingSiteSync(cookieHost, origin, undefined, { allowEmpty: true });
    }
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if ((changeInfo.status !== "complete" && !changeInfo.url) || !tab.url) return;
  const siteKey = siteKeyFromUrl(tab.url);
  const origin = originFromUrl(tab.url);
  if (!siteKey || !origin) return;
  void loadConfig().then(async (config) => {
    if (!config?.token || config.paused || config.pendingDisconnect) return;
    if (isSiteAllowed(siteKey, config)) {
      await enqueuePendingSiteSync(siteKey, origin, tabId);
    }
  });
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void loadConfig().then(async (config) => {
    if (!config?.token || config.paused || config.pendingDisconnect) return;
    try {
      const tab = await chrome.tabs.get(tabId);
      const siteKey = siteKeyFromUrl(tab.url);
      const origin = originFromUrl(tab.url);
      if (siteKey && origin && isSiteAllowed(siteKey, config)) {
        await enqueuePendingSiteSync(siteKey, origin, tabId);
      }
    } catch {
      // Tab closed.
    }
  });
});

chrome.windows?.onFocusChanged?.addListener(() => {
  void loadConfig().then(async (config) => {
    if (!config?.token || config.paused || config.pendingDisconnect) return;
    try {
      const tabs = await chrome.tabs.query({ active: true });
      for (const tab of tabs) {
        const siteKey = siteKeyFromUrl(tab.url);
        const origin = originFromUrl(tab.url);
        if (siteKey && origin && isSiteAllowed(siteKey, config)) {
          await enqueuePendingSiteSync(siteKey, origin, tab.id);
        }
      }
    } catch {
      // Window unavailable.
    }
  });
});

async function handleMessage(message) {
  if (message.type === "getState") {
    let config = await loadConfig();
    if (config?.token) {
      const refreshed = await refreshServerStatus(config).catch(() => null);
      if (refreshed) config = refreshed.config;
      else config = await loadConfig();
    }
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const currentSiteKey = siteKeyFromUrl(activeTab?.url);
    const currentOrigin = originFromUrl(activeTab?.url);
    return {
      connected: Boolean(config?.token),
      config,
      status: cachedStatus,
      currentTab: currentSiteKey
        ? {
            tabId: activeTab.id,
            url: activeTab.url,
            siteKey: currentSiteKey,
            origin: currentOrigin,
            allowed: isSiteAllowed(currentSiteKey, config),
          }
        : null,
      syncing,
      lastError: lastError || (config?.token ? statusError : ""),
    };
  }

  if (message.type === "connect") {
    let creds = null;
    if (message.connectionCode) {
      creds = decodeConnectionCode(message.connectionCode);
      if (!creds) throw new Error("Invalid connection code.");
    } else if (message.apiUrl && message.token) {
      const rawUrl = String(message.apiUrl).trim();
      const token = String(message.token).trim();
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        throw new Error("Enter a valid server URL and token.");
      }
      if (
        parsedUrl.username ||
        parsedUrl.password ||
        (parsedUrl.protocol !== "https:" &&
          !(parsedUrl.protocol === "http:" && isLoopbackHost(parsedUrl.hostname))) ||
        !token.startsWith("rks_")
      ) {
        throw new Error("Enter a valid HTTPS (or localhost) server URL and token.");
      }
      creds = { apiUrl: parsedUrl.origin, token, spaceName: "" };
    } else {
      throw new Error("Paste the connection code from Rakazo Settings.");
    }
    const status = await apiRequest(creds, "/api/browser-sync/status");
    const conn = status.connection;
    // Always start with an empty allowlist on newly approved pairing; never auto-upload until chosen in Chrome.
    const config = {
      apiUrl: creds.apiUrl,
      token: creds.token,
      spaceName: status.spaceName || creds.spaceName || "",
      mode: "allowlist",
      allowedHosts: [],
      excludedHosts: Array.isArray(conn?.excludedHosts) ? conn.excludedHosts : [],
      paused: Boolean(conn?.paused),
      pendingDisconnect: false,
    };
    cachedStatus = status;
    lastError = "";
    await saveConfig(config);
    return { ok: true, config, status: cachedStatus };
  }

  if (message.type === "toggleSite") {
    const config = await loadConfig();
    if (!config?.token || config.pendingDisconnect) throw new Error("Not connected.");
    const siteKey = normalizeHost(message.siteKey);
    if (!siteKey) throw new Error("Unsupported site.");
    let patch;
    if (message.enabled) {
      const remainingExcluded = (config.excludedHosts ?? []).filter((h) => h !== siteKey);
      const blockingAncestor = remainingExcluded.find((h) => hostMatchesList(siteKey, [h]));
      if (blockingAncestor) {
        throw new Error(
          `${siteKey} is covered by parent exclusion ${blockingAncestor}. Remove that exclusion first.`,
        );
      }
      patch =
        config.mode === "all"
          ? { excludedHosts: remainingExcluded }
          : {
              allowedHosts: [...new Set([...(config.allowedHosts ?? []), siteKey])],
              excludedHosts: remainingExcluded,
            };
    } else if (config.mode === "all") {
      patch = {
        excludedHosts: [...new Set([...(config.excludedHosts ?? []), siteKey])],
      };
    } else {
      const nextAllowed = (config.allowedHosts ?? []).filter((h) => h !== siteKey);
      const stillCoveredByParent = hostMatchesList(siteKey, nextAllowed);
      patch = {
        allowedHosts: nextAllowed,
        ...(stillCoveredByParent
          ? { excludedHosts: [...new Set([...(config.excludedHosts ?? []), siteKey])] }
          : {}),
      };
    }
    const status = await apiRequest(config, "/api/browser-sync/config", {
      method: "PATCH",
      body: patch,
    });
    const desiredConfig = {
      ...config,
      ...(patch.allowedHosts !== undefined ? { allowedHosts: patch.allowedHosts } : {}),
      ...(patch.excludedHosts !== undefined ? { excludedHosts: patch.excludedHosts } : {}),
    };
    const nextConfig = status.connection
      ? reconcileServerNarrowing(desiredConfig, status.connection, status.spaceName)
      : desiredConfig;
    cachedStatus = status;
    lastError = "";
    await saveConfig(nextConfig);
    if (message.enabled && !nextConfig.paused) {
      await syncSingleSite(siteKey, message.origin, message.tabId, {
        force: true,
        allowEmpty: false,
      });
    }
    return { ok: true, config: nextConfig, status: cachedStatus };
  }

  if (message.type === "setPaused") {
    const config = await loadConfig();
    if (!config?.token || config.pendingDisconnect) throw new Error("Not connected.");
    const status = await apiRequest(config, "/api/browser-sync/config", {
      method: "PATCH",
      body: { paused: Boolean(message.paused) },
    });
    const nextConfig = status.connection
      ? reconcileServerNarrowing(config, status.connection, status.spaceName)
      : { ...config, paused: Boolean(message.paused) };
    cachedStatus = status;
    lastError = "";
    await saveConfig(nextConfig);
    if (!nextConfig.paused) {
      await syncAllAllowedSites({ force: true }).catch(() => undefined);
    }
    return { ok: true, config: nextConfig, status: cachedStatus };
  }

  if (message.type === "setMode") {
    const config = await loadConfig();
    if (!config?.token || config.pendingDisconnect) throw new Error("Not connected.");
    const requestedMode = message.mode === "all" ? "all" : "allowlist";
    const status = await apiRequest(config, "/api/browser-sync/config", {
      method: "PATCH",
      body: { mode: requestedMode },
    });
    const desiredConfig = { ...config, mode: requestedMode };
    const nextConfig = status.connection
      ? reconcileServerNarrowing(desiredConfig, status.connection, status.spaceName)
      : desiredConfig;
    cachedStatus = status;
    lastError = "";
    await saveConfig(nextConfig);
    if (!nextConfig.paused) {
      await syncAllAllowedSites({ force: true }).catch(() => undefined);
    }
    return { ok: true, config: nextConfig, status: cachedStatus };
  }

  if (message.type === "removeSite") {
    const config = await loadConfig();
    if (!config?.token || config.pendingDisconnect) throw new Error("Not connected.");
    const siteKey = normalizeHost(message.siteKey);
    if (!siteKey) throw new Error("Invalid site.");
    const status = await apiRequest(
      config,
      `/api/browser-sync/sites/${encodeURIComponent(siteKey)}`,
      { method: "DELETE" },
    );
    const hashes = await loadPayloadHashes();
    delete hashes[siteKey];
    await savePayloadHashes(hashes);
    cachedStatus = status;
    lastError = "";
    const desiredAllowed = (config.allowedHosts ?? []).filter((h) => h !== siteKey);
    const stillAllowed = isSiteAllowed(siteKey, {
      mode: config.mode,
      allowedHosts: desiredAllowed,
      excludedHosts: config.excludedHosts ?? [],
    });
    const desiredConfig = {
      ...config,
      allowedHosts: desiredAllowed,
      excludedHosts: stillAllowed
        ? [...new Set([...(config.excludedHosts ?? []), siteKey])].sort()
        : (config.excludedHosts ?? []),
    };
    const nextConfig = status.connection
      ? reconcileServerNarrowing(desiredConfig, status.connection, status.spaceName)
      : desiredConfig;
    await saveConfig(nextConfig);
    return { ok: true, config: nextConfig, status };
  }

  if (message.type === "syncNow") {
    const status = await syncAllAllowedSites({ force: true });
    return { ok: true, status: status ?? cachedStatus };
  }

  if (message.type === "disconnect") {
    const config = await loadConfig();
    if (config?.token) {
      try {
        await apiRequest(config, "/api/browser-sync/disconnect", { method: "POST" });
      } catch (error) {
        // Only 401 confirms the token is already revoked; 403 (server disabled) or network errors
        // must keep pendingDisconnect so revocation finishes once the server is reachable/re-enabled.
        if (error.status !== 401) {
          const pendingConfig = { ...config, paused: true, pendingDisconnect: true };
          lastError =
            error.status === 403
              ? "Browser sync is disabled on this server. Disconnect stays pending until the server confirms revocation."
              : "Could not reach Rakazo to revoke this connection. Sync is paused locally — retry Disconnect when back online.";
          await saveConfig(pendingConfig);
          await schedulePendingRetry();
          return { ok: false, error: lastError };
        }
      }
    }
    await chrome.alarms.clear(FLUSH_ALARM_NAME);
    cachedStatus = null;
    lastError = "";
    await saveConfig(null);
    return { ok: true };
  }

  if (message.type === "forceClearLocal") {
    await chrome.alarms.clear(FLUSH_ALARM_NAME);
    cachedStatus = null;
    lastError = "";
    await saveConfig(null);
    return { ok: true };
  }

  throw new Error("Unknown action.");
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((result) => sendResponse(result))
    .catch((error) =>
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
  return true;
});
