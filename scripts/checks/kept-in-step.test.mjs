// Values two files must agree on where neither can import the other: another language, a
// stylesheet, a Compose file, or a package outside the other's dependency graph. Each pair reads
// both sides, so changing one alone fails here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { count as countKeepInSync } from "./ratchets/no-keep-in-sync-comments.mjs";
import { violations } from "./ratchets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The one capture of `pattern` in `file`; a missing or repeated match fails as a broken pair. */
function capture(file, pattern) {
  const text = readFileSync(path.join(root, file), "utf8");
  const matches = [...text.matchAll(new RegExp(pattern, `${pattern.flags.replace("g", "")}g`))];
  assert.equal(matches.length, 1, `${file} should match ${pattern} once; update this check`);
  return matches[0][1];
}

test("Android's recent-runs page size matches the API's", () => {
  assert.equal(
    capture(
      "apps/mobile/modules/rakazo-notifications/android/src/main/java/com/rakazo/notifications/RakazoNotificationService.kt",
      /const val RECENT_LIMIT = (\d+)/,
    ),
    capture("apps/api/src/threads/runs.ts", /const RECENT_LIMIT = (\d+);/),
  );
});

test("the iOS and watch player knows the longest pause the server gives", () => {
  const player = "apps/mobile/modules/rakazo-live-audio/ios/LiveSpeechPlayer.swift";
  const server = "packages/contracts/src/models/voice-live.ts";
  assert.equal(
    Number(capture(player, /longestPause: TimeInterval = (\d+)/)) * 1_000,
    Number(capture(server, /LONGEST_PAUSE_MS = ([\d_]+)/).replace("_", "")),
  );
});

test("iOS file drop finds the composer by its test id", () => {
  assert.equal(
    capture(
      "apps/mobile/modules/rakazo-file-drop/ios/RakazoFileDropModule.swift",
      /static let composerID = "([^"]+)"/,
    ),
    capture("apps/mobile/components/composer/thread-composer.tsx", /testID="(chat-composer[^"]*)"/),
  );
});

test("the supervisor refuses a page browser request with the code adapters recognise", () => {
  assert.equal(
    capture("infra/sandboxes/supervisor/src/routes.ts", /code: "(invalid_browser_request)"/),
    capture(
      "packages/adapter-kit/src/sandbox-errors.ts",
      /export const INVALID_BROWSER_REQUEST = "([^"]+)";/,
    ),
  );
});

test("the updater's default project name is the one production Compose pins", () => {
  assert.equal(
    capture(
      "packages/core/src/deployment/compose-update.ts",
      /DEFAULT_COMPOSE_PROJECT_NAME = "([^"]+)";/,
    ),
    capture("infra/compose/docker-compose.prod.yml", /^name: (\S+)$/m),
  );
});

test("Kubernetes computers use the published Compose image repository", () => {
  const [image] = capture(
    "infra/compose/docker-compose.images.yml",
    /^ {4}image: (\$\{RAKAZO_COMPUTER_IMAGE:-[^}]+\}:\$\{RAKAZO_COMPUTER_IMAGE_TAG:-[^}]+\})$/m,
  )
    .match(/:-([^}]+)\}:\$\{RAKAZO_COMPUTER_IMAGE_TAG:-([^}]+)\}/)
    .slice(1);
  assert.equal(
    // Source/main deployments retain their development channel; published installs use stable.
    capture(
      "packages/adapters/src/providers/computer/kubernetes/kubernetes-sandbox.ts",
      /DEFAULT_COMPUTER_IMAGE = "([^"]+)";/,
    ).split(":")[0],
    image,
  );
});

test("Depot's pull request test workflow is the one GitHub runs on main", () => {
  const [depot, github] = [".depot", ".github"].map((folder) =>
    readFileSync(path.join(root, folder, "workflows/test-suites.yml"), "utf8"),
  );
  assert.ok(
    depot === github,
    "copy .github/workflows/test-suites.yml to .depot/workflows/test-suites.yml",
  );
});

test("remote computers install the same uv release as the Docker computer image", () => {
  const dockerfile = "infra/sandboxes/computer/Dockerfile";
  const desktop = "packages/adapters/src/computers/screens/linux-desktop.ts";
  assert.equal(
    capture(desktop, /const UV_VERSION = "([^"]+)";/),
    capture(dockerfile, /ARG UV_VERSION=(\S+)/),
  );
  for (const [arch, dockerArch] of [
    ["x86_64", "amd64"],
    ["aarch64", "arm64"],
  ]) {
    assert.equal(
      capture(desktop, new RegExp(`  ${arch}: "([0-9a-f]{64})"`)),
      capture(dockerfile, new RegExp(`${dockerArch}\\) uv_arch=${arch}; uv_sha256=([0-9a-f]{64})`)),
    );
  }
});

test("flags keep-in-sync comment phrases and ignores string literals", () => {
  const ts = [
    "// Keep in sync with the server list.",
    "/** Must match the schema order. */",
    "// Items stay in the same order as the header.",
    "// Kept in step with mobile.",
    'throw new Error("The invoice must match a settled charge");',
  ].join("\n");
  const hits = countKeepInSync(ts, "packages/core/src/example.ts");
  assert.deepEqual(
    hits.map((hit) => hit.line),
    [1, 2, 3, 4],
  );
  assert.equal(violations({}, new Map([["packages/core/src/example.ts", hits]])).length, 1);

  const yaml = ["# Keep in sync with the code defaults.", 'message: "must match the server"'].join(
    "\n",
  );
  assert.deepEqual(
    countKeepInSync(yaml, "infra/compose/docker-compose.yml").map((hit) => hit.line),
    [1],
  );
});
