export type ChangelogSection = {
  version: string;
  date: string | null;
  anchor: string;
  body: string;
};

const RELEASE_HEADING = /^## \[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?\s*$/gm;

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
