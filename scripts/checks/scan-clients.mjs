import { getJscpdReport } from "jscpd";

const DEFAULT_IGNORES = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*.test-support.*",
  "**/*.d.ts",
  "**/__tests__/**",
];

export function scanClients(paths, base, extraIgnore = []) {
  const report = getJscpdReport([
    ...paths,
    ...(base ? ["--baseline-from-ref", base] : []),
    "--absolute",
    "--fail-on-empty",
    "--workers",
    "2",
    "--pattern",
    "**/*.{ts,tsx}",
    "--ignore",
    [...DEFAULT_IGNORES, ...extraIgnore].join(","),
    "--skip-comments",
    "--min-lines",
    "6",
    "--min-tokens",
    "55",
    "--ignore-identifiers=consistent",
    "--similarity=0.55",
    "--min-nodes",
    "40",
    "--max-gap-lines",
    "10",
    "--cross-formats",
    "typescript,tsx",
  ]);

  return { ...report, duplicates: report.duplicates.filter((match) => !renamedList(match)) };
}

// A dependency array and an unrelated set of destructured props look identical
// under consistent renaming. Allow the opening and closing lines around a list.
function renamedList({ kind, fragment }) {
  if (kind !== "renamed") return false;
  const lines = fragment.trim().split("\n");
  const names = lines.filter((line) => /^\s*[A-Za-z_$][\w$]*,?\s*$/.test(line));
  return names.length >= 12 && lines.length - names.length <= 3;
}
