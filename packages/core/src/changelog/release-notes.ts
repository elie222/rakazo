type ChangelogSection = {
  version: string;
  date: string | null;
  anchor: string;
  body: string;
};

export const RELEASE_HEADING = /^## \[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?\s*$/gm;

/** Splits Keep a Changelog markdown into non-empty release sections, newest first. */
export function parseChangelog(markdown: string): ChangelogSection[] {
  const matches = [...markdown.matchAll(RELEASE_HEADING)];
  const sections: ChangelogSection[] = [];
  for (const [i, match] of matches.entries()) {
    const version = match[1]?.trim();
    if (!version) continue;
    const start = match.index + match[0].length;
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
