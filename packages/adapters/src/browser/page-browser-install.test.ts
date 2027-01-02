import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { shellQuote } from "../computers/screens/computer-support.js";
import {
  installAgentBrowserCommand,
  installBrowserEgressHelperCommand,
  installPageBrowserFilesCommand,
} from "./page-browser-install.js";

const computer = path.resolve(import.meta.dirname, "../../../../infra/sandboxes/computer");
let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

/** Runs a setup script with /usr/local moved under a scratch folder and no sudo. */
function runUnder(script: string, folder: string) {
  return execFileSync(
    "bash",
    ["-c", script.replaceAll("/usr/local", `${folder}/usr/local`).replaceAll('"sudo -n"', '""')],
    { encoding: "utf8" },
  );
}

it("writes this release's page-browser files once, and again when they differ", () => {
  root = mkdtempSync(path.join(tmpdir(), "page-browser-install-"));
  execFileSync("mkdir", ["-p", `${root}/usr/local/bin`]);
  const wrapper = `${root}/usr/local/bin/rakazo-page-browser`;
  const secrets = `${root}/usr/local/lib/rakazo/page_secrets.py`;
  const hydrate = `${root}/usr/local/lib/rakazo/session_hydrate.py`;

  runUnder(installPageBrowserFilesCommand(), root);
  expect(readFileSync(wrapper, "utf8")).toBe(
    readFileSync(path.join(computer, "rakazo-page-browser"), "utf8"),
  );
  expect(readFileSync(secrets, "utf8")).toBe(
    readFileSync(path.join(computer, "page_secrets.py"), "utf8"),
  );
  expect(readFileSync(hydrate, "utf8")).toBe(
    readFileSync(path.join(computer, "session_hydrate.py"), "utf8"),
  );
  expect(statSync(wrapper).mode & 0o777).toBe(0o755);
  expect(statSync(secrets).mode & 0o777).toBe(0o644);
  expect(statSync(hydrate).mode & 0o777).toBe(0o644);

  // A computer already on this release keeps its files untouched.
  writeFileSync(secrets, "edited");
  runUnder(installPageBrowserFilesCommand(), root);
  expect(readFileSync(secrets, "utf8")).toBe("edited");

  // One from another release gets this release's copy.
  writeFileSync(`${root}/usr/local/lib/rakazo/page-browser.version`, "older");
  runUnder(installPageBrowserFilesCommand(), root);
  expect(readFileSync(secrets, "utf8")).toBe(
    readFileSync(path.join(computer, "page_secrets.py"), "utf8"),
  );
});

it("ignores PYTHONPATH when unpacking page-browser files", () => {
  root = mkdtempSync(path.join(tmpdir(), "page-browser-install-"));
  const poisoned = path.join(root, "poison");
  execFileSync("mkdir", ["-p", `${root}/usr/local/bin`, poisoned]);
  writeFileSync(path.join(poisoned, "gzip.py"), 'raise RuntimeError("hijacked via PYTHONPATH")\n');

  const script = installPageBrowserFilesCommand()
    .replaceAll("/usr/local", `${root}/usr/local`)
    .replaceAll('"sudo -n"', '""');
  expect(script).toContain("python3 -I -c");
  execFileSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: poisoned },
  });
  expect(readFileSync(`${root}/usr/local/bin/rakazo-page-browser`, "utf8")).toBe(
    readFileSync(path.join(computer, "rakazo-page-browser"), "utf8"),
  );
});

it("installs agent-browser with the computer image's pinned script", () => {
  expect(installAgentBrowserCommand()).toContain(
    shellQuote(readFileSync(path.join(computer, "install-agent-browser.sh"), "utf8")),
  );
});

it("refuses a websockets download that is not the pinned one", () => {
  root = mkdtempSync(path.join(tmpdir(), "page-browser-install-"));
  execFileSync("mkdir", ["-p", `${root}/usr/local/bin`]);
  const curl = 'curl() { while [ "$1" != -o ]; do shift; done; echo other >"$2"; }';

  expect(() => runUnder(`${curl}\n${installBrowserEgressHelperCommand()}`, root!)).toThrow();
  expect(existsSync(`${root}/usr/local/lib/rakazo`)).toBe(false);
});
