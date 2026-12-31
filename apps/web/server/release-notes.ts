import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseChangelog } from "@rakazo/core/release-notes";
import type { Plugin } from "vite";

const MODULE_ID = "virtual:release-notes";
const RESOLVED_ID = `\0${MODULE_ID}`;
const CHANGELOG_FILE = path.resolve(import.meta.dirname, "../../../CHANGELOG.md");
const REPOSITORY_FILES = "https://github.com/elie222/rakazo/blob/main/";
const RELEASE_COUNT = 5;

/** The latest releases in `CHANGELOG.md`, with links to repository files made absolute. */
export function latestReleases(changelog: string) {
  return parseChangelog(changelog)
    .filter((release) => release.anchor !== "unreleased")
    .slice(0, RELEASE_COUNT)
    .map(({ version, date, body }) => ({
      version,
      date,
      body: body.replace(/\]\((?![a-z][a-z0-9+.-]*:|#|\/)/gi, `](${REPOSITORY_FILES}`),
    }));
}

/** Builds the release notes into the client, so they always describe the version that is running. */
export function releaseNotes(): Plugin {
  return {
    name: "rakazo-release-notes",
    resolveId: (id) => (id === MODULE_ID ? RESOLVED_ID : undefined),
    async load(id) {
      if (id !== RESOLVED_ID) return;
      this.addWatchFile(CHANGELOG_FILE);
      const releases = latestReleases(await readFile(CHANGELOG_FILE, "utf8"));
      return `export const releases = ${JSON.stringify(releases)};`;
    },
  };
}
