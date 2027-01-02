import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { shellQuote } from "../computers/screens/computer-support.js";

/** The computer image's page-browser files: the API ships them in its source tree. */
const COMPUTER_DIR = path.join("infra", "sandboxes", "computer");

let computerDir: string | undefined;

export function computerFile(name: string): string {
  if (!computerDir) {
    // Source, tests and the bundled server all sit somewhere below the repository root.
    for (let dir = path.dirname(fileURLToPath(import.meta.url)); ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, COMPUTER_DIR);
      if (existsSync(path.join(candidate, "rakazo-page-browser"))) {
        computerDir = candidate;
        break;
      }
      if (path.dirname(dir) === dir) throw new Error(`${COMPUTER_DIR} is missing`);
    }
  }
  return readFileSync(path.join(computerDir, name), "utf8");
}

const asRoot = 'if [ "$(id -u)" -eq 0 ]; then root=""; else root="sudo -n"; fi';

/**
 * Installs the pinned agent-browser into /usr/local/bin with the computer image's own script.
 * It changes only when the pinned version does, so a provider's saved base image can carry it.
 */
export function installAgentBrowserCommand(): string {
  return [
    "set -eu",
    asRoot,
    `$root sh -c ${shellQuote(computerFile("install-agent-browser.sh"))} sh /usr/local/bin >/dev/null`,
  ].join("\n");
}

/**
 * Writes the page-browser wrapper and its secrets helper where the computer image keeps them,
 * from this release's copy, unless they already match it. Small enough to run on every boot,
 * so a hosted computer always runs the helper its API was released with.
 */
export function installPageBrowserFilesCommand(): string {
  const wrapper = computerFile("rakazo-page-browser");
  const secrets = computerFile("page_secrets.py");
  const hydrate = computerFile("session_hydrate.py");
  const version = createHash("sha256")
    .update(wrapper)
    .update("\0")
    .update(secrets)
    .update("\0")
    .update(hydrate)
    .digest("hex");
  // One archive, so all helper files change together.
  const archive = gzipSync(
    JSON.stringify({
      "rakazo-page-browser": wrapper,
      "page_secrets.py": secrets,
      "session_hydrate.py": hydrate,
    }),
    { level: 9 },
  ).toString("base64");
  const unpack = [
    "import gzip, json, os, sys",
    "files = json.loads(gzip.decompress(sys.stdin.buffer.read()))",
    "os.makedirs('/usr/local/lib/rakazo', exist_ok=True)",
    "for name, mode, target in (('page_secrets.py', 0o644, '/usr/local/lib/rakazo/page_secrets.py'),",
    "                           ('session_hydrate.py', 0o644, '/usr/local/lib/rakazo/session_hydrate.py'),",
    "                           ('rakazo-page-browser', 0o755, '/usr/local/bin/rakazo-page-browser')):",
    "    with open(target + '.new', 'w', encoding='utf-8') as file:",
    "        file.write(files[name])",
    "    os.chmod(target + '.new', mode)",
    "    os.replace(target + '.new', target)",
    `open('/usr/local/lib/rakazo/page-browser.version', 'w').write(${JSON.stringify(version)})`,
  ].join("\n");
  return [
    "set -eu",
    `if [ "$(cat /usr/local/lib/rakazo/page-browser.version 2>/dev/null)" = ${version} ]; then exit 0; fi`,
    asRoot,
    `printf '%s' ${shellQuote(archive)} | base64 -d | $root python3 -I -c ${shellQuote(unpack)}`,
  ].join("\n");
}

/** Everything a hosted Linux computer needs for the page tools; idempotent and cheap once done. */
export function installPageBrowserCommand(): string {
  return [installAgentBrowserCommand(), installPageBrowserFilesCommand()]
    .map((script) => `( ${script}\n)`)
    .join(" && ");
}

/** The computer image's websockets release. Ubuntu's packages are too old for the helper. */
const WEBSOCKETS_WHEEL =
  "https://files.pythonhosted.org/packages/fa/a8/5b41e0da817d64113292ab1f8247140aac61cbf6cfd085d6a0fa77f4984f/websockets-15.0.1-py3-none-any.whl";
const WEBSOCKETS_SHA256 = "f7a866fbc1e97b5c617ee4116daaa09b722101d4a3c170c787450ba409f9736f";

/**
 * Installs this release's browser routing helper on a computer without the computer image's own
 * launcher and helper. The helper is put in place last, once it starts.
 */
export function installBrowserEgressHelperCommand(): string {
  const helper = computerFile("rakazo-browser-egress");
  const version = createHash("sha256").update(helper).digest("hex");
  const target = "/usr/local/bin/rakazo-browser-egress";
  const wheel = "/usr/local/lib/rakazo/websockets.whl";
  return [
    "set -eu",
    "if command -v rakazo-browser >/dev/null; then exit 0; fi",
    `if printf '%s\\n' "${version}  ${target}" "${WEBSOCKETS_SHA256}  ${wheel}" | sha256sum -c --status 2>/dev/null; then exit 0; fi`,
    asRoot,
    "files=$(mktemp -d)",
    "trap 'rm -rf \"$files\"' EXIT",
    `curl -fsSL --max-time 15 ${WEBSOCKETS_WHEEL} -o "$files/websockets.whl"`,
    `echo "${WEBSOCKETS_SHA256}  $files/websockets.whl" | sha256sum -c --status`,
    "$root mkdir -p /usr/local/lib/rakazo",
    `$root install -m 644 "$files/websockets.whl" ${wheel}`,
    `printf '%s' ${gzipSync(helper, { level: 9 }).toString("base64")} | base64 -d | gzip -d >"$files/helper"`,
    // Stopping no process still loads everything the helper needs.
    '/usr/bin/python3 "$files/helper" --stop 0 none',
    `$root install -m 755 "$files/helper" ${target}`,
  ].join("\n");
}

/**
 * A page request's stdin on a hosted computer. It can carry saved logins and cards, so it waits in
 * a folder only the computer user can read, and the command removes it before the helper starts.
 */
export function privatePageInput() {
  const directory = `/tmp/rakazo-page-input-${randomUUID()}`;
  const file = `${directory}/request`;
  return {
    file,
    create: `mkdir -m 700 -- ${shellQuote(directory)}`,
    run: (command: string) =>
      `bash -c ${shellQuote(`exec 0< ${shellQuote(file)} || exit 1; rm -f -- ${shellQuote(file)} && rmdir -- ${shellQuote(directory)} || exit 1; ${command}`)}`,
    cleanup: `rm -f -- ${shellQuote(file)} && { rmdir -- ${shellQuote(directory)} 2>/dev/null || test ! -e ${shellQuote(directory)}; }`,
  };
}
