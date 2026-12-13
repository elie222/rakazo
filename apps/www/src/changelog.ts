export type ChangelogSection = {
  version: string;
  date: string | null;
  anchor: string;
  body: string;
};

const RELEASE_HEADING = /^## \[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?\s*$/gm;

type Semver = { major: number; minor: number; patch: number; prerelease: boolean };

function parseSemver(version: string): Semver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/i.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: Boolean(match[4]),
  };
}

function isNewerVersion(candidate: Semver, latest: Semver): boolean {
  if (candidate.major !== latest.major) return candidate.major > latest.major;
  if (candidate.minor !== latest.minor) return candidate.minor > latest.minor;
  if (candidate.patch !== latest.patch) return candidate.patch > latest.patch;
  return !candidate.prerelease && latest.prerelease;
}

/** Drops release sections newer than the latest published GitHub Release so unpublished tags stay hidden. */
export function filterPublishedChangelog(
  markdown: string,
  latestPublishedVersion: string | null,
): string {
  const latest = latestPublishedVersion ? parseSemver(latestPublishedVersion) : null;
  if (!latest) return markdown;
  const matches = [...markdown.matchAll(RELEASE_HEADING)];
  if (matches.length === 0) return markdown;
  let filtered = markdown.slice(0, matches[0].index ?? 0);
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const version = match[1]?.trim() ?? "";
    const parsed = parseSemver(version);
    if (parsed && isNewerVersion(parsed, latest)) continue;
    const start = match.index ?? 0;
    const end = matches[i + 1]?.index ?? markdown.length;
    filtered += markdown.slice(start, end);
  }
  return filtered;
}

/** Splits Keep a Changelog markdown into non-empty release sections, newest first. */
export function parseChangelog(markdown: string): ChangelogSection[] {
  const matches = [...markdown.matchAll(RELEASE_HEADING)];
  const sections: ChangelogSection[] = [];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const version = match[1]?.trim();
    if (!version) continue;
    const start = (match.index ?? 0) + match[0].length;
    const end = matches[i + 1]?.index ?? markdown.length;
    const body = markdown.slice(start, end).trim();
    if (!body) continue;
    const slug = version.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
    sections.push({
      version,
      date: match[2] ?? null,
      anchor: version.toLowerCase() === "unreleased" ? "unreleased" : `v${slug}`,
      body,
    });
  }
  return sections;
}

/** Scopes rendered heading IDs to their release so repeated headings (Added, Fixed, etc.) stay unique. */
export function prefixHeadingIds(html: string, prefix: string): string {
  return html.replace(
    /(<h[1-6]\b[^>]*\bid=")([^"]+)(")/g,
    (_match, open: string, id: string, close: string) => `${open}${prefix}-${id}${close}`,
  );
}

/** Formats an ISO release date (`YYYY-MM-DD`) in UTC so builds never shift a day across timezones. */
export function formatReleaseDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  if (!year || !month || !day) return date;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}
