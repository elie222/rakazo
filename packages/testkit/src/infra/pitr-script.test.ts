import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = path.resolve(import.meta.dirname, "../../../../infra/compose/pitr.sh");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture(envContent: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), "autobots-pitr-"));
  temporaryDirectories.push(root);
  const envFile = path.join(root, ".env");
  const bin = path.join(root, "bin");
  const commandsFile = path.join(root, "commands.jsonl");
  const sqlFile = path.join(root, "sql.txt");
  const runEnvFile = path.join(root, "run-env.json");
  writeFileSync(envFile, envContent);
  mkdirSync(bin, { recursive: true });

  const docker = path.join(bin, "docker");
  writeFileSync(
    docker,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.COMMANDS_FILE, JSON.stringify(args) + "\\n");
if (args[0] === "compose" && args.includes("exec") && args.at(-1)?.includes("psql ")) {
  fs.writeFileSync(process.env.SQL_FILE, fs.readFileSync(0, "utf8"));
} else if (args[0] === "build") {
  console.log("fake-pitr-image");
} else if (args[0] === "run") {
  const captured = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-e" && args[i + 1]) {
      captured[args[i + 1]] = process.env[args[i + 1]];
      i++;
    }
  }
  fs.writeFileSync(process.env.RUN_ENV_FILE, JSON.stringify(captured));
}
`,
  );
  chmodSync(docker, 0o755);

  return {
    run(...args: string[]) {
      return spawnSync("bash", [script, ...args], {
        encoding: "utf8",
        input: "",
        env: {
          PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
          AUTOBOTS_DEPLOY_DIR: root,
          PITR_ENV_FILE: envFile,
          COMMANDS_FILE: commandsFile,
          SQL_FILE: sqlFile,
          RUN_ENV_FILE: runEnvFile,
        },
      });
    },
    commands(): string[][] {
      try {
        return readFileSync(commandsFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
      } catch {
        return [];
      }
    },
    sql: () => readFileSync(sqlFile, "utf8"),
    runEnv: () => JSON.parse(readFileSync(runEnvFile, "utf8")) as Record<string, string>,
  };
}

describe("point-in-time recovery script", () => {
  it("enables PITR with quoted, commented, exported and CRLF .env settings", () => {
    const pitr = fixture(
      [
        'COMPOSE_PROFILES="updater,pitr" # wal archiving',
        "PITR_DATABASE_PASSWORD='0123456789abcdef01234567' # replication password",
        'export PITR_BUCKET="example-bucket" # bucket',
        "PITR_ACCESS_KEY_ID=example-access-key # key",
        `PITR_SECRET_ACCESS_KEY="secret'with'quotes" # secret`,
        'PITR_AGE_RECIPIENTS="age1examplefirst age1examplesecond"',
        "PITR_MAX_WAL_GB=8 # keep 8 GiB",
        "",
      ].join("\r\n"),
    );

    const result = pitr.run("enable");

    expect(result.status, result.stderr).toBe(0);
    expect(pitr.sql()).toContain("PASSWORD '0123456789abcdef01234567'");
    expect(pitr.sql()).toContain("max_slot_wal_keep_size = '8GB'");
    expect(pitr.commands().some((args) => args.at(-1) === "pitr" && args.includes("up"))).toBe(
      true,
    );
  });

  it("refuses to disable PITR while pitr is still listed with a comment or CRLF", () => {
    const pitr = fixture("COMPOSE_PROFILES=updater,pitr # keep enabled\r\n");

    const result = pitr.run("disable");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Remove pitr from COMPOSE_PROFILES");
    expect(pitr.commands()).toEqual([]);
  });

  it("passes parsed Compose .env values to the restore container without quotes or comments", () => {
    const pitr = fixture(
      [
        'PITR_BUCKET="example-bucket" # prod',
        "PITR_ENDPOINT= # default endpoint",
        "PITR_REGION='us-east-1' # region",
        "export PITR_ACCESS_KEY_ID=example-access-key # id",
        `PITR_SECRET_ACCESS_KEY="abc#123'tail'" # keep inner quotes and hash`,
        "PITR_PREFIX=prod/db#1 # keep unquoted hash",
        'POSTGRES_IMAGE="postgres:18" # pinned',
        "",
      ].join("\r\n"),
    );

    const result = pitr.run("restore", "latest", "autobots_postgres");

    expect(result.status, result.stderr).toBe(0);
    expect(pitr.runEnv()).toMatchObject({
      PITR_BUCKET: "example-bucket",
      PITR_ENDPOINT: "",
      PITR_REGION: "us-east-1",
      PITR_ACCESS_KEY_ID: "example-access-key",
      PITR_SECRET_ACCESS_KEY: "abc#123'tail'",
      PITR_PREFIX: "prod/db#1",
    });
    expect(pitr.commands()).toContainEqual(
      expect.arrayContaining(["build", "--build-arg", "POSTGRES_IMAGE=postgres:18"]),
    );
  });

  it("decodes escaped quotes and backslashes in double-quoted secrets while keeping single quotes literal", () => {
    const pitr = fixture(
      [
        'PITR_BUCKET="example-bucket"',
        String.raw`PITR_SECRET_ACCESS_KEY="abc\"123\\" # escaped quote and trailing backslash`,
        String.raw`PITR_ACCESS_KEY_ID='raw\"key\' # single quotes stay literal`,
        "",
      ].join("\n"),
    );

    const result = pitr.run("restore", "latest", "autobots_postgres");

    expect(result.status, result.stderr).toBe(0);
    expect(pitr.runEnv()).toMatchObject({
      PITR_SECRET_ACCESS_KEY: 'abc"123\\',
      PITR_ACCESS_KEY_ID: 'raw\\"key\\',
    });
  });
});
