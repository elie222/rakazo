"""Hydrate synced Chrome session state (cookies, localStorage, IndexedDB) into Chromium over CDP.

Pure Python stdlib, using page_secrets.CdpClient. Cookies are replaced cleanly per synced origin via
CDP Storage.clearDataForOrigin + Storage.setCookies. Origin storage (localStorage and IndexedDB) is
written inside a temporary background target whose synthetic navigation to
`<origin>/__rakazo_hydrate__` is intercepted and fulfilled via CDP Fetch.fulfillRequest (all other
requests aborted), with Service Workers bypassed and evaluation isolated in a dedicated world so no
external network traffic or page script can interfere.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import os
import socket
import time
from typing import Any
from urllib.parse import urlsplit

import page_secrets

ORIGINS_MANIFEST_FILE = ".rakazo-browser-sync-origins.json"
HYDRATE_PATH = "/__rakazo_hydrate__"
SYNTHETIC_HTML_B64 = base64.b64encode(
    b"<!doctype html><html><head><meta charset='utf-8'><title>rakazo</title></head><body></body></html>"
).decode("ascii")

HYDRATE_ORIGIN_JS = r"""
(async (payload) => {
  const expectedUrl = new URL(payload.origin);
  if (location.origin !== expectedUrl.origin || location.pathname !== "/__rakazo_hydrate__") {
    return {
      ok: false,
      error: `Origin/document mismatch: ${location.origin}${location.pathname} !== ${expectedUrl.origin}/__rakazo_hydrate__`,
    };
  }
  const TYPED_ARRAYS = {
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
  };
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function setProp(target, key, value) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    } else {
      target[key] = value;
    }
  }
  async function decode(val) {
    if (val === null || typeof val !== "object") return val;
    if (Array.isArray(val)) {
      const out = new Array(val.length);
      for (let i = 0; i < val.length; i++) out[i] = await decode(val[i]);
      return out;
    }
    const t = val.__rks_t;
    if (t) {
      switch (t) {
        case "undef":
          return undefined;
        case "num":
          if (val.v === "NaN") return NaN;
          if (val.v === "Inf") return Infinity;
          if (val.v === "-Inf") return -Infinity;
          if (val.v === "-0") return -0;
          return Number(val.v);
        case "bigint":
          return BigInt(val.v);
        case "date":
          return new Date(val.v);
        case "regexp":
          return new RegExp(val.source, val.flags);
        case "url":
          return new URL(val.v);
        case "ab":
          return b64ToBytes(val.v).buffer;
        case "ta": {
          const bytes = b64ToBytes(val.v);
          const Ctor = Object.hasOwn(TYPED_ARRAYS, val.ctor) ? TYPED_ARRAYS[val.ctor] : Uint8Array;
          return new Ctor(bytes.buffer, 0, Math.floor(bytes.byteLength / Ctor.BYTES_PER_ELEMENT));
        }
        case "dv":
          return new DataView(b64ToBytes(val.v).buffer);
        case "blob":
          return new Blob([b64ToBytes(val.v)], { type: val.mime || "" });
        case "file":
          return new File([b64ToBytes(val.v)], val.name || "file", {
            type: val.mime || "",
            lastModified: val.lastModified || Date.now(),
          });
        case "map": {
          const map = new Map();
          for (const [k, v] of val.v || []) map.set(await decode(k), await decode(v));
          return map;
        }
        case "set": {
          const set = new Set();
          for (const item of val.v || []) set.add(await decode(item));
          return set;
        }
        case "object": {
          const obj = {};
          for (const [k, v] of val.v || []) setProp(obj, k, await decode(v));
          return obj;
        }
        default:
          return val.v;
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(val)) setProp(out, k, await decode(v));
    return out;
  }

  const storageComplete = payload.storageComplete !== false;
  let localStorageWritten = 0;
  const lsEntries = Array.isArray(payload.localStorage) ? payload.localStorage : [];
  if (storageComplete || lsEntries.length > 0) {
    if (storageComplete) window.localStorage.clear();
    for (const entry of lsEntries) {
      if (entry && typeof entry.name === "string" && typeof entry.value === "string") {
        window.localStorage.setItem(entry.name, entry.value);
        localStorageWritten += 1;
      }
    }
  }

  let indexedDbWritten = 0;
  const dbs = Array.isArray(payload.indexedDB) ? payload.indexedDB : [];
  const incomingDbNames = new Set(
    dbs.filter((spec) => spec && typeof spec.name === "string").map((spec) => spec.name),
  );
  if (storageComplete && typeof indexedDB.databases === "function") {
    try {
      const existing = await indexedDB.databases();
      for (const info of existing || []) {
        if (info && typeof info.name === "string" && !incomingDbNames.has(info.name)) {
          await new Promise((resolve) => {
            const del = indexedDB.deleteDatabase(info.name);
            del.onsuccess = del.onerror = del.onblocked = () => resolve();
          });
        }
      }
    } catch {
      // Best-effort cleanup of removed databases when listing is unsupported.
    }
  }

  for (const spec of dbs) {
    if (!spec || typeof spec.name !== "string" || !Array.isArray(spec.stores)) continue;
    const version = Math.max(1, Number(spec.version) || 1);
    const incomingStoreNames = new Set(spec.stores.map((s) => s.name));
    const openDb = () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open(spec.name, version);
        req.onblocked = () => reject(new Error("IDB_BLOCKED"));
        req.onupgradeneeded = () => {
          const db = req.result;
          if (storageComplete) {
            for (const existingName of Array.from(db.objectStoreNames)) {
              if (!incomingStoreNames.has(existingName)) {
                db.deleteObjectStore(existingName);
              }
            }
          }
          for (const storeSpec of spec.stores) {
            let store;
            if (db.objectStoreNames.contains(storeSpec.name)) {
              store = req.transaction.objectStore(storeSpec.name);
              if (storageComplete) {
                const incomingIndexNames = new Set((storeSpec.indexes || []).map((i) => i.name));
                for (const existingIdx of Array.from(store.indexNames)) {
                  if (!incomingIndexNames.has(existingIdx)) {
                    store.deleteIndex(existingIdx);
                  }
                }
              }
            } else {
              const opts = {};
              if (storeSpec.keyPath !== null && storeSpec.keyPath !== undefined) {
                opts.keyPath = storeSpec.keyPath;
              }
              if (storeSpec.autoIncrement) opts.autoIncrement = true;
              store = db.createObjectStore(storeSpec.name, opts);
            }
            for (const idx of storeSpec.indexes || []) {
              if (!store.indexNames.contains(idx.name)) {
                store.createIndex(idx.name, idx.keyPath, {
                  unique: Boolean(idx.unique),
                  multiEntry: Boolean(idx.multiEntry),
                });
              }
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

    let db;
    try {
      db = await openDb();
    } catch (err) {
      if (err && err.name === "VersionError") {
        await new Promise((resolve) => {
          const del = indexedDB.deleteDatabase(spec.name);
          del.onsuccess = del.onerror = del.onblocked = () => resolve();
        });
        db = await openDb();
      } else {
        throw err;
      }
    }
    if (
      storageComplete &&
      Array.from(db.objectStoreNames).some((name) => !incomingStoreNames.has(name))
    ) {
      db.close();
      await new Promise((resolve) => {
        const del = indexedDB.deleteDatabase(spec.name);
        del.onsuccess = del.onerror = del.onblocked = () => resolve();
      });
      db = await openDb();
    }

    try {
      const storeNames = spec.stores
        .map((s) => s.name)
        .filter((name) => db.objectStoreNames.contains(name));
      if (storeNames.length > 0) {
        const decodedByStore = [];
        for (const storeSpec of spec.stores) {
          if (!db.objectStoreNames.contains(storeSpec.name)) continue;
          const items = [];
          for (const rec of storeSpec.records || []) {
            items.push({
              key: rec.key === undefined ? undefined : await decode(rec.key),
              value: await decode(rec.value),
            });
          }
          decodedByStore.push({ storeSpec, items });
        }
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeNames, "readwrite");
          for (const { storeSpec, items } of decodedByStore) {
            const store = tx.objectStore(storeSpec.name);
            if (storageComplete) store.clear();
            const hasKeyPath = storeSpec.keyPath !== null && storeSpec.keyPath !== undefined;
            for (const item of items) {
              if (hasKeyPath || item.key === undefined) store.put(item.value);
              else store.put(item.value, item.key);
              indexedDbWritten += 1;
            }
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
        });
      }
    } finally {
      db.close();
    }
  }
  return { ok: true, localStorageWritten, indexedDbWritten };
})
"""


class HydrateCdpClient(page_secrets.CdpClient):
    """CdpClient extension that fulfills synthetic hydrate navigations inline during Page.navigate."""

    def __init__(self, ws_url: str) -> None:
        super().__init__(ws_url)
        self.hydrate_session_id: str | None = None
        self.hydrate_target_origin: str = ""
        self.fulfilled_sessions: set[str | None] = set()
        self.load_events: list[str | None] = []

    def _send_command_async(
        self, method: str, params: dict[str, Any], *, session_id: str | None = None
    ) -> None:
        assert self._sock is not None
        msg_id = self._next_id
        self._next_id += 1
        payload: dict[str, Any] = {"id": msg_id, "method": method, "params": params}
        if session_id:
            payload["sessionId"] = session_id
        self._send(0x1, json.dumps(payload).encode("utf-8"))

    def _handle_event(self, message: dict[str, Any]) -> None:
        super()._handle_event(message)
        method = message.get("method")
        params = message.get("params") or {}
        session_id = message.get("sessionId")
        if method == "Fetch.requestPaused" and session_id == self.hydrate_session_id:
            req_id = params.get("requestId")
            req_url = str((params.get("request") or {}).get("url") or "")
            parsed = urlsplit(req_url)
            req_origin = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
            if isinstance(req_id, str):
                # Require exact origin (scheme + host + port) and synthetic hydrate path; abort all else.
                if (
                    self.hydrate_target_origin
                    and req_origin == self.hydrate_target_origin
                    and parsed.path == HYDRATE_PATH
                ):
                    self._send_command_async(
                        "Fetch.fulfillRequest",
                        {
                            "requestId": req_id,
                            "responseCode": 200,
                            "responseHeaders": [
                                {"name": "Content-Type", "value": "text/html; charset=utf-8"},
                                {"name": "Cache-Control", "value": "no-store"},
                            ],
                            "body": SYNTHETIC_HTML_B64,
                        },
                        session_id=session_id,
                    )
                    self.fulfilled_sessions.add(session_id)
                else:
                    self._send_command_async(
                        "Fetch.failRequest",
                        {"requestId": req_id, "errorReason": "Aborted"},
                        session_id=session_id,
                    )
        elif method in ("Page.loadEventFired", "Page.frameStoppedLoading"):
            self.load_events.append(session_id)

    def poll_events(self, timeout_s: float) -> bool:
        """Read a single incoming CDP event/frame if one arrives within timeout_s."""
        assert self._sock is not None
        self._sock.settimeout(max(0.05, timeout_s))
        try:
            message = json.loads(self._read_frame().decode("utf-8"))
        except socket.timeout:
            return False
        if isinstance(message, dict):
            if message.get("id") in self._pending:
                self._pending[int(message["id"])] = message
            elif message.get("method"):
                self._handle_event(message)
        return True


def _ephemeral_marker_path(port: int, ws_url: str, profile_dir: str | None) -> str:
    # Bind the marker to UID + CDP port + live Chromium browser UUID (from ws_url) + profile dir,
    # so Chromium restarts or reused screen slots always re-hydrate session cookies.
    uid = os.getuid() if hasattr(os, "getuid") else 0
    real_profile = os.path.realpath(profile_dir) if profile_dir else ""
    key = hashlib.sha256(f"{uid}:{port}:{ws_url}:{real_profile}".encode("utf-8")).hexdigest()[:24]
    return f"/tmp/rakazo-browser-sync-rev-{key}.marker"


def _read_marker(port: int, ws_url: str, profile_dir: str | None) -> str | None:
    with contextlib.suppress(OSError):
        return open(_ephemeral_marker_path(port, ws_url, profile_dir), encoding="utf-8").read().strip()
    return None


def _write_marker(port: int, ws_url: str, profile_dir: str | None, value: str) -> None:
    path = _ephemeral_marker_path(port, ws_url, profile_dir)
    tmp = f"{path}.tmp.{os.getpid()}"
    with contextlib.suppress(OSError):
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write(value)
        os.replace(tmp, path)


def _manifest_path(profile_dir: str | None) -> str | None:
    if not profile_dir or not os.path.isdir(profile_dir):
        return None
    return os.path.join(profile_dir, ORIGINS_MANIFEST_FILE)


def _read_manifest_origins(profile_dir: str | None) -> list[str]:
    path = _manifest_path(profile_dir)
    if not path or not os.path.exists(path):
        return []
    raw = open(path, encoding="utf-8").read()
    data = json.loads(raw)
    if not isinstance(data, list) or not all(isinstance(item, str) for item in data):
        raise RuntimeError("Corrupt browser sync origins manifest")
    return list(data)


def _write_manifest_origins(profile_dir: str | None, origins: list[str]) -> None:
    path = _manifest_path(profile_dir)
    if not path:
        return
    cleaned = sorted(set(origins))
    if not cleaned:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
        return
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(cleaned, handle)
    os.replace(tmp, path)


def _cookie_domain_matches_origin(cookie_domain: str, origin: str) -> bool:
    parsed = urlsplit(origin)
    host = (parsed.hostname or "").lower()
    bare = cookie_domain.strip().lower().lstrip(".")
    if not host or not bare or "/" in bare or " " in bare:
        return False
    if bare == host:
        return True
    return "." in bare and host.endswith(f".{bare}")


def _cdp_cookie_param(cookie: dict[str, Any], origin: str) -> dict[str, Any] | None:
    name = cookie.get("name")
    value = cookie.get("value")
    domain = str(cookie.get("domain") or "").strip()
    path = str(cookie.get("path") or "/")
    if not isinstance(name, str) or not name or not isinstance(value, str) or not domain:
        return None
    if not _cookie_domain_matches_origin(domain, origin):
        return None
    same_site = cookie.get("sameSite")
    if same_site not in ("Strict", "Lax", "None"):
        same_site = None
    secure = bool(cookie.get("secure", False)) or same_site == "None"
    http_only = bool(cookie.get("httpOnly", False))
    host_only = cookie.get("hostOnly")
    if host_only is None:
        host_only = not domain.startswith(".")
    scheme = "https" if secure else (urlsplit(origin).scheme or "https")
    bare_domain = domain.lstrip(".")
    # Always compute url from validated domain + scheme, never trusting caller-supplied url/path.
    url = f"{scheme}://{bare_domain}/"
    param: dict[str, Any] = {
        "name": name,
        "value": value,
        "path": path,
        "secure": secure,
        "httpOnly": http_only,
        "url": url,
    }
    if same_site is not None:
        param["sameSite"] = same_site
    if not host_only:
        param["domain"] = domain if domain.startswith(".") else f".{domain}"
    expires = cookie.get("expires")
    if not cookie.get("session") and isinstance(expires, (int, float)) and expires > 0:
        param["expires"] = float(expires)
    return param


def _clear_origin(
    client: HydrateCdpClient,
    origin: str,
    storage_types: str,
    *,
    session_id: str | None = None,
) -> str | None:
    try:
        client.call(
            "Storage.clearDataForOrigin",
            {"origin": origin, "storageTypes": storage_types},
            session_id=session_id,
            timeout_s=5.0,
        )
        return None
    except Exception as exc:
        return str(exc)


def _hydrate_origin_storage(
    client: HydrateCdpClient,
    session_id: str,
    origin: str,
    local_storage: list[dict[str, Any]],
    indexed_db: list[dict[str, Any]],
    storage_complete: bool,
) -> dict[str, Any]:
    parsed = urlsplit(origin)
    canonical_origin = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
    target_url = f"{canonical_origin}{HYDRATE_PATH}"
    client.hydrate_session_id = session_id
    client.hydrate_target_origin = canonical_origin
    client.fulfilled_sessions.discard(session_id)
    client.load_events.clear()
    client.call("Page.navigate", {"url": target_url}, session_id=session_id, timeout_s=10.0)
    deadline = time.time() + 5.0
    while time.time() < deadline:
        if session_id in client.fulfilled_sessions and session_id in client.load_events:
            break
        client.poll_events(min(0.2, max(0.05, deadline - time.time())))

    if session_id not in client.fulfilled_sessions or session_id not in client.load_events:
        return {"ok": False, "error": f"Synthetic hydrate navigation did not complete for {origin}"}

    frame_tree = client.call("Page.getFrameTree", {}, session_id=session_id, timeout_s=5.0)
    frame_id = ((frame_tree.get("frameTree") or {}).get("frame") or {}).get("id")
    if not isinstance(frame_id, str) or not frame_id:
        return {"ok": False, "error": "Could not resolve target frame id"}
    isolated = client.call(
        "Page.createIsolatedWorld",
        {
            "frameId": frame_id,
            "worldName": "rakazo-hydrate",
            "grantUniveralAccess": False,
        },
        session_id=session_id,
        timeout_s=5.0,
    )
    context_id = isolated.get("executionContextId")
    if not isinstance(context_id, int):
        return {"ok": False, "error": "Could not create isolated execution world"}

    payload_json = json.dumps(
        {
            "origin": canonical_origin,
            "localStorage": local_storage,
            "indexedDB": indexed_db,
            "storageComplete": storage_complete,
        }
    )
    expression = f"({HYDRATE_ORIGIN_JS})({payload_json})"
    reply = client.call(
        "Runtime.evaluate",
        {
            "expression": expression,
            "contextId": context_id,
            "awaitPromise": True,
            "returnByValue": True,
        },
        session_id=session_id,
        timeout_s=15.0,
    )
    if "exceptionDetails" in reply:
        return {"ok": False, "error": str(reply["exceptionDetails"].get("text") or "evaluate failed")}
    val = (reply.get("result") or {}).get("value")
    return val if isinstance(val, dict) else {"ok": False, "error": "unexpected hydrate result"}


def hydrate_session(
    port: int,
    args: dict[str, Any],
    profile_dir: str | None = None,
) -> dict[str, Any]:
    connection_id = str(args.get("connectionId") or "")
    revision = int(args.get("revision") or 0)
    force = bool(args.get("force", False))
    commit_marker = bool(args.get("commitMarker", True))
    clear_all = bool(args.get("clearAll", False))
    keep_origins_raw = args.get("keepOrigins")
    sites = args.get("sites")
    if not isinstance(sites, list):
        return {"ok": False, "error": "sites must be an array"}

    try:
        prior_origins = _read_manifest_origins(profile_dir)
    except Exception as exc:
        return {"ok": False, "error": f"Failed to read browser sync manifest: {exc}"}

    # Fast-path clean check: when clearAll is requested and the profile has no recorded hydrated
    # origins on disk, return immediately without touching CDP.
    if clear_all and not sites and profile_dir and not prior_origins:
        return {
            "ok": True,
            "skipped": True,
            "revision": revision,
            "cookiesSet": 0,
            "originsHydrated": 0,
            "originsCleared": 0,
        }

    ws_url = page_secrets.discover_ws_url(port)
    marker = f"{connection_id}:{revision}:{'clear' if clear_all else 'sync'}" if connection_id else ""
    if marker and not force and not clear_all and _read_marker(port, ws_url, profile_dir) == marker:
        return {
            "ok": True,
            "skipped": True,
            "revision": revision,
            "cookiesSet": 0,
            "originsHydrated": 0,
        }

    client = HydrateCdpClient(ws_url)
    client.connect(timeout_s=10.0)
    temp_target_id: str | None = None
    session_id: str | None = None
    cookies_set = 0
    origins_hydrated = 0
    origins_cleared = 0
    errors: list[str] = []
    failed_clear_origins: list[str] = []

    def ensure_page_session() -> str:
        nonlocal temp_target_id, session_id
        if session_id:
            return session_id
        created = client.call(
            "Target.createTarget",
            {"url": "about:blank", "background": True},
            timeout_s=10.0,
        )
        temp_target_id = str(created.get("targetId") or "")
        if not temp_target_id:
            raise RuntimeError("Could not create background target for browser sync")
        session_id = str(
            client.call(
                "Target.attachToTarget",
                {"targetId": temp_target_id, "flatten": True},
                timeout_s=10.0,
            )["sessionId"]
        )
        return session_id

    try:
        batch_origins: list[str] = []
        cookie_params: list[dict[str, Any]] = []
        storage_sites: list[tuple[str, list[dict[str, Any]], list[dict[str, Any]], bool]] = []

        for site in sites:
            if not isinstance(site, dict):
                continue
            origin = str(site.get("origin") or "").strip()
            if not origin.startswith(("http://", "https://")):
                continue
            batch_origins.append(origin)
            # Clear existing cookies for this origin via a Page target session so logouts propagate.
            clear_err = _clear_origin(client, origin, "cookies", session_id=ensure_page_session())
            if clear_err:
                errors.append(f"clear-cookies:{origin}:{clear_err}")
            for cookie in site.get("cookies") or []:
                if isinstance(cookie, dict):
                    param = _cdp_cookie_param(cookie, origin)
                    if param:
                        cookie_params.append(param)
            ls = [e for e in (site.get("localStorage") or []) if isinstance(e, dict)]
            idb = [d for d in (site.get("indexedDB") or []) if isinstance(d, dict)]
            storage_complete = bool(site.get("storageComplete", True))
            if ls or idb:
                storage_sites.append((origin, ls, idb, storage_complete))
            elif storage_complete:
                # Only clear storage when the capture was complete and genuinely empty.
                clear_storage_err = _clear_origin(
                    client, origin, "local_storage,indexeddb", session_id=ensure_page_session()
                )
                if clear_storage_err:
                    errors.append(f"clear-storage:{origin}:{clear_storage_err}")

        # Clear any previously hydrated origins that were removed, excluded, or disconnected.
        if clear_all:
            for old_origin in prior_origins:
                err = _clear_origin(
                    client,
                    old_origin,
                    "cookies,local_storage,indexeddb,cache_storage",
                    session_id=ensure_page_session(),
                )
                if err:
                    failed_clear_origins.append(old_origin)
                    errors.append(f"clear:{old_origin}:{err}")
                else:
                    origins_cleared += 1
            try:
                _write_manifest_origins(profile_dir, failed_clear_origins)
            except OSError as exc:
                return {
                    "ok": False,
                    "cleanupFailed": True,
                    "error": f"Failed to persist browser sync manifest: {exc}",
                    "warnings": errors[:10],
                }
            if failed_clear_origins:
                return {
                    "ok": False,
                    "cleanupFailed": True,
                    "error": f"Failed to clear {len(failed_clear_origins)} origin(s) from Chromium",
                    "originsCleared": origins_cleared,
                    "warnings": errors[:10],
                }
        elif isinstance(keep_origins_raw, list):
            keep_set = {str(o).strip() for o in keep_origins_raw if isinstance(o, str)}
            for old_origin in prior_origins:
                if old_origin not in keep_set:
                    err = _clear_origin(
                        client,
                        old_origin,
                        "cookies,local_storage,indexeddb,cache_storage",
                        session_id=ensure_page_session(),
                    )
                    if err:
                        failed_clear_origins.append(old_origin)
                        errors.append(f"clear:{old_origin}:{err}")
                    else:
                        origins_cleared += 1
            try:
                _write_manifest_origins(
                    profile_dir, sorted(keep_set | set(batch_origins) | set(failed_clear_origins))
                )
            except OSError as exc:
                return {
                    "ok": False,
                    "cleanupFailed": True,
                    "error": f"Failed to persist browser sync manifest: {exc}",
                    "warnings": errors[:10],
                }
            if failed_clear_origins:
                return {
                    "ok": False,
                    "cleanupFailed": True,
                    "error": f"Failed to clear {len(failed_clear_origins)} removed origin(s)",
                    "originsCleared": origins_cleared,
                    "warnings": errors[:10],
                }
        elif batch_origins:
            try:
                _write_manifest_origins(profile_dir, sorted(set(prior_origins) | set(batch_origins)))
            except OSError as exc:
                return {
                    "ok": False,
                    "cleanupFailed": True,
                    "error": f"Failed to persist browser sync manifest: {exc}",
                    "warnings": errors[:10],
                }

        if cookie_params:
            try:
                client.call("Storage.setCookies", {"cookies": cookie_params}, timeout_s=15.0)
                cookies_set = len(cookie_params)
            except Exception:
                for param in cookie_params:
                    try:
                        client.call("Storage.setCookies", {"cookies": [param]}, timeout_s=5.0)
                        cookies_set += 1
                    except Exception as exc:
                        errors.append(f"cookie:{param.get('name')}:{exc}")

        if storage_sites:
            active_session = ensure_page_session()
            client.call("Page.enable", {}, session_id=active_session, timeout_s=5.0)
            client.call("Runtime.enable", {}, session_id=active_session, timeout_s=5.0)
            client.call("Network.enable", {}, session_id=active_session, timeout_s=5.0)
            client.call(
                "Network.setBypassServiceWorker",
                {"bypass": True},
                session_id=active_session,
                timeout_s=5.0,
            )
            # Intercept every request in the temp target so subresources never hit the network.
            client.call(
                "Fetch.enable",
                {"patterns": [{"urlPattern": "*"}]},
                session_id=active_session,
                timeout_s=5.0,
            )
            for origin, ls, idb, storage_complete in storage_sites:
                try:
                    outcome = _hydrate_origin_storage(
                        client, active_session, origin, ls, idb, storage_complete
                    )
                    if outcome.get("ok"):
                        origins_hydrated += 1
                    else:
                        errors.append(f"origin:{origin}:{outcome.get('error', 'failed')}")
                except Exception as exc:
                    errors.append(f"origin:{origin}:{exc}")

        if marker and commit_marker and not errors:
            _write_marker(port, ws_url, profile_dir, marker)
        return {
            "ok": True,
            "skipped": False,
            "revision": revision,
            "cookiesSet": cookies_set,
            "originsHydrated": origins_hydrated,
            **({"originsCleared": origins_cleared} if origins_cleared else {}),
            **({"warnings": errors[:10]} if errors else {}),
        }
    finally:
        if temp_target_id:
            with contextlib.suppress(Exception):
                client.call("Target.closeTarget", {"targetId": temp_target_id}, timeout_s=5.0)
        client.close()
