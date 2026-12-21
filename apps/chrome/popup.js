import { decodeConnectionCode } from "./site-policy.mjs";

const $ = (id) => document.getElementById(id);

let state = null;
let busy = false;
let actionError = "";
let pendingAllSitesConfirm = false;

function send(message) {
  return chrome.runtime.sendMessage(message);
}

function renderErrorBanner() {
  const banner = $("error-banner");
  const text = actionError || state?.lastError || "";
  if (!text) {
    banner.textContent = "";
    banner.classList.add("hidden");
  } else {
    banner.textContent = text;
    banner.classList.remove("hidden");
  }
}

function updateConnectPreview() {
  const raw = $("code-input").value.trim();
  const preview = $("connect-preview");
  const btn = $("connect-btn");
  if (!raw) {
    preview.classList.add("hidden");
    btn.disabled = busy;
    return;
  }
  const decoded = decodeConnectionCode(raw);
  if (!decoded) {
    preview.classList.add("hidden");
    btn.disabled = busy;
    return;
  }
  $("preview-server").textContent = decoded.apiUrl;
  const spaceRow = $("preview-space-row");
  if (decoded.spaceName) {
    $("preview-space").textContent = decoded.spaceName;
    spaceRow.classList.remove("hidden");
  } else {
    spaceRow.classList.add("hidden");
  }
  preview.classList.remove("hidden");
  btn.disabled = busy;
}

function relativeTime(iso) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return "Just now";
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

function render() {
  if (!state) return;
  const connectView = $("connect-view");
  const connectedView = $("connected-view");
  const pendingDisconnectView = $("pending-disconnect-view");
  const pill = $("status-pill");
  const heading = $("heading");

  renderErrorBanner();

  if (!state.connected) {
    heading.textContent = "Browser sync";
    pill.classList.add("hidden");
    pendingDisconnectView.classList.add("hidden");
    connectView.classList.remove("hidden");
    connectedView.classList.add("hidden");
    updateConnectPreview();
    return;
  }

  const config = state.config;
  const status = state.status;
  heading.textContent = config.spaceName || "Browser sync";
  pill.classList.remove("hidden");

  if (config.pendingDisconnect) {
    pill.textContent = "Pending disconnect";
    connectView.classList.add("hidden");
    connectedView.classList.add("hidden");
    pendingDisconnectView.classList.remove("hidden");
    $("retry-disconnect-btn").disabled = busy;
    $("clear-local-btn").disabled = busy;
    return;
  }

  pendingDisconnectView.classList.add("hidden");
  pill.textContent = config.paused ? "Paused" : state.syncing ? "Syncing" : "Active";
  connectView.classList.add("hidden");
  connectedView.classList.remove("hidden");

  const card = $("current-site-card");
  if (state.currentTab) {
    card.classList.remove("hidden");
    $("current-site-host").textContent = state.currentTab.siteKey;
    $("current-site-sub").textContent = state.currentTab.allowed
      ? "Syncing to Rakazo"
      : "Not synced";
    const btn = $("toggle-site-btn");
    btn.disabled = busy;
    btn.textContent = state.currentTab.allowed
      ? config.mode === "all"
        ? "Exclude"
        : "Stop"
      : "Sync site";
  } else {
    card.classList.add("hidden");
  }

  $("sync-now-btn").disabled = busy || config.paused;
  const pauseBtn = $("pause-btn");
  pauseBtn.disabled = busy;
  pauseBtn.textContent = config.paused ? "Resume" : "Pause";

  $("last-sync").textContent = relativeTime(status?.connection?.lastSyncedAt);

  const sites = status?.sites ?? [];
  const list = $("sites-list");
  list.replaceChildren();
  for (const site of sites) {
    const li = document.createElement("li");
    li.className = "site-item";
    const meta = document.createElement("div");
    meta.className = "site-meta";
    const host = document.createElement("div");
    host.className = "host";
    host.textContent = site.siteKey;
    const sub = document.createElement("div");
    sub.className = "muted";
    sub.textContent = `${site.cookieCount} cookies, ${site.storageCount} items`;
    meta.append(host, sub);

    const remove = document.createElement("button");
    remove.className = "btn ghost sm";
    remove.type = "button";
    remove.textContent = "Remove";
    remove.disabled = busy;
    remove.addEventListener("click", () => {
      void runAction(() => send({ type: "removeSite", siteKey: site.siteKey }));
    });
    li.append(meta, remove);
    list.append(li);
  }
  $("empty-sites").classList.toggle("hidden", sites.length > 0);

  const modeSelect = $("mode-select");
  modeSelect.value = pendingAllSitesConfirm ? "all" : config.mode === "all" ? "all" : "allowlist";
  modeSelect.disabled = busy;
  $("confirm-all-sites").classList.toggle("hidden", !pendingAllSitesConfirm);
  $("confirm-all-btn").disabled = busy;
  $("cancel-all-btn").disabled = busy;
  $("disconnect-btn").disabled = busy;
}

async function refresh() {
  state = await send({ type: "getState" });
  render();
}

async function runAction(fn) {
  busy = true;
  actionError = "";
  render();
  try {
    const res = await fn();
    if (res?.ok === false && res.error) {
      actionError = res.error;
    } else {
      actionError = "";
    }
  } catch (error) {
    actionError = error instanceof Error ? error.message : String(error);
  } finally {
    busy = false;
    await refresh();
  }
}

$("code-input").addEventListener("input", () => {
  actionError = "";
  renderErrorBanner();
  updateConnectPreview();
});

$("connect-btn").addEventListener("click", () => {
  const code = $("code-input").value.trim();
  if (!code) {
    actionError = "Paste the connection code from Rakazo Settings.";
    renderErrorBanner();
    return;
  }
  if (!decodeConnectionCode(code)) {
    actionError = "Invalid connection code. Check that it uses HTTPS or a private network server.";
    renderErrorBanner();
    return;
  }
  void runAction(async () => {
    const res = await send({ type: "connect", connectionCode: code });
    if (res?.ok) {
      $("code-input").value = "";
      updateConnectPreview();
    }
    return res;
  });
});

$("toggle-site-btn").addEventListener("click", () => {
  if (!state?.currentTab) return;
  void runAction(() =>
    send({
      type: "toggleSite",
      siteKey: state.currentTab.siteKey,
      origin: state.currentTab.origin,
      tabId: state.currentTab.tabId,
      enabled: !state.currentTab.allowed,
    }),
  );
});

$("sync-now-btn").addEventListener("click", () => {
  void runAction(() => send({ type: "syncNow" }));
});

$("pause-btn").addEventListener("click", () => {
  if (!state?.config) return;
  void runAction(() => send({ type: "setPaused", paused: !state.config.paused }));
});

$("mode-select").addEventListener("change", (event) => {
  const next = event.target.value;
  if (next === "all" && state?.config?.mode !== "all") {
    pendingAllSitesConfirm = true;
    render();
    return;
  }
  pendingAllSitesConfirm = false;
  void runAction(() => send({ type: "setMode", mode: next }));
});

$("confirm-all-btn").addEventListener("click", () => {
  pendingAllSitesConfirm = false;
  void runAction(() => send({ type: "setMode", mode: "all" }));
});

$("cancel-all-btn").addEventListener("click", () => {
  pendingAllSitesConfirm = false;
  render();
});

$("disconnect-btn").addEventListener("click", () => {
  void runAction(() => send({ type: "disconnect" }));
});

$("retry-disconnect-btn").addEventListener("click", () => {
  void runAction(() => send({ type: "disconnect" }));
});

$("clear-local-btn").addEventListener("click", () => {
  void runAction(() => send({ type: "forceClearLocal" }));
});

void refresh();
