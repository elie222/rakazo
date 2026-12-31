import { expect, it } from "vitest";
import { latestReleases } from "./release-notes.js";

it("keeps the five latest published releases and points repository links at GitHub", () => {
  const older = [4, 3, 2, 1, 0].map((minor) => `## [0.${minor}.0] - 2026-01-01\n\n- Older`);
  const releases = latestReleases(
    [
      "# Changelog",
      "## [Unreleased]\n\n- Not shipped",
      "## [0.5.0] - 2026-01-02\n\n- See [voice](docs/voice.md) and [site](https://example.test/a).",
      ...older,
    ].join("\n\n"),
  );
  expect(releases.map((release) => release.version)).toEqual([
    "0.5.0",
    "0.4.0",
    "0.3.0",
    "0.2.0",
    "0.1.0",
  ]);
  expect(releases[0]).toEqual({
    version: "0.5.0",
    date: "2026-01-02",
    body: "- See [voice](https://github.com/elie222/rakazo/blob/main/docs/voice.md) and [site](https://example.test/a).",
  });
});
