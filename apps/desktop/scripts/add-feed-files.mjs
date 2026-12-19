// Adds the files of the update feed at argv[3] to the feed at argv[2], for the same version.
// The RPM is packaged in a run of its own, since that run marks the app's resources with its
// package type, and AppImage and RPM installs both read latest-linux.yml.
import { readFileSync, writeFileSync } from "node:fs";
import { parse, parseDocument } from "yaml";

const [target, source] = process.argv.slice(2);
if (!target || !source) throw new Error("Usage: add-feed-files.mjs <feed.yml> <other-feed.yml>");
// Edits the document so every other line keeps the form electron-builder wrote.
const feed = parseDocument(readFileSync(target, "utf8"));
const other = parse(readFileSync(source, "utf8"));
const files = feed.get("files");
if (!files?.items || !Array.isArray(other?.files) || feed.get("version") !== other.version) {
  throw new Error("Both feeds must list files for the same version.");
}
for (const file of other.files) files.add(feed.createNode(file));
writeFileSync(target, String(feed));
