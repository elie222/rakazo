# Repo checks

Fast, offline checks of repo conventions. Run them with `pnpm checks`; CI runs every `*.test.mjs` here in the lint job, so keep each one to plain Node with no build step and well under a second.

## Ratchets

A ratchet lets a rule land before the old code is clean. Each rule freezes today's count of violations per file in a baseline. A file above its count fails, and a file missing from the baseline is allowed none, so new code obeys the rule at once.

### Add a rule

Add two files under `ratchets/`, in the topic folder that fits (`ui`, `tests`, `state`, `async`, `crypto`) or at its top level. Nothing else needs editing: rules are discovered from the directory and its topic folders, and the file name is the rule name.

`<rule-name>.mjs` exports:

- `message`: what to do instead, written for whoever just tripped the rule. Name the fix, not only the ban.
- `include`, and optionally `exclude`: globs over repo-relative paths (`**`, `*`, `?`, `{a,b}`).
- `pattern`, a RegExp counted per file, or `count(text, path)` for what a regex cannot express. `count` returns its hits as a list of `{ line, text }`, so a failure can point at each one.

`<rule-name>.baseline.json`, next to it, is written by:

```
node scripts/checks/ratchets.mjs --freeze <rule-name>
```

Read a sample of the frozen hits before committing, and tighten the pattern until they are all real. A rule with no violations needs no baseline.

### Clean up

A fix must also tighten that rule's baseline, or the freed allowance would let a new violation back in. The check fails on any entry above the current count and names the command:

```
node scripts/checks/ratchets.mjs --tighten <rule-name>
```

It lowers that rule's counts to the current ones and drops files that are gone or clean. It never raises a count or adds a file. Name the rule you worked on, so the PR leaves other baselines alone; without a name it tightens every rule.

### Raising a baseline

Raising a count or adding a file is a hand edit that review will see. It is fine when the violations only moved: a file was renamed or split, so the total does not grow. Otherwise fix the code, or fix the rule if the hit is a false positive.

The 1,000-line limit is stricter. Keep the `max-file-lines.mjs` rule name and its baseline together. A Git-detected source rename can transfer its existing allowance once. A split must keep each new file within the limit, even if the total excess shrinks.

## Unreferenced exports

`no-unreferenced-exports.test.mjs` fails when an export in `apps/*` or `packages/*` is named in no other tracked file: delete the code, or drop `export` when only its own file uses it. Its baseline lists today's leftovers as `path:name`; the check also fails on a line that is already fixed, so run `node scripts/checks/no-unreferenced-exports.mjs --tighten` after a cleanup to drop it. Tightening never adds lines; adding one is a hand edit that review will see.

## Duplicate comments

`no-duplicate-comments.test.mjs` scans production `.ts`/`.tsx`/`.js`/`.mjs` files (skipping tests, generated files, lint directives and license headers) and fails when a normalized comment sentence of 5 or more words appears in 3 or more files beyond its baseline count. Extract the shared primitive or check instead of repeating the note; run `node scripts/checks/no-duplicate-comments.mjs --tighten` after removing copies to lower the baseline.

## Compatibility shims

Code kept only so the previous release keeps working during a deploy carries `compat-shim(after vX.Y.Z)` in a comment, naming the latest release in `CHANGELOG.md` when it was added. The shim ships in the next release; once a second one follows, nothing running needs it, and `compat-shims.test.mjs` fails until it is removed. That failure usually lands on the release pull request, which removes the shims it names. Migrations are not scanned: an applied migration never changes, so a shim it creates is removed by a later migration, with the marker on the code that still relies on it.

The `no-unmarked-compat-shims` ratchet flags server-side comments describing previous-release, older-worker, pre-vN or rolling-deploy compatibility without a `compat-shim(after vX.Y.Z)` marker. Existing unmarked sites are frozen in its baseline; after marking or removing one, run `node scripts/checks/ratchets.mjs --tighten no-unmarked-compat-shims`.

## Pull request metadata

`pr-metadata.mjs` holds a pull request's title, description sections, public-text hygiene and file scope (CHANGELOG only in release PRs, translation catalogs only in translation PRs). The required `ci / Tests / Checks` job includes the size comparison against the merge commit’s first parent. Before running workspace code, it loads the default branch’s checker from that parent or fetches the default branch for other targets. Only the original pre-size checker blob triggers bootstrap from the proposed revision. The separate `PR metadata` workflow runs the trusted checker on the merge diff without checking out pull request code. Bots skip editorial checks. The checker reads changed source blobs directly from Git and measures them with the default branch’s size rule, even when a pull request edits the rule or its exclusions. Its pure functions are tested in `pr-metadata.test.mjs` like the other checks.

Require up-to-date branches so the comparison runs again after the base moves. Use repository rules to require trusted review for changes to both workflow directories (`.github/workflows/` and `.depot/workflows/`) and the size policy under `scripts/checks/`. This includes `pr-metadata.mjs`, `ratchets.mjs`, `file-kinds.mjs`, the `max-file-lines` rule and baseline, and any helpers they import. A policy edit affects subsequent pull requests even if the edit itself changes no oversized files.

## Web and mobile duplication

Run `pnpm duplicates --report` to see cross-client matches ranked by size. The pinned jscpd binary runs locally over production TypeScript and TSX. It compares token sequences with consistent renames, joins close matches across small edits, and compares function syntax trees. No code leaves the machine.

`pnpm lint` checks for new matches of at least 80 tokens. Similar matches also need a score of at least 0.80. PR lint compares with the merge commit’s first parent using `pnpm lint --compare-base`. For smaller or less similar matches it posts one notice per file pair, showing the largest new match. Run the full report to see every location.

The scanner looks across gaps of up to ten lines and reports structural similarity from 0.55 to catch shared logic around different API calls. It skips renamed fragments made up of long identifier lists, such as React dependencies and destructured props. Exact copies still count. A match can be intentional, and different implementations can have the same bug or diverge without matching. Use shared behavior tests for invariants.

The baseline records each pair of paths and a digest of both fragments without line numbers. After removing a match or deciding it belongs on both platforms, run `pnpm duplicates --write-baseline` and review the diff. Explain any new allowances in the PR.

## Nightly repo-wide duplication

`pnpm duplicates:repo` runs the same jscpd scanner over `apps/api/src` and `packages/*` (excluding `packages/testkit`, generated files and vendored UI components) against `scripts/checks/repo-duplicates.baseline.json`. It runs in `.github/workflows/nightly-verification.yml` rather than PR lint so PR CI stays fast while catching new cross-file copy-paste daily. Use `--report` to inspect matches, `--tighten` to drop resolved allowances, or `--write-baseline` for intentionally separate matches.
