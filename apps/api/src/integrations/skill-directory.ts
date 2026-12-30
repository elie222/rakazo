import type { SkillDirectoryEntry } from "@rakazo/contracts";
import { ClientError, fetchDirectorySearchJson, isRecord } from "@rakazo/core";

const SKILLS_DIRECTORY_URL = "https://skills.sh/api/search";
const RESPONSE_LIMIT = 512_000;
const SEARCH_LIMIT = 12;
const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

class SkillDirectoryUnavailableError extends ClientError {
  constructor(message = "Skill directory search failed", options?: ErrorOptions) {
    super("SERVICE_UNAVAILABLE", message, "SERVICE_UNAVAILABLE", options);
    this.name = "SkillDirectoryUnavailableError";
  }
}

export async function searchSkillDirectory(input: {
  query: string;
  signal: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<SkillDirectoryEntry[]> {
  const query = input.query.trim();
  if (query.length < 2) return [];

  const searchUrl = new URL(SKILLS_DIRECTORY_URL);
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("limit", String(SEARCH_LIMIT));

  const payload = await fetchDirectorySearchJson({
    url: searchUrl,
    signal: input.signal,
    fetch: input.fetch,
    maxBytes: RESPONSE_LIMIT,
    label: "Skill directory",
    unavailableError: (message, options) => new SkillDirectoryUnavailableError(message, options),
  });
  if (!isRecord(payload) || !Array.isArray(payload.skills)) {
    throw new SkillDirectoryUnavailableError("Skill directory returned an invalid response");
  }

  const byRepo = new Map<string, SkillDirectoryEntry>();
  for (const item of payload.skills) {
    const entry = normalizeEntry(item);
    if (!entry) continue;
    const key = entry.repository.toLowerCase();
    const existing = byRepo.get(key);
    if (!existing || entry.installs > existing.installs) byRepo.set(key, entry);
  }
  return [...byRepo.values()].slice(0, SEARCH_LIMIT);
}

function normalizeEntry(value: unknown): SkillDirectoryEntry | null {
  if (!isRecord(value)) return null;
  const repo = typeof value.source === "string" ? value.source.trim() : "";
  if (!GITHUB_REPO.test(repo) || repo.includes("..")) return null;
  const name = typeof value.name === "string" ? value.name.trim().slice(0, 120) : "";
  if (!name) return null;
  const id = typeof value.id === "string" && value.id.trim() ? value.id.trim().slice(0, 200) : repo;
  const rawInstalls = typeof value.installs === "number" ? value.installs : 0;
  const installs = Number.isFinite(rawInstalls) && rawInstalls > 0 ? Math.floor(rawInstalls) : 0;
  return {
    id,
    name,
    // Lowercase to match parsePluginSource's canonical GitHub URLs stored on installs.
    source: `https://github.com/${repo.toLowerCase()}`,
    repository: repo,
    installs,
  };
}
