import { deadlineSignal, OFFICIAL_REPO_URL, readBoundedJsonResponse } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";

const API = `https://api.github.com/repos${new URL(OFFICIAL_REPO_URL).pathname}`;
const STABLE_TAG = /^v\d+\.\d+\.\d+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Releases ship every few days; two weeks behind means fixes the operator is missing. */
const BEHIND_AFTER_DAYS = 14;
/** One lookup per process per period, failures included, so admin page views never reach out. */
const CACHE_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 512 * 1024;

export type ReleaseFreshness = { latestRelease: string; daysBehind: number };

export type ReleaseFreshnessOptions = {
  /** The running build's full commit; anything else (unset, "unknown", a local build) skips the check. */
  revision: string | undefined;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
};

/**
 * How far this server's build is behind the newest stable release of the official repository, or
 * null when it is current, its commit is not an official one, or the lookup failed (an offline
 * install simply never sees a notice).
 */
export function createReleaseFreshness(
  options: ReleaseFreshnessOptions,
): () => Promise<ReleaseFreshness | null> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const revision = options.revision?.toLowerCase();
  let cached: { value: Promise<ReleaseFreshness | null>; expiresAt: number } | undefined;

  const lookup = async (commit: string): Promise<ReleaseFreshness | null> => {
    const signal = deadlineSignal(TIMEOUT_MS);
    const read = async <T>(path: string): Promise<T> => {
      const response = await fetchImpl(`${API}${path}`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "Rakazo" },
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`release lookup answered ${response.status}`);
      }
      return readBoundedJsonResponse<T>(response, MAX_RESPONSE_BYTES, signal);
    };
    const [latest, running] = await Promise.all([
      read<GithubRelease>("/releases/latest"),
      read<GithubCommit>(`/git/commits/${commit}`),
    ]);
    const builtAt = Date.parse(running.committer?.date ?? "");
    if (!STABLE_TAG.test(latest.tag_name) || Number.isNaN(builtAt)) return null;
    const daysBehind = Math.floor((Date.parse(latest.published_at) - builtAt) / DAY_MS);
    return daysBehind >= BEHIND_AFTER_DAYS ? { latestRelease: latest.tag_name, daysBehind } : null;
  };

  return () => {
    if (!revision || !COMMIT.test(revision)) return Promise.resolve(null);
    if (cached && cached.expiresAt > now()) return cached.value;
    const value = bestEffort("check for a newer release", lookup(revision)).then(
      (freshness) => freshness ?? null,
    );
    cached = { value, expiresAt: now() + CACHE_MS };
    return value;
  };
}

type GithubRelease = { tag_name: string; published_at: string };
type GithubCommit = { committer?: { date?: string } };
