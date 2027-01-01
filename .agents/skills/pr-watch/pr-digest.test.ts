import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./pr-digest", import.meta.url));
const mockGh = `#!/usr/bin/env bash
set -u
if [[ "\${1:-}" == "repo" && "\${2:-}" == "view" ]]; then
  printf '%s\\n' "example/project"
  exit 0
fi
if [[ "\${1:-}" == "pr" && "\${2:-}" == "view" ]]; then
  for arg in "$@"; do
    if [[ "$arg" == "--jq" ]]; then
      printf '%s\\n' "abc"
      exit 0
    fi
  done
  printf '%s\\n' '{"headRefOid":"abc","state":"OPEN","mergeable":"MERGEABLE","headRefName":"topic","reviewDecision":""}'
  exit 0
fi
if [[ "\${1:-}" != "api" ]]; then
  exit 2
fi
endpoint=""
sent=""
jq_filter=""
has_h=0
prev=""
for arg in "$@"; do
  if [[ "$prev" == "-H" ]]; then
    sent="$arg"
    has_h=1
  elif [[ "$prev" == "--jq" ]]; then
    jq_filter="$arg"
  fi
  if [[ -z "$endpoint" && ( "$arg" == "graphql" || "$arg" == repos/* ) ]]; then
    endpoint="$arg"
  fi
  prev="$arg"
done
if [[ "$endpoint" == "graphql" ]]; then
  printf '%s\\n' "viewer"
  exit 0
fi
if [[ "$endpoint" == */replies ]]; then
  printf 'POST\\n' >> "$CALLS"
  exit 1
fi
if [[ "$endpoint" == */pulls/comments/* ]]; then
  printf '%s\\n' "1"
  exit 0
fi
if [[ "$endpoint" == */actions/jobs/* ]]; then
  job_id="\${endpoint##*/}"
  steps_file="$RESPONSES/steps-$job_id.json"
  if [[ -f "$steps_file" ]]; then
    exec jq -r "$jq_filter" "$steps_file"
  fi
  printf '{"steps":[]}' | exec jq -r "$jq_filter"
fi
kind=""
sequenced=0
if [[ "$endpoint" == */check-runs\\?* ]]; then
  printf 'x' >> "$POLLS"
  kind="checks"
  sequenced=1
elif [[ "$endpoint" == */status\\?* ]]; then
  kind="statuses"
  sequenced=1
elif [[ "$endpoint" == */actions/runs\\?* ]]; then
  kind="workflows"
  sequenced=1
elif [[ "$endpoint" == */issues/* ]]; then
  kind="conversations"
  sequenced=1
elif [[ "$endpoint" == */reviews\\?* ]]; then
  kind="reviews"
elif [[ "$endpoint" == */comments\\?* ]]; then
  kind="inline"
elif [[ "$endpoint" =~ /pulls/[0-9]+$ ]]; then
  kind="pull"
elif [[ "$endpoint" == */branches/main ]]; then
  kind="branch"
else
  exit 2
fi
if [[ "\${LIMITED_COUNT:-0}" -gt 0 ]]; then
  seen_limited=""
  [[ -f "$LIMITED" ]] && seen_limited="$(<"$LIMITED")"
  if [[ "\${#seen_limited}" -lt "$LIMITED_COUNT" ]]; then
    printf 'x' >> "$LIMITED"
    printf 'HTTP/2.0 403 Forbidden\\nX-Ratelimit-Remaining: 0\\nX-Ratelimit-Reset: %s\\n\\n{}\\n' "$(date +%s)"
    exit 1
  fi
fi
if [[ "$sequenced" -eq 1 ]]; then
  polls_str=""
  [[ -f "$POLLS" ]] && polls_str="$(<"$POLLS")"
  idx="\${#polls_str}"
  max="$(<"$RESPONSES/$kind.count")"
  if [[ "$idx" -lt 1 ]]; then idx=1; fi
  if [[ "$idx" -gt "$max" ]]; then idx="$max"; fi
  base="$RESPONSES/$kind.$idx"
else
  base="$RESPONSES/$kind"
fi
etag="$(<"$base.etag")"
if [[ "$has_h" -eq 1 && "$sent" == "If-None-Match: $etag" ]]; then
  printf '304\\n' >> "$CALLS"
  printf 'HTTP/2.0 304 Not Modified\\n\\n'
  exit 1
fi
printf 'HTTP/2.0 200 OK\\n'
if [[ "\${NO_ETAG:-0}" != "1" ]]; then
  printf 'Etag: %s\\n' "$etag"
fi
printf '\\n'
cat "$base.body"
printf '\\n'
`;

function comment({
  id = 12,
  body = "Please fix this",
  user = "reviewer",
  kind = "User",
  updated = "2026-01-01T00:00:00Z",
} = {}) {
  return {
    id,
    body,
    user: { login: user, type: kind },
    created_at: updated,
    updated_at: updated,
    html_url: `https://github.com/example/project/pull/1#issuecomment-${id}`,
  };
}

function writeResponse(basePath: string, body: unknown) {
  const json = JSON.stringify(body);
  const etag = `W/"${createHash("sha1").update(json).digest("hex")}"`;
  writeFileSync(`${basePath}.body`, json);
  writeFileSync(`${basePath}.etag`, etag);
}

function writeSequence(dir: string, kind: string, items: unknown[]) {
  writeFileSync(join(dir, `${kind}.count`), String(items.length));
  items.forEach((item, index) => {
    writeResponse(join(dir, `${kind}.${index + 1}`), item);
  });
}

let sharedBinDir: string | undefined;

function getSharedBinDir() {
  if (!sharedBinDir) {
    sharedBinDir = mkdtempSync(join(tmpdir(), "pr-digest-bin-"));
    writeFileSync(join(sharedBinDir, "gh"), mockGh, { mode: 0o755 });
  }
  return sharedBinDir;
}

afterAll(() => {
  if (sharedBinDir) {
    rmSync(sharedBinDir, { recursive: true, force: true });
    sharedBinDir = undefined;
  }
});

function runDigest(
  fixture: {
    conversation?: object[];
    conversations?: object[][];
    inline?: object[];
    reviews?: object[];
    body?: string;
    check?: object;
    checks?: object[];
    statuses?: object[][];
    workflows?: object[][];
    rateLimited?: number;
    noEtag?: boolean;
    required?: string[];
    labels?: string[];
    steps?: Record<string, object[]>;
  },
  ...args: string[]
) {
  const root = mkdtempSync(join(tmpdir(), "pr-digest-test-"));
  try {
    const responses = join(root, "responses");
    mkdirSync(responses);
    const binDir = getSharedBinDir();
    const checks = fixture.checks ?? [
      fixture.check ?? { name: "tests", status: "completed", conclusion: "success", html_url: "" },
    ];
    writeSequence(
      responses,
      "checks",
      checks.map((poll) => ({ check_runs: Array.isArray(poll) ? poll : [poll] })),
    );
    writeSequence(
      responses,
      "statuses",
      (fixture.statuses ?? [[]]).map((statuses) => ({ statuses })),
    );
    writeSequence(
      responses,
      "workflows",
      (fixture.workflows ?? [[]]).map((runs) => ({
        workflow_runs: runs.map((run) => ({ event: "pull_request", ...run })),
      })),
    );
    writeSequence(
      responses,
      "conversations",
      fixture.conversations ?? [fixture.conversation ?? []],
    );
    writeResponse(join(responses, "reviews"), fixture.reviews ?? []);
    writeResponse(join(responses, "inline"), fixture.inline ?? []);
    writeResponse(join(responses, "pull"), {
      title: "Title",
      body: fixture.body ?? "Original",
      head: { sha: "abc" },
      base: { ref: "main" },
      labels: fixture.labels?.map((name) => ({ name })),
    });
    writeResponse(
      join(responses, "branch"),
      fixture.required
        ? { protection: { required_status_checks: { contexts: fixture.required } } }
        : {},
    );
    for (const [jobId, steps] of Object.entries(fixture.steps ?? {})) {
      writeFileSync(join(responses, `steps-${jobId}.json`), JSON.stringify({ steps }));
    }
    const callsPath = join(root, "calls");
    const pollsPath = join(root, "polls");
    const result = spawnSync("bash", [script, ...(args.length ? args : ["1"])], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH}`,
        RESPONSES: responses,
        CALLS: callsPath,
        POLLS: pollsPath,
        LIMITED: join(root, "limited"),
        LIMITED_COUNT: String(fixture.rateLimited ?? 0),
        NO_ETAG: fixture.noEtag ? "1" : "0",
        PR_DIGEST_POLL: "0",
        PR_DIGEST_SEEN_DIR: join(root, "seen"),
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).not.toContain("jq: error");
    return {
      ...result,
      calls: existsSync(callsPath) ? readFileSync(callsPath, "utf8") : "",
      polls: existsSync(pollsPath) ? readFileSync(pollsPath, "utf8").length : 0,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const reply = (id: number, body: string) =>
  comment({ id, body, user: "viewer", updated: "2026-01-02T00:00:00Z" });
const shown = (stdout: string, id: number) => stdout.includes(`[${id}] `);

describe("pr-digest", () => {
  it("does not infer whether tests ran from skipped steps after a failed step", () => {
    const names = ["Run pnpm test:integration", "Install dependencies"];
    const result = runDigest({
      checks: [
        names.map((_, index) => ({
          name: `Job ${index}`,
          status: "completed",
          conclusion: "failure",
          html_url: `https://github.com/example/project/actions/runs/1/job/${index + 2}`,
        })),
      ],
      steps: Object.fromEntries(
        names.map((name, index) => [
          index + 2,
          [
            { name, number: 1, conclusion: "failure" },
            { name: "Upload report", number: 2, conclusion: "skipped" },
          ],
        ]),
      ),
    });
    expect(result.status).toBe(10);
    for (const name of names) {
      expect(result.stdout).toContain(`step "${name}" failure (later steps skipped)`);
    }
    expect(result.stdout).not.toContain("tests did not run");
  });

  it("keeps conversation comments open until a later reply quotes the full permalink", () => {
    const url = (id: number) => comment({ id }).html_url;
    const replies: [number, string, boolean][] = [
      [21, url(21), false],
      [22, `[fixed](${url(22)})`, false],
      [23, `${url(23)}.`, false],
      [24, `${url(24)}3.`, true],
      [25, `${url(25)}3`, true],
      [26, "#issuecomment-26", true],
    ];
    const edited = comment({ id: 27, updated: "2026-01-03T00:00:00Z" });
    const actionable: [number, string, string, string][] = [
      [31, "reviewer", "User", "[vc]: Please fix this"],
      [32, "unknown[bot]", "Bot", "[vc]: Please fix this"],
      [33, "reviewer", "User", "<h3>Greptile Summary</h3>"],
      [34, "reviewer", "User", "<!-- greptile_summary -->"],
      [35, "coderabbitai[bot]", "Bot", "<!-- coderabbit-ai-generated:v1 -->\nPlease fix this"],
      [36, "reviewer", "User", "Fix \x1b]0;title\x07 this"],
      [37, "reviewer", "User", "/agentic_review"],
    ];
    const result = runDigest({
      conversation: [
        ...replies.map(([id]) => comment({ id })),
        ...replies.map(([id, body]) => reply(id + 100, body)),
        edited,
        reply(127, edited.html_url),
        comment({ id: 28 }),
        ...actionable.map(([id, user, kind, body]) => comment({ id, user, kind, body })),
      ],
      // An inline reply never closes a conversation comment.
      inline: [{ ...reply(128, "Already fixed"), in_reply_to_id: 19 }],
    });
    expect(result.status).toBe(11);
    for (const [id, , open] of replies) expect(shown(result.stdout, id)).toBe(open);
    for (const id of [27, 28, ...actionable.map(([id]) => id)]) {
      expect(shown(result.stdout, id)).toBe(true);
    }
    expect(result.stdout).toContain("(0 noise)");
    expect(result.stdout).not.toContain("\x1b");
    expect(result.stdout).not.toContain("\x07");
  });

  it("ignores status chrome only from the automation that posts it", () => {
    const result = runDigest({
      conversation: [
        comment({ id: 41, user: "vercel[bot]", kind: "Bot", body: "[vc]: generated deployment" }),
        comment({
          id: 52,
          user: "vercel[bot]",
          kind: "Bot",
          body: "@someone is attempting to deploy",
        }),
        comment({
          id: 53,
          user: "github-actions[bot]",
          kind: "Bot",
          body: "<!-- rakazo-playwright-screenshots -->\n<!-- screenshot-commit:abc -->\n### Playwright screenshots\n",
        }),
        comment({
          id: 42,
          user: "github-actions[bot]",
          kind: "Bot",
          body: "<!-- rakazo-playwright-screenshots -->\n### Playwright screenshots\n",
        }),
        comment({
          id: 43,
          user: "greptile-apps[bot]",
          kind: "Bot",
          body: "<!-- greptile_summary -->\n\n<h2>Summary</h2>",
        }),
        comment({
          id: 44,
          user: "coderabbitai[bot]",
          kind: "Bot",
          body: "<!-- coderabbit-ai-generated:v1 -->\n\n<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n",
        }),
        comment({
          id: 45,
          user: "qodo-code-review[bot]",
          kind: "Bot",
          body: "<h3>PR Summary by Qodo</h3>\n\nFixes the thing",
        }),
        comment({
          id: 46,
          user: "qodo-code-review[bot]",
          kind: "Bot",
          body: "\n<h3>Code Review by Qodo</h3>\n\n<!-- https://github.com/example/project/commit/abc0000 -->\n",
        }),
        comment({
          id: 47,
          user: "qodo-code-review[bot]",
          kind: "Bot",
          body: "<!-- qodo:billing-blocked -->\n\nQodo reviews are paused.",
        }),
        comment({
          id: 49,
          user: "qodo-free-for-open-source-projects[bot]",
          kind: "Bot",
          body: "\n<h3>Qodo is busy working</h3>\n\nCheck back in a few minutes.",
        }),
        comment({ id: 48, user: "github-actions[bot]", kind: "Bot", body: "/agentic_review" }),
        comment({ id: 54, user: "github-actions[bot]", kind: "Bot", body: "@greptileai" }),
        comment({
          id: 51,
          user: "qodo-free-for-open-source-projects[bot]",
          kind: "Bot",
          body: "[Code review](https://github.com/o/r/pull/1#issuecomment-1) by qodo was updated up to the latest commit https://github.com/o/r/commit/abc",
        }),
        comment({
          id: 50,
          user: "github-actions[bot]",
          kind: "Bot",
          body: "<!-- rakazo-preview -->\n**Preview:** https://example.fly.dev",
        }),
      ],
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("(14 noise)");
  });

  describe("Qodo review comment", () => {
    const finding = (n: number, title: string, tags: string[], detail = `Details for ${n}.`) =>
      `<details>\n<summary>  ${n}.  ${title} ${tags.map((t) => `<code>${t}</code>`).join(" ")}</summary>\n\n<br/>\n\n> <details open>\n><summary>Description</summary>\n><br/>\n>\n><pre>\n>${detail}\n></pre>\n></details>\n\n<hr/>\n</details>\n`;
    const sticky = (current: string[], previous: string[] = [], id = 60) =>
      comment({
        id,
        user: "qodo-free-for-open-source-projects[bot]",
        kind: "Bot",
        body: [
          "<h3>Code Review by Qodo</h3>\n\n<code>🐞 Bugs (3)</code>\n",
          ...current,
          "<!-- https://github.com/example/project/commit/abc0000000000000000000000000000000000000 -->\n",
          ...(previous.length
            ? [
                "<details>\n<summary><strong>Previous reviews</strong></summary>\n",
                ...previous,
                "</details>",
              ]
            : []),
        ].join("\n"),
      });
    const bug = ["🐞 Bug", "≡ Correctness"];

    it("lists unresolved findings from the latest review and blocks on them", () => {
      const result = runDigest({
        conversation: [
          sticky(
            [
              finding(1, "Cache misses a key", [...bug, "⭐ New"], "<b><i>lookup</i></b> skips it"),
              finding(2, "Retry can loop", bug),
              finding(3, "<s>Fixed earlier</s>", ["✓ Resolved"]),
              finding(4, "<s>Code moved</s>", ["⊘ Outdated"]),
              finding(5, "Escape \x1b]0;title\x07here", ["🐞 Bug\x1b[31m"]),
              "<details>\n<summary>  6.  No description <code>🐞 Bug</code></summary>\n</details>\n",
            ],
            [finding(1, "Only in an older review", bug)],
          ),
          comment({
            id: 61,
            user: "qodo-free-for-open-source-projects[bot]",
            kind: "Bot",
            body: "<h3>PR Summary by Qodo</h3>\n\nAdds a cache",
          }),
        ],
      });
      expect(result.status).toBe(11);
      expect(result.stdout).toContain("qodo reviewed head · 4 open · 0 answered");
      expect(result.stdout).toContain(
        "(qodo 1):0\n  Cache misses a key [🐞 Bug, ≡ Correctness, new] lookup skips it",
      );
      expect(result.stdout).toContain("Retry can loop [🐞 Bug, ≡ Correctness] Details for 2.");
      for (const gone of [
        "Fixed earlier",
        "Code moved",
        "Only in an older review",
        "Adds a cache",
      ]) {
        expect(result.stdout).not.toContain(gone);
      }
      expect(result.stdout).toContain("(2 noise)");
      expect(result.stdout).toContain("Escape ]0;titlehere [🐞 Bug[31m]");
      expect(result.stdout).toContain("(qodo 6):0\n  No description [🐞 Bug] \n");
      expect(result.stdout).not.toContain("\x1b");
      expect(result.stdout).not.toContain("\x07");
    });

    it("shows Qodo advice without requiring a reply and keeps serious findings open", () => {
      const rule = ["📘 Rule violation", "⚙ Maintainability"];
      const advice = [
        finding(1, "Move the helper", [...rule, "⭐ New"]),
        finding(2, "Low impact", [...bug, "🟢 Low"]),
        finding(3, "Minor regression", [...bug, "Medium"]),
      ];
      const quiet = runDigest({ conversation: [sticky(advice)] });
      expect(quiet.status).toBe(0);
      expect(quiet.stdout).toContain("advisory (qodo 1) Move the helper");
      expect(quiet.stdout).toContain("advisory (qodo 3) Minor regression");

      const mixed = runDigest({
        conversation: [
          sticky([
            ...advice,
            finding(4, "Exposes credentials", [...rule, "Security"]),
            finding(5, "Drops writes", [...rule, "🔴 High"]),
            finding(6, "Low severity in title only", ["Unknown"]),
            finding(7, "Unexpected classification", [...rule, "Blocker"]),
            finding(8, "Unrecognized impact", ["Medium", "Unknown"]),
            finding(9, "Conflicting categories", [...rule, ...bug]),
          ]),
        ],
      });
      expect(mixed.status).toBe(11);
      expect(mixed.stdout).toContain("6 open · 0 answered");
      expect(mixed.stdout).toContain("Exposes credentials [");
      expect(mixed.stdout).toContain("Drops writes [");
      expect(mixed.stdout).toContain("Low severity in title only [");
    });

    it("shows advice without claiming a completed review when the commit marker is missing", () => {
      const review = sticky([
        finding(1, "Move the helper", ["📘 Rule violation", "⚙ Maintainability"]),
      ]);
      review.body = review.body.replace(/<!-- .*? -->/, "");
      const result = runDigest({ conversation: [review] });
      expect(result.stdout).toContain("advisory (qodo 1) Move the helper");
      expect(result.stdout).toContain("VERDICT pending (Qodo review)");
    });

    it("stops blocking on a finding your reply quotes, even after Qodo edits the comment", () => {
      const current = sticky([
        finding(1, "Don&#x27;t drop the key", bug),
        finding(2, "Retry can loop", bug),
        finding(3, "Retry", bug),
      ]);
      const edited = { ...current, updated_at: "2026-01-05T00:00:00Z" };
      const answer = reply(
        70,
        `Declined [Don't drop the key](${current.html_url}): the key is rebuilt on read.`,
      );
      const both = reply(71, `${current.html_url} don't drop the key, retry can loop: intended.`);
      const unlinked = reply(72, "Retry can loop is intended.");

      const partial = runDigest({ conversation: [edited, answer, unlinked] });
      expect(partial.status).toBe(11);
      expect(partial.stdout).toContain("2 open · 1 answered");
      expect(partial.stdout).toContain("answered (qodo 1) Don't drop the key");
      expect(partial.stdout).toContain("Retry can loop [");

      // Quoting "Retry can loop" does not also answer "Retry".
      const longer = runDigest({ conversation: [edited, both] });
      expect(longer.status).toBe(11);
      expect(longer.stdout).toContain("1 open · 2 answered");
      expect(longer.stdout).toContain("Retry [");

      const retry = reply(73, `${current.html_url} Retry: intended too.`);
      const done = runDigest({ conversation: [edited, both, retry] });
      expect(done.status).toBe(0);
      expect(done.stdout).toContain("0 open · 3 answered");
    });

    it("keeps checks-green PRs pending while Qodo restarts its review", () => {
      const old = sticky([]);
      old.body = old.body.replace("abc0000", "def0000");
      const restarting = sticky([], [], 62);
      restarting.body = "\n<h3>Code Review by Qodo</h3>\n<h3>New Review Started</h3>\n";
      const result = runDigest({ conversation: [old, restarting] });
      expect(result.status).toBe(12);
      expect(result.stdout).toContain("qodo reviewed def00000, not the head yet");
    });

    it("wakes when a checks-green PR gets Qodo's terse clean review of its head", () => {
      const stale = sticky([]);
      stale.body = stale.body.replace("abc0000", "def0000");
      const clean = comment({
        id: 62,
        user: "qodo-free-for-open-source-projects[bot]",
        kind: "Bot",
        body: "No code issues found.\n<!-- https://github.com/example/project/commit/abc0000 -->",
      });
      const result = runDigest(
        { conversations: [[stale], [stale], [stale, clean]] },
        "--watch",
        "1",
      );
      expect(result.stdout).toContain("VERDICT green");
      expect(result.stdout).toContain("qodo reviewed head");
    });

    it("keeps Qodo's updated head review ahead of a separately posted review of an older commit", () => {
      const current = { ...sticky([]), updated_at: "2026-01-03T00:00:00Z" };
      const older = comment({
        id: 62,
        user: "qodo-free-for-open-source-projects[bot]",
        kind: "Bot",
        updated: "2026-01-02T00:00:00Z",
        body: "No code issues found.\n<!-- https://github.com/example/project/commit/def0000 -->",
      });
      const result = runDigest({ conversation: [current, older] });
      expect(result.stdout).toContain("qodo reviewed head");
    });

    it("waits during the handoff after a Qodo blocked notice", () => {
      const blocked = comment({
        user: "qodo-free-for-open-source-projects[bot]",
        kind: "Bot",
        body: "<!-- qodo:billing-blocked -->\n\nQodo reviews are paused.",
      });
      const result = runDigest({ conversation: [blocked] });
      expect(result.stdout).toContain("VERDICT pending (Qodo review)");
    });

    it("waits when Qodo restarts after an earlier review of the current commit", () => {
      const restarting = {
        ...sticky([], [], 62),
        updated_at: "2026-01-02T00:00:00Z",
        body: "<h3>Code Review by Qodo</h3>\n<h3>New Review Started</h3>",
      };
      const result = runDigest({ conversation: [sticky([]), restarting] });
      expect(result.stdout).toContain("VERDICT pending (Qodo review)");
    });

    it("waits for CodeRabbit after a handoff even when its skipped check is already present", () => {
      const stale = sticky([]);
      stale.body = stale.body.replace("abc0000", "def0000");
      const skipped = {
        name: "CodeRabbit",
        status: "completed",
        conclusion: "skipped",
        app: { slug: "coderabbitai" },
      };
      const passed = { ...skipped, conclusion: "success" };
      const result = runDigest(
        { conversation: [stale], labels: ["review:cr"], checks: [skipped, skipped, passed] },
        "--watch",
        "1",
      );
      expect(result.stdout).toContain("VERDICT green");
    });

    it("accepts the Greptile summary once it covers the current commit", () => {
      const summary = (sha: string) =>
        comment({
          user: "greptile-apps[bot]",
          kind: "Bot",
          body: `<!-- greptile_summary -->\n\n<sub>Reviews (1) · Last reviewed commit: ["Change"](https://github.com/example/project/commit/${sha})</sub>`,
        });
      const stale = summary("def");
      for (const labels of [[], ["review:greptile"]]) {
        const result = runDigest(
          { labels, conversations: [[stale], [stale], [summary("abc")]] },
          "--watch",
          "1",
        );
        expect(result.stdout).toContain("VERDICT green");
      }
      const staleQodo = sticky([]);
      staleQodo.body = staleQodo.body.replace("abc0000", "def0000");
      const takeover = runDigest({ conversation: [staleQodo, summary("abc")] });
      expect(takeover.stdout).toContain("VERDICT green");
    });

    it("wakes the watch when an edit adds a finding", () => {
      const running = { name: "e2e", status: "in_progress", conclusion: null, html_url: "" };
      const result = runDigest(
        {
          check: running,
          conversation: [sticky([finding(1, "Retry can loop", [...bug, "⭐ New"])])],
        },
        "--watch",
        "1",
      );
      expect(result.stdout).toContain("VERDICT open-comments");
      expect(result.stdout).toContain("Retry can loop");
    });
  });

  it("only blocks effective change requests", () => {
    const cases: [string, string[], boolean][] = [
      ["approver", ["APPROVED"], false],
      ["commenter", ["COMMENTED"], false],
      ["requester", ["CHANGES_REQUESTED"], true],
      ["reapprover", ["CHANGES_REQUESTED", "APPROVED"], false],
      ["followup", ["CHANGES_REQUESTED", "COMMENTED"], true],
      ["dismissed", ["DISMISSED"], false],
    ];
    const reviews = cases.flatMap(([login, states], user) =>
      states.map((state, index) => ({
        id: user * 10 + index,
        state,
        body: "Review summary",
        submitted_at: `2026-01-0${index + 1}T00:00:00Z`,
        user: { login, type: "User" },
      })),
    );
    const result = runDigest({ reviews });
    expect(result.status).toBe(11);
    for (const [login, , blocks] of cases) {
      expect(result.stdout.includes(`] ${login} (review`)).toBe(blocks);
    }
  });

  it("requires a new reply after inline edits unless the bot confirmed the fix", () => {
    const thread = (id: number, root: object, replied: boolean) => [
      { ...root, id, path: "example.sh", line: 1, in_reply_to_id: null },
      ...(replied ? [{ ...reply(id + 100, "Fixed"), in_reply_to_id: id }] : []),
    ];
    const confirmed = {
      ...comment({ user: "coderabbitai[bot]", kind: "Bot" }),
      body: "Please fix this ✅ Confirmed as addressed",
      updated_at: "2026-01-03T00:00:00Z",
    };
    const result = runDigest({
      inline: [
        ...thread(51, comment({ updated: "2026-01-01T00:00:00Z" }), true),
        ...thread(52, comment({ updated: "2026-01-03T00:00:00Z" }), true),
        ...thread(53, confirmed, true),
        ...thread(54, confirmed, false),
      ],
    });
    expect(result.status).toBe(11);
    expect([51, 52, 53, 54].map((id) => shown(result.stdout, id))).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });

  it("does not retry failed replies", () => {
    const result = runDigest({}, "--reply", "12", "Fixed");
    expect(result.status).toBe(1);
    expect(result.calls).toBe("POST\n");
  });

  describe("workflow runs", () => {
    const passed = {
      name: "lint",
      status: "completed",
      conclusion: "success",
      html_url: "https://github.com/example/project/actions/runs/9/job/1",
    };
    const workflow = {
      name: "ci",
      status: "queued",
      conclusion: null,
      html_url: "https://github.com/example/project/actions/runs/7",
    };

    it("counts a queued workflow with no jobs as pending and names it", () => {
      const result = runDigest({ check: passed, workflows: [[workflow]] });
      expect(result.status).toBe(12);
      expect(result.stdout).toContain("checks 1 success · 1 workflow queued");
    });

    it("ignores a manually dispatched workflow on the same commit", () => {
      const result = runDigest({
        check: passed,
        workflows: [[{ ...workflow, event: "workflow_dispatch" }]],
      });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain("workflow queued");
    });

    it("fails on a workflow that ended without a failed job of its own", () => {
      const result = runDigest({
        check: passed,
        workflows: [[{ ...workflow, status: "completed", conclusion: "startup_failure" }]],
      });
      expect(result.status).toBe(10);
      expect(result.stdout).toContain("FAIL workflow ci [startup_failure]");
    });

    it("judges a workflow by its newest run on the commit", () => {
      const older = {
        ...workflow,
        workflow_id: 1,
        status: "completed",
        conclusion: "startup_failure",
        id: 1,
      };
      const newer = {
        ...older,
        conclusion: "success",
        id: 2,
        html_url: `${workflow.html_url}0`,
      };
      const result = runDigest({ check: passed, workflows: [[newer, older]] });
      expect(result.status).toBe(0);
    });

    it("does not count a failed workflow twice when its job failed", () => {
      const job = {
        ...passed,
        conclusion: "failure",
        html_url: "https://github.com/example/project/actions/runs/7/job/2",
      };
      const result = runDigest({
        check: job,
        workflows: [[{ ...workflow, status: "completed", conclusion: "failure" }]],
      });
      expect(result.status).toBe(10);
      expect(result.stdout).not.toContain("FAIL workflow");
    });
  });

  describe("--watch", () => {
    const running = { name: "e2e", status: "in_progress", conclusion: null, html_url: "" };
    const failed = { ...running, status: "completed", conclusion: "failure" };

    it("wakes for an unseen finding while checks are still running", () => {
      const result = runDigest({ check: running, conversation: [comment()] }, "--watch", "1");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("VERDICT open-comments");
      expect(result.stdout).toContain("Please fix this");
    });
    it("wakes when a check fails while others are still running", () => {
      const result = runDigest({ checks: [running, [failed, running]] }, "--watch", "1");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("VERDICT failures");
    });

    it("wakes when a commit status fails while checks are still running", () => {
      const result = runDigest(
        { check: running, statuses: [[], [{ context: "deploy", state: "failure" }]] },
        "--watch",
        "1",
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("VERDICT failures");
    });

    it("ignores sibling metadata on the same commit and links the watched failure", () => {
      const sibling = { context: "PR metadata #12", state: "failure" };
      const run = "https://github.com/example/project/actions/runs/123";
      const own = { context: "PR metadata #1", state: "failure", target_url: run };
      const digest = createHash("sha256")
        .update(JSON.stringify(["abc", "main", "Title", "Original"]) + "\n")
        .digest("hex");
      const success = { ...own, state: "success", description: `PR metadata ${digest}` };
      const passed = runDigest({ statuses: [[sibling, success]] });
      const edited = runDigest({ body: "Edited", statuses: [[success]] });
      expect(edited.stdout).toContain("VERDICT failures");
      expect(passed.stdout).toContain("VERDICT green");
      const failed = runDigest(
        { statuses: [[], [sibling], [sibling, own]], check: running },
        "--watch",
        "1",
      );
      expect(failed.stdout).toContain("VERDICT failures");
      expect(failed.stdout).toContain(`STATUS PR metadata #1 failure ${run}`);
      expect(failed.stdout).not.toContain(sibling.context);
    });

    const deployAuth = {
      context: "Vercel",
      state: "failure",
      description: "Authorization required to deploy.",
    };

    it("never waits on or wakes for the marketing site's deploy status", () => {
      const passed = { ...running, status: "completed", conclusion: "success" };
      const result = runDigest(
        { checks: [running, running, passed], statuses: [[], [deployAuth]] },
        "--watch",
        "1",
      );
      expect(result.stdout).toContain("VERDICT green");
      expect(result.stdout).not.toContain("STATUS Vercel");
    });

    it("re-reads unchanged data from its cache without spending rate limit", () => {
      const passed = { ...running, status: "completed", conclusion: "success" };
      const result = runDigest({ checks: [running, running, passed] }, "--watch", "1");
      expect(result.stdout).toContain("VERDICT green");
      // Conversation, review and status reads stay the same across polls.
      expect(result.calls.split("304").length - 1).toBeGreaterThan(5);
    });

    it("waits only for the checks the base branch requires", () => {
      const passed = { ...running, name: "tests", status: "completed", conclusion: "success" };
      const result = runDigest(
        { required: ["tests"], checks: [[passed, { ...running, name: "image" }]] },
        "--watch",
        "1",
      );
      expect(result.stdout).toContain("VERDICT green");
    });

    it("waits for metadata to register even when the required size checks finish first", () => {
      const name = "ci / Tests / Checks";
      const check = { ...running, name, status: "completed", conclusion: "success" };
      const sibling = { context: "PR metadata #12", state: "success" };
      const result = runDigest({ required: [name], check, statuses: [[sibling]] });
      expect(result.stdout).toContain("VERDICT pending (1)");
    });

    it("requires the trusted metadata status even when a PR job uses its name", () => {
      const name = "ci / Tests / Checks";
      const passed = { ...running, name, status: "completed", conclusion: "success" };
      const checks = [[passed, { ...passed, name: "PR metadata #1" }]];
      const result = runDigest({ required: [name], checks });
      expect(result.stdout).toContain("VERDICT pending (1)");
    });

    it("reports a blocked metadata trigger instead of waiting for a status it cannot post", () => {
      const name = "ci / Tests / Checks";
      const check = { ...running, name, status: "completed", conclusion: "success" };
      const blocked = {
        name: "PR metadata",
        event: "pull_request_target",
        status: "completed",
        conclusion: "startup_failure",
        html_url: "https://github.com/example/project/actions/runs/7",
      };
      const result = runDigest({ required: [name], check, workflows: [[blocked]] }, "--watch", "1");
      expect(result.stdout).toContain("VERDICT failures");
    });

    it("waits for pending metadata alongside static required checks", () => {
      const status = { context: "PR metadata #1", state: "pending" };
      const result = runDigest({ required: ["tests"], statuses: [[status]] });
      expect(result.stdout).toContain("VERDICT pending (1)");
    });

    it("waits for the requested Web E2E result even before it registers", () => {
      const passed = { ...running, name: "tests", status: "completed", conclusion: "success" };
      const result = runDigest({ required: ["tests"], check: passed }, "--web-e2e", "1");
      expect(result.stdout).toContain("VERDICT pending (1)");
    });

    it("waits for Web E2E without waiting for unrelated optional checks", () => {
      const passed = { ...running, name: "tests", status: "completed", conclusion: "success" };
      const browser = { ...running, name: "Web E2E / Web E2E" };
      const other = { ...running, name: "image" };
      const finished = { ...browser, status: "completed", conclusion: "success" };
      const result = runDigest(
        {
          required: ["tests"],
          checks: [
            [passed, browser, other],
            [passed, browser, other],
            [passed, finished, other],
          ],
        },
        "--watch",
        "--web-e2e",
        "1",
      );
      expect(result.stdout).toContain("VERDICT green");
    });

    it("waits for checks the base does not require when asked to", () => {
      const passed = { ...running, name: "tests", status: "completed", conclusion: "success" };
      const result = runDigest(
        { required: ["tests"], checks: [[passed, { ...running, name: "image" }]] },
        "--all-checks",
        "1",
      );
      expect(result.stdout).toContain("VERDICT pending (1)");
    });

    it("still waits for a missing required check when waiting for every check", () => {
      const result = runDigest(
        {
          required: ["tests", "e2e"],
          check: { ...running, name: "tests", status: "completed", conclusion: "success" },
        },
        "--all-checks",
        "1",
      );
      expect(result.stdout).toContain("VERDICT pending (1)");
    });

    it("waits for a required check that has not appeared yet", () => {
      const result = runDigest({
        required: ["tests", "e2e"],
        check: { ...running, name: "tests", status: "completed", conclusion: "success" },
      });
      expect(result.stdout).toContain("VERDICT pending (1)");
    });

    it("reads a response that carries no ETag", () => {
      const result = runDigest({ noEtag: true, conversation: [comment()] }, "--watch", "1");
      expect(result.stdout).toContain("Please fix this");
    });

    it("waits out a rate limit instead of failing", () => {
      const result = runDigest({ rateLimited: 2 }, "--watch", "1");
      expect(result.stdout).toContain("VERDICT green");
      expect(result.stderr).toContain("rate limit, waiting");
    });

    it("keeps waiting on a workflow queued before it has any jobs", () => {
      const passed = { ...running, status: "completed", conclusion: "success" };
      const workflow = {
        name: "ci",
        status: "queued",
        conclusion: null,
        html_url: "https://github.com/example/project/actions/runs/9",
      };
      const result = runDigest(
        {
          check: passed,
          workflows: [
            [workflow],
            [workflow],
            [{ ...workflow, status: "completed", conclusion: "success" }],
          ],
        },
        "--watch",
        "1",
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("VERDICT green");
    });

    it("keeps waiting on a failure that was already there", () => {
      const passed = { ...running, status: "completed", conclusion: "success" };
      const result = runDigest(
        {
          checks: [
            [failed, running],
            [failed, running],
            [failed, passed],
          ],
        },
        "--watch",
        "1",
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("VERDICT failures");
      expect(result.polls).toBeGreaterThanOrEqual(3);
    });
  });
});
