import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Chromium component-updater and ephemeral cache directory names that can safely
 * be removed without touching user cookies, logins, Local Storage, or preferences.
 */
export const CHROMIUM_SAFE_CACHE_DIRS = new Set([
  "WasmTtsEngine",
  "CertificateRevocation",
  "component_crx_cache",
  "Crashpad",
  "BrowserMetrics",
  "ShaderCache",
  "GrShaderCache",
  "GPUCache",
  "Code Cache",
  "Cache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "OnDeviceHeadSuggest",
  "OptimizationHints",
  "SafetyTips",
  "ZxcvbnData",
  "SSLErrorAssistant",
  "Subresource Filter",
  "WidevineCdm",
]);

const STALE_SCOPED_DIR_AGE_MS = 30 * 60 * 1000;
const MAX_SCAN_DEPTH = 3;

async function removeSafeDirs(dir: string, depth: number): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    const st = await lstat(full).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (CHROMIUM_SAFE_CACHE_DIRS.has(name)) {
      try {
        await rm(full, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Ignore locked/raced cache entries
      }
      continue;
    }
    if (depth < MAX_SCAN_DEPTH) {
      removed += await removeSafeDirs(full, depth + 1);
    }
  }
  return removed;
}

/**
 * Cleans Chromium component-updater bloat and stale headless temp profiles
 * inside a single bot home directory while preserving cookies and logins.
 */
export async function cleanChromiumBloatInHome(
  homePath: string,
  nowMs: number = Date.now(),
): Promise<number> {
  let cleaned = 0;
  for (const rel of [".browser-profiles", ".config/chromium-headless"]) {
    cleaned += await removeSafeDirs(path.join(homePath, rel), 0);
  }

  // Remove orphaned headless Chromium temp dirs (scoped_dir*) older than 30 min.
  const headlessRoot = path.join(homePath, ".config", "chromium-headless");
  try {
    const entries = await readdir(headlessRoot);
    for (const name of entries) {
      if (!name.startsWith("scoped_dir")) continue;
      const full = path.join(headlessRoot, name);
      try {
        const st = await lstat(full);
        if (
          !st.isSymbolicLink() &&
          st.isDirectory() &&
          nowMs - st.mtimeMs >= STALE_SCOPED_DIR_AGE_MS
        ) {
          await rm(full, { recursive: true, force: true });
          cleaned += 1;
        }
      } catch {
        // Ignore race
      }
    }
  } catch {
    // headless dir optional
  }

  return cleaned;
}
