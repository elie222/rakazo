import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceExportLimits } from "@rakazo/adapter-kit";
import { shellQuote } from "@rakazo/core/node/desktop-runtime";
import { bestEffort } from "@rakazo/logging";

const GIB = 1024 ** 3;
/** Saved homes are read back within `DEFAULT_HOME_ARCHIVE_LIMITS`, so a save cannot exceed it. */
const MAX_SAVE_GIB = 100;

/** The default most one save copies; a larger home keeps running unsaved. */
export const WORKSPACE_SAVE_LIMITS: WorkspaceExportLimits = {
  maxBytes: 20 * GIB,
  maxFiles: 1_000_000,
};

/**
 * The save limits a deployment runs with: `WORKSPACE_SAVE_MAX_GB` (GiB; decimals such as 0.5
 * are allowed, up to 100) replaces the byte limit, and the file limit stays. Unset or empty
 * keeps 20 GiB.
 */
export function workspaceSaveLimits(
  source: { WORKSPACE_SAVE_MAX_GB?: string } = {},
): WorkspaceExportLimits {
  const value = source.WORKSPACE_SAVE_MAX_GB?.trim();
  if (!value) return WORKSPACE_SAVE_LIMITS;
  const gib = Number(value);
  const maxBytes = Math.floor(gib * GIB);
  if (!/^\d+(\.\d+)?$/.test(value) || maxBytes < 1 || gib > MAX_SAVE_GIB) {
    throw new Error(
      `WORKSPACE_SAVE_MAX_GB must be a number of GiB between 0 and ${MAX_SAVE_GIB}, such as 5 or 20`,
    );
  }
  return { ...WORKSPACE_SAVE_LIMITS, maxBytes };
}

/** Allow a minute per GiB each for packing and transferring, plus time to publish. */
export function workspaceSaveTimeoutMs(bytes = 0) {
  const gib = Math.min(MAX_SAVE_GIB, Math.ceil(bytes / GIB));
  return Math.max(40, 2 * gib + 5) * 60_000;
}

const browserDirectories = [
  "Cache",
  "Code Cache",
  "CacheStorage",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GraphiteDawnCache",
  "Crashpad",
  "startup_cache",
  "cache2",
  // Components and models the browser downloads again on its own; each copy is per bot.
  "ActorSafetyLists",
  "CertificateRevocation",
  "component_crx_cache",
  "Crowd Deny",
  "DeferredBrowserMetrics",
  "Dictionaries",
  "extensions_crx_cache",
  "hyphen-data",
  "OnDeviceHeadSuggestModel",
  "optimization_guide_model_store",
  "OptimizationHints",
  "PKIMetadata",
  "Safe Browsing",
  "SafetyTips",
  "screen_ai",
  "Subresource Filter",
  "WasmTtsEngine",
  "WidevineCdm",
  "ZxcvbnData",
];
const browserFiles = [
  "BrowserMetrics",
  "BrowserMetrics-spare.pma",
  "DevToolsActivePort",
  "SingletonCookie",
  "SingletonLock",
  "SingletonSocket",
  ".parentlock",
  "lock",
];
const alternatives = (names: readonly string[]) =>
  names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

// POSIX extended expressions also run in GNU find. Keep the policy here, including the
// browser's historical name matching, rather than maintaining separate shell exclusions.
const exclusions: readonly {
  pattern: string;
  kind: "directory" | "file" | "any" | "entry";
  /** Paths this rule keeps although they match `pattern`. */
  except?: string;
}[] = [
  {
    pattern:
      "(.*/)?(\\.cache|\\.npm|\\.pnpm-store|\\.local/share/pnpm/store|node_modules|\\.venv|__pycache__|\\.next|\\.turbo|\\.yarn/cache)",
    kind: "directory",
  },
  { pattern: "go/pkg/mod", kind: "directory" },
  {
    pattern: "(.*/)?([^/]*\\.log|core|core\\.[0-9]+)",
    kind: "file",
    // Not logs: LevelDB keeps a browser's newest IndexedDB, local storage and service worker
    // records in journals such as 000003.log until it compacts them.
    except: "\\.browser-profiles/(.*/)?[0-9]+\\.log",
  },
  { pattern: `\\.browser-profiles/(.*/)?(${alternatives(browserDirectories)})`, kind: "any" },
  { pattern: `\\.browser-profiles/(.*/)?(${alternatives(browserFiles)})`, kind: "entry" },
];
const rules = exclusions.map((rule) => ({
  ...rule,
  regex: new RegExp(`^${rule.pattern}$`),
  keep: rule.except === undefined ? null : new RegExp(`^${rule.except}$`),
}));

/** Paths are relative to the home; file patterns never exclude directories. */
export function shouldSkipPortableWorkspaceFile(relative: string, isDirectory = false): boolean {
  const segments = relative.replace(/^\.\//, "").split("/");
  return rules.some((rule) =>
    segments.some((_, index) => {
      const last = index === segments.length - 1;
      if (rule.kind === "file" && (!last || isDirectory)) return false;
      if (rule.kind === "directory" && last && !isDirectory) return false;
      if (rule.kind === "entry" && !last) return false;
      const candidate = segments.slice(0, index + 1).join("/");
      return rule.regex.test(candidate) && !rule.keep?.test(candidate);
    }),
  );
}

/** Cache Directory Tagging (bford.info/cachedir): build tools mark rebuildable output this way. */
const CACHE_DIRECTORY_TAG = "CACHEDIR.TAG";
export const CACHE_DIRECTORY_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
const MAX_PRUNED_CACHE_DIRECTORIES = 1000;
/** Real tags are a few lines; a larger file is not one, and the shell check never reads it. */
export const MAX_CACHE_DIRECTORY_TAG_BYTES = 1024;

/** True when any parent directory segment of `key` is in `dirs` (O(depth) lookup). */
export function isInsideDirectorySet(key: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false;
  let slash = key.indexOf("/");
  while (slash !== -1) {
    if (dirs.has(key.slice(0, slash))) return true;
    slash = key.indexOf("/", slash + 1);
  }
  return false;
}

/** True when `directory` holds a cache directory tag; a save leaves the whole directory out. */
export async function isTaggedCacheDirectory(directory: string): Promise<boolean> {
  // Like find's -type f: a symlinked tag is not followed and a pipe named like one cannot block.
  // Windows has no O_NOFOLLOW, so the type is checked first as well.
  const tag = path.join(directory, CACHE_DIRECTORY_TAG);
  const info = await lstat(tag).catch(() => null);
  if (!info?.isFile() || info.size >= MAX_CACHE_DIRECTORY_TAG_BYTES) return false;
  const handle = await open(
    tag,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return false;
  try {
    const expected = Buffer.from(CACHE_DIRECTORY_SIGNATURE);
    const { buffer, bytesRead } = await handle.read(
      Buffer.alloc(expected.length),
      0,
      expected.length,
      0,
    );
    return bytesRead === expected.length && buffer.equals(expected);
  } catch {
    return false;
  } finally {
    await bestEffort("close cache directory tag file", handle.close());
  }
}

// Portable files keep paths, content and executability. Without these options GNU tar
// adds a timestamp-only PAX record (1 KiB) to nearly every file.
export const workspaceTarOptions = [
  "--format=pax",
  "--mtime=@0",
  "--pax-option=delete=atime,delete=ctime",
  "--hard-dereference",
] as const;

/**
 * A shell command run from the home that walks the files a save keeps; append find actions such
 * as `-printf '%P\\0'`. Excluded directories are never descended into. Tagged cache directories
 * are found by a first walk, since one find cannot prune on a file inside the directory without
 * starting a process per directory; the second walk reads the directory entries the first cached.
 */
export function workspaceSaveFindCommand(): string {
  const excluded = exclusions
    .map(({ pattern, kind, except }) => {
      const type = kind === "directory" ? "-type d " : kind === "file" ? "-type f " : "";
      const keep = except === undefined ? "" : ` ! -regex ${shellQuote(`./${except}`)}`;
      return `\\( ${type}-regex ${shellQuote(`./${pattern}`)}${keep} \\)`;
    })
    .join(" -o ");
  const find = "find . -regextype posix-extended";
  const script = [
    // Byte-wise C locale keeps every ASCII pattern and fnmatch -path check fast without
    // per-path multibyte decoding, while preserving raw UTF-8 path bytes.
    "export LC_ALL=C",
    // Errors only cost a missed tag, which saves that directory; the second walk reports them.
    // Like isTaggedCacheDirectory, only a tag that starts with the signature counts.
    // A name with a newline cannot be listed one per line, so its directory is kept. The home
    // itself is never pruned, and past the cap the remaining tagged directories are kept so the
    // final find's arguments stay bounded.
    // Short-circuit ordinary files before testing path exclusions. Only directories
    // can be pruned and only a tag needs inspecting on this first walk.
    `tags=$(${find} ! -type d ! -name ${CACHE_DIRECTORY_TAG} -o \\( ${excluded} \\) -prune -o -name ${CACHE_DIRECTORY_TAG} -type f -size -${MAX_CACHE_DIRECTORY_TAG_BYTES}c ! -path ./${CACHE_DIRECTORY_TAG} ! -path '*\n*' -exec awk ${shellQuote(`FNR == 1 && index($0, "${CACHE_DIRECTORY_SIGNATURE}") == 1 { print FILENAME } { nextfile }`)} {} + 2>/dev/null | head -n ${MAX_PRUNED_CACHE_DIRECTORIES} | sed -e 's|/${CACHE_DIRECTORY_TAG.replace(".", "\\.")}$||' -e 's/[][*?\\\\]/\\\\&/g' -e 'i\\\n-o\\\n-path')`,
    "IFS='\n'",
    "set -f",
    // Place the pruned directories and filter before the caller's actions in one O(N) pass.
    'set -- $tags \\) \\) -prune -o -type f "$@"',
    `exec ${find} \\( ${excluded} -o -type d \\( -false "$@"`,
  ].join("\n");
  return `sh -c ${shellQuote(script)} workspace-save`;
}
