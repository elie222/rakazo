import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = path.resolve(import.meta.dirname, "../../../../infra/cloud-init/setup-server.sh");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Runs the script as root on a server that cannot download, so it stops after its input checks. */
function setup(domain: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), "autobots-setup-server-"));
  temporaryDirectories.push(root);
  for (const [name, body] of [
    ["id", "echo 0"],
    ["curl", "exit 1"],
  ] as const) {
    const file = path.join(root, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }
  return spawnSync("bash", [script, "--domain", domain], {
    encoding: "utf8",
    env: {
      PATH: `${root}:${process.env.PATH}`,
      AUTOBOTS_INSTALL_DIR: path.join(root, "install"),
      AUTOBOTS_SETTINGS_FILE: path.join(root, "settings.env"),
    },
  });
}

describe("cloud server setup script", () => {
  it("accepts a domain with an internationalized ending", () => {
    expect(setup("app.example.xn--p1ai").stderr).toContain("could not download");
  });

  it("refuses an address that is not a hostname", () => {
    expect(setup("192.0.2.1").stderr).toContain("takes a hostname");
  });
});
