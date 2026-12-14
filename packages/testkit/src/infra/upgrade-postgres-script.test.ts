import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = path.resolve(import.meta.dirname, "../../../../infra/compose/upgrade-postgres.sh");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture(envContent: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), "autobots-upgrade-pg-"));
  temporaryDirectories.push(root);
  const envFile = path.join(root, ".env");
  const bin = path.join(root, "bin");
  const passwordFile = path.join(root, "pgpassword.txt");
  writeFileSync(envFile, envContent);
  mkdirSync(bin, { recursive: true });

  const docker = path.join(bin, "docker");
  writeFileSync(
    docker,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "compose" && args.includes("run")) {
  const cmd = args.at(-1) || "";
  if (cmd.includes("PG_VERSION")) {
    console.log(["-", "16", "autobots", "autobots", "1000", "10000000", "none"].join("\\n"));
  }
} else if (args[0] === "inspect") {
  console.log("fake-volume");
} else if (args[0] === "exec") {
  if (args.includes("-e") && args.includes("PGPASSWORD")) {
    fs.writeFileSync(process.env.PASSWORD_FILE, process.env.PGPASSWORD || "");
    console.log("f");
  } else {
    const cmd = args.at(-1) || "";
    if (cmd.includes("SELECT rolsuper") || cmd.includes("rolcanlogin")) {
      console.log("1");
    } else if (cmd.includes("pg_roles")) {
      console.log("role|autobots_app|t");
    } else if (cmd.includes("server_version")) {
      console.log("18.1");
    } else if (cmd.includes("count(*)")) {
      console.log("1");
    }
  }
}
`,
  );
  chmodSync(docker, 0o755);

  const flock = path.join(bin, "flock");
  writeFileSync(flock, "#!/bin/sh\nexit 0\n");
  chmodSync(flock, 0o755);

  return {
    run() {
      return spawnSync("bash", [script], {
        encoding: "utf8",
        input: "",
        env: {
          PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
          AUTOBOTS_DEPLOY_DIR: root,
          PASSWORD_FILE: passwordFile,
        },
      });
    },
    capturedPassword() {
      return readFileSync(passwordFile, "utf8");
    },
  };
}

describe("upgrade-postgres.sh .env parsing", () => {
  it.each([
    [
      "double-quoted with escapes and trailing comment",
      'export POSTGRES_APP_PASSWORD = "p\\"a\\\\s$word" # inline comment\r\n',
      'p"a\\s$word',
    ],
    [
      "single-quoted with hash and trailing comment",
      "POSTGRES_APP_PASSWORD='p#ss' # comment\n",
      "p#ss",
    ],
    [
      "unquoted with trailing comment",
      "POSTGRES_APP_PASSWORD=plain-secret # rotate monthly\n",
      "plain-secret",
    ],
  ])("reads POSTGRES_APP_PASSWORD (%s) as Compose does", (_label, envContent, expected) => {
    const run = fixture(envContent);
    const result = run.run();
    expect(result.status, result.stderr).toBe(0);
    expect(run.capturedPassword()).toBe(expected);
  });
});
