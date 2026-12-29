/**
 * Self-contained origin storage capture injected into an open http(s) tab via
 * `chrome.scripting.executeScript`. Returns `{ origin, localStorage, indexedDB, storageComplete }`.
 * Must not reference any outer-scope bindings.
 */
export async function captureOriginStorage() {
  const MAX_LS_ENTRIES = 1000;
  const MAX_LS_VALUE_CHARS = 500_000;
  const MAX_IDB_DBS = 32;
  const MAX_IDB_STORES = 64;
  const MAX_IDB_RECORDS = 2000;
  const MAX_BLOB_BYTES = 256 * 1024;
  const STALL_MS = 8000;
  const UNSERIALIZABLE = Symbol("unserializable");

  function timed(start) {
    return new Promise((resolve, reject) => {
      let timer;
      let done = false;
      function progress() {
        if (done) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          done = true;
          reject(new Error("CAPTURE_TIMEOUT"));
        }, STALL_MS);
      }
      progress();
      Promise.resolve()
        .then(() => start(progress))
        .then(resolve, reject)
        .finally(() => {
          done = true;
          clearTimeout(timer);
        });
    });
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async function encode(val, seen = new WeakSet(), depth = 0) {
    if (depth > 24) return UNSERIALIZABLE;
    if (val === null) return null;
    const kind = typeof val;
    if (kind === "undefined") return { __rks_t: "undef" };
    if (kind === "string" || kind === "boolean") return val;
    if (kind === "number") {
      if (Number.isNaN(val)) return { __rks_t: "num", v: "NaN" };
      if (val === Infinity) return { __rks_t: "num", v: "Inf" };
      if (val === -Infinity) return { __rks_t: "num", v: "-Inf" };
      if (Object.is(val, -0)) return { __rks_t: "num", v: "-0" };
      return val;
    }
    if (kind === "bigint") return { __rks_t: "bigint", v: val.toString() };
    if (kind === "function" || kind === "symbol") return UNSERIALIZABLE;
    if (val instanceof Date) return { __rks_t: "date", v: val.toJSON() };
    if (val instanceof RegExp) return { __rks_t: "regexp", source: val.source, flags: val.flags };
    if (val instanceof URL) return { __rks_t: "url", v: val.href };
    if (typeof CryptoKey !== "undefined" && val instanceof CryptoKey) return UNSERIALIZABLE;
    if (val instanceof ArrayBuffer) {
      const bytes = new Uint8Array(val);
      if (bytes.byteLength > MAX_BLOB_BYTES) return UNSERIALIZABLE;
      return { __rks_t: "ab", v: bytesToBase64(bytes) };
    }
    if (val instanceof DataView) {
      const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      if (bytes.byteLength > MAX_BLOB_BYTES) return UNSERIALIZABLE;
      return { __rks_t: "dv", v: bytesToBase64(bytes) };
    }
    if (ArrayBuffer.isView(val)) {
      const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      if (bytes.byteLength > MAX_BLOB_BYTES) return UNSERIALIZABLE;
      return {
        __rks_t: "ta",
        ctor: val.constructor?.name || "Uint8Array",
        v: bytesToBase64(bytes),
      };
    }
    if (typeof File !== "undefined" && val instanceof File) {
      if (val.size > MAX_BLOB_BYTES) return UNSERIALIZABLE;
      const bytes = new Uint8Array(await val.arrayBuffer());
      return {
        __rks_t: "file",
        name: val.name,
        mime: val.type,
        lastModified: val.lastModified,
        v: bytesToBase64(bytes),
      };
    }
    if (typeof Blob !== "undefined" && val instanceof Blob) {
      if (val.size > MAX_BLOB_BYTES) return UNSERIALIZABLE;
      const bytes = new Uint8Array(await val.arrayBuffer());
      return { __rks_t: "blob", mime: val.type, v: bytesToBase64(bytes) };
    }
    if (seen.has(val)) return UNSERIALIZABLE;
    seen.add(val);
    try {
      if (val instanceof Map) {
        const entries = [];
        for (const [k, v] of val.entries()) {
          const ek = await encode(k, seen, depth + 1);
          const ev = await encode(v, seen, depth + 1);
          if (ek === UNSERIALIZABLE || ev === UNSERIALIZABLE) return UNSERIALIZABLE;
          entries.push([ek, ev]);
        }
        return { __rks_t: "map", v: entries };
      }
      if (val instanceof Set) {
        const items = [];
        for (const item of val.values()) {
          const ei = await encode(item, seen, depth + 1);
          if (ei === UNSERIALIZABLE) return UNSERIALIZABLE;
          items.push(ei);
        }
        return { __rks_t: "set", v: items };
      }
      if (Array.isArray(val)) {
        const out = [];
        for (let i = 0; i < val.length; i += 1) {
          const item = await encode(val[i], seen, depth + 1);
          if (item === UNSERIALIZABLE) return UNSERIALIZABLE;
          out.push(item);
        }
        return out;
      }
      const proto = Object.getPrototypeOf(val);
      if (proto !== null && proto !== Object.prototype) return UNSERIALIZABLE;
      const entries = Object.entries(val);
      const hasReserved = entries.some(([k]) => k === "__rks_t");
      if (hasReserved) {
        const pairs = [];
        for (const [k, v] of entries) {
          const ev = await encode(v, seen, depth + 1);
          if (ev === UNSERIALIZABLE) return UNSERIALIZABLE;
          pairs.push([k, ev]);
        }
        return { __rks_t: "object", v: pairs };
      }
      const obj = {};
      for (const [k, v] of entries) {
        const ev = await encode(v, seen, depth + 1);
        if (ev === UNSERIALIZABLE) return UNSERIALIZABLE;
        obj[k] = ev;
      }
      return obj;
    } finally {
      seen.delete(val);
    }
  }

  let localStorageComplete = true;
  const localStorageEntries = [];
  try {
    const total = window.localStorage.length;
    if (total > MAX_LS_ENTRIES) localStorageComplete = false;
    const count = Math.min(total, MAX_LS_ENTRIES);
    for (let i = 0; i < count; i += 1) {
      const name = window.localStorage.key(i);
      if (name === null) continue;
      const value = window.localStorage.getItem(name);
      if (typeof value === "string" && value.length <= MAX_LS_VALUE_CHARS) {
        localStorageEntries.push({ name, value });
      } else {
        localStorageComplete = false;
      }
    }
  } catch {
    localStorageComplete = false;
  }

  let indexedDBComplete = true;
  const indexedDBList = [];
  try {
    if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
      const allListed = await timed(() => indexedDB.databases());
      if (allListed.length > MAX_IDB_DBS) indexedDBComplete = false;
      const listed = allListed.slice(0, MAX_IDB_DBS);
      for (const info of listed) {
        if (!info?.name) continue;
        let db;
        try {
          db = await timed(
            () =>
              new Promise((resolve, reject) => {
                const req = indexedDB.open(info.name);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
              }),
          );
          const allStoreNames = Array.from(db.objectStoreNames);
          if (allStoreNames.length > MAX_IDB_STORES) indexedDBComplete = false;
          const storeNames = allStoreNames.slice(0, MAX_IDB_STORES);
          const stores = [];
          if (storeNames.length > 0) {
            const rawByStore = await timed(
              (progress) =>
                new Promise((resolve, reject) => {
                  const tx = db.transaction(storeNames, "readonly");
                  const out = [];
                  for (const storeName of storeNames) {
                    const store = tx.objectStore(storeName);
                    const indexes = Array.from(store.indexNames).map((idxName) => {
                      const idx = store.index(idxName);
                      return {
                        name: idx.name,
                        keyPath: idx.keyPath,
                        unique: Boolean(idx.unique),
                        multiEntry: Boolean(idx.multiEntry),
                      };
                    });
                    const records = [];
                    const entry = {
                      name: storeName,
                      keyPath: store.keyPath ?? null,
                      autoIncrement: Boolean(store.autoIncrement),
                      indexes,
                      records,
                      truncated: false,
                    };
                    out.push(entry);
                    const cursorReq = store.openCursor();
                    cursorReq.onsuccess = () => {
                      progress();
                      const cursor = cursorReq.result;
                      if (!cursor) return;
                      if (records.length >= MAX_IDB_RECORDS) {
                        entry.truncated = true;
                        return;
                      }
                      records.push({ key: cursor.key, value: cursor.value });
                      cursor.continue();
                    };
                  }
                  tx.oncomplete = () => resolve(out);
                  tx.onerror = () => reject(tx.error);
                  tx.onabort = () => reject(tx.error || new Error("IDB_ABORTED"));
                }),
            );
            for (const storeEntry of rawByStore) {
              if (storeEntry.truncated) indexedDBComplete = false;
              const encodedRecords = [];
              let storeClean = true;
              for (const rec of storeEntry.records) {
                const ek = await encode(rec.key);
                const ev = await encode(rec.value);
                if (ek === UNSERIALIZABLE || ev === UNSERIALIZABLE) {
                  storeClean = false;
                  indexedDBComplete = false;
                  break;
                }
                encodedRecords.push({ key: ek, value: ev });
              }
              if (storeClean) {
                stores.push({
                  name: storeEntry.name,
                  keyPath: storeEntry.keyPath,
                  autoIncrement: storeEntry.autoIncrement,
                  indexes: storeEntry.indexes,
                  records: encodedRecords,
                });
              }
            }
          }
          if (stores.length > 0) {
            indexedDBList.push({
              name: db.name,
              version: Math.max(1, Number(db.version) || 1),
              stores,
            });
          }
        } catch {
          indexedDBComplete = false;
        } finally {
          if (db) db.close();
        }
      }
    } else {
      indexedDBComplete = false;
    }
  } catch {
    indexedDBComplete = false;
  }

  return {
    origin: location.origin,
    localStorage: localStorageEntries,
    indexedDB: indexedDBList,
    storageComplete: localStorageComplete && indexedDBComplete,
  };
}
