import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stackIdentityProof } from "@rakazo/core/node/desktop-stack-identity";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunDocker, RunDockerResult } from "./docker-cli.js";
import type { LocalStackDeps } from "./local-stack.js";
import {
  COMPOSE_WAIT_TIMEOUT_S,
  defaultSleep,
  ensureStackEnv,
  ensureStackToken,
  initialStackState,
  LocalStackController,
  parseStackEnv,
  reduceStackState,
  renderStackEnv,
  resolveImageTag,
  STACK_COMPOSE_FILE,
  STACK_ENV_FILE,
  STACK_ENV_TEMPLATE,
  STACK_OUTPUT_LINES,
  STACK_PROJECT_NAME,
  STACK_WEB_URL_FILE,
  stackDir,
  stackFailureMessage,
  stackResourceDir,
} from "./local-stack.js";
import { webBindAddress } from "./stack-env.js";
import type { StackIdentityAnswer, StackIdentityRequest } from "./stack-identity.js";
import { readStackToken, STACK_TOKEN_FILE } from "./stack-identity.js";

const COMPOSE_DIR = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "infra",
  "compose",
);
const fakeHex = (bytes: number) => "ab".repeat(bytes);

describe("defaultSleep", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves immediately without scheduling a timer when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const done = vi.fn();
    const sleeping = defaultSleep(2_000, controller.signal).then(done);
    await Promise.resolve();
    expect(done).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await sleeping;
  });

  it("waits the requested duration without an abort", async () => {
    const done = vi.fn();
    const sleeping = defaultSleep(2_000, new AbortController().signal).then(done);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await sleeping;
    expect(done).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timer when aborted during the wait", async () => {
    const controller = new AbortController();
    const sleeping = defaultSleep(2_000, controller.signal);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await sleeping;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("stack locations", () => {
  it("keeps the compose project under user data", () => {
    expect(stackDir("/data/rakazo")).toBe(path.join("/data/rakazo", "stack"));
  });

  it("reads resources from the bundle when packaged and from the repo otherwise", () => {
    expect(
      stackResourceDir({ packaged: true, resourcesPath: "/App/Resources", appPath: "/x" }),
    ).toBe(path.join("/App/Resources", "stack"));
    expect(
      stackResourceDir({ packaged: false, resourcesPath: "/x", appPath: "/repo/apps/desktop" }),
    ).toBe(path.resolve("/repo/infra/compose"));
  });
});

describe("resolveImageTag", () => {
  it("pins installed builds to their own version", () => {
    expect(resolveImageTag({ version: "0.2.0", packaged: true })).toBe("v0.2.0");
  });

  it("follows edge for development builds and prereleases", () => {
    expect(resolveImageTag({ version: "0.2.0", packaged: false })).toBe("edge");
    expect(resolveImageTag({ version: "0.2.0-beta.1", packaged: true })).toBe("edge");
  });

  it("lets RAKAZO_IMAGE_TAG override everything", () => {
    expect(resolveImageTag({ version: "0.2.0", packaged: true, override: " v9.9.9 " })).toBe(
      "v9.9.9",
    );
    expect(resolveImageTag({ version: "0.2.0", packaged: true, override: "" })).toBe("v0.2.0");
  });
});

describe("renderStackEnv", () => {
  it("fills the generated secrets and drops the image tag lines of the shipped template", async () => {
    const template = await readFile(path.join(COMPOSE_DIR, STACK_ENV_TEMPLATE), "utf8");
    const rendered = renderStackEnv(template, fakeHex);
    const lines = rendered.split("\n");

    expect(lines).toContain(`POSTGRES_PASSWORD=${"ab".repeat(16)}`);
    expect(lines).toContain(`POSTGRES_APP_PASSWORD=${"ab".repeat(16)}`);
    for (const name of [
      "BETTER_AUTH_SECRET",
      "ENCRYPTION_KEY",
      "SCREEN_PROXY_SECRET",
      "SANDBOX_SUPERVISOR_TOKEN",
    ]) {
      expect(lines).toContain(`${name}=${"ab".repeat(32)}`);
    }
    expect(lines.some((line) => line.startsWith("RAKAZO_IMAGE_TAG="))).toBe(false);
    expect(lines.some((line) => line.startsWith("RAKAZO_COMPUTER_IMAGE_TAG="))).toBe(false);
    // Everything else, including the image names and empty optional keys, stays verbatim.
    expect(lines).toContain("RAKAZO_IMAGE=ghcr.io/elie222/rakazo/app");
    expect(lines).toContain("SANDBOX_PROVIDER=docker");
    expect(lines).toContain("OPENROUTER_API_KEY=");
    expect(rendered.endsWith("\n")).toBe(template.endsWith("\n"));
  });

  it("leaves a secret that already has a value alone", () => {
    expect(renderStackEnv("POSTGRES_PASSWORD=keep\n# note=\n", fakeHex)).toBe(
      "POSTGRES_PASSWORD=keep\n# note=\n",
    );
  });
});

describe("ensureStackEnv", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "rakazo-stack-env-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates a private .env from the template", async () => {
    await expect(ensureStackEnv(dir, "POSTGRES_PASSWORD=\n", fakeHex)).resolves.toBe("created");
    const file = path.join(dir, STACK_ENV_FILE);
    await expect(readFile(file, "utf8")).resolves.toBe(`POSTGRES_PASSWORD=${"ab".repeat(16)}\n`);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("keeps an existing .env, appending only secrets added since it was created", async () => {
    await writeFile(path.join(dir, STACK_ENV_FILE), "sentinel", "utf8");
    await expect(ensureStackEnv(dir, "POSTGRES_PASSWORD=\n", fakeHex)).resolves.toBe("kept");
    const updated = `sentinel\nPOSTGRES_APP_PASSWORD=${"ab".repeat(16)}\n`;
    await expect(readFile(path.join(dir, STACK_ENV_FILE), "utf8")).resolves.toBe(updated);

    await expect(ensureStackEnv(dir, "POSTGRES_PASSWORD=\n", fakeHex)).resolves.toBe("kept");
    await expect(readFile(path.join(dir, STACK_ENV_FILE), "utf8")).resolves.toBe(updated);
  });

  it.each([
    "POSTGRES_APP_PASSWORD=",
    'POSTGRES_APP_PASSWORD=""',
    "POSTGRES_APP_PASSWORD=''",
    ' POSTGRES_APP_PASSWORD = "" # empty',
    "POSTGRES_APP_PASSWORD=''# empty\r",
    "POSTGRES_APP_PASSWORD= # fill later",
    'POSTGRES_APP_PASSWORD=keep\nPOSTGRES_APP_PASSWORD=""',
    "OTHER='first line\nPOSTGRES_APP_PASSWORD=phantom\nlast line'\nPOSTGRES_APP_PASSWORD=\"\"",
  ])("fills an empty added secret in %j once", async (assignment) => {
    const file = path.join(dir, STACK_ENV_FILE);
    const original = `# preserve this file\n${assignment}\n`;
    await writeFile(file, original, "utf8");
    await ensureStackEnv(dir, "", fakeHex);
    const updated = `${original}POSTGRES_APP_PASSWORD=${fakeHex(16)}\n`;
    await expect(readFile(file, "utf8")).resolves.toBe(updated);
    await ensureStackEnv(dir, "", () => {
      throw new Error("Must reuse the generated secret");
    });
    await expect(readFile(file, "utf8")).resolves.toBe(updated);
  });

  it.each([
    "POSTGRES_APP_PASSWORD=keep",
    ' POSTGRES_APP_PASSWORD = "keep" # note',
    "POSTGRES_APP_PASSWORD='keep # literal'",
    'POSTGRES_APP_PASSWORD=" "',
    "export POSTGRES_APP_PASSWORD='keep'",
    `POSTGRES_APP_PASSWORD=\${SYNTHETIC_PASSWORD}`,
    'POSTGRES_APP_PASSWORD=""\nPOSTGRES_APP_PASSWORD=keep',
    "POSTGRES_APP_PASSWORD='first line\nPOSTGRES_APP_PASSWORD=\"\"\nlast line'",
    "POSTGRES_APP_PASSWORD=\"first line\nPOSTGRES_APP_PASSWORD=''\nlast line\"",
    "POSTGRES_APP_PASSWORD=keep\nOTHER='first line\nPOSTGRES_APP_PASSWORD=\"\"\nlast line'",
  ])("preserves a nonempty added secret in %j", async (assignment) => {
    const file = path.join(dir, STACK_ENV_FILE);
    const original = `${assignment}\n`;
    await writeFile(file, original, "utf8");
    await ensureStackEnv(dir, "", () => {
      throw new Error("Must preserve the configured secret");
    });
    await expect(readFile(file, "utf8")).resolves.toBe(original);
  });

  it.runIf(process.platform !== "win32")(
    "replaces a symlinked .env without touching its target",
    async () => {
      const target = path.join(dir, "outside.env");
      await writeFile(target, "sentinel\n", "utf8");
      await symlink(target, path.join(dir, STACK_ENV_FILE));

      await expect(ensureStackEnv(dir, "POSTGRES_PASSWORD=\n", fakeHex)).resolves.toBe("created");
      await expect(readFile(path.join(dir, STACK_ENV_FILE), "utf8")).resolves.toBe(
        `POSTGRES_PASSWORD=${"ab".repeat(16)}\n`,
      );
      await expect(readFile(target, "utf8")).resolves.toBe("sentinel\n");
    },
  );
});

describe("parseStackEnv", () => {
  it.each([
    ["KEY= # c", ""],
    ["KEY=\t# c", ""],
    ["KEY=v # c", "v"],
    ["KEY=v\t# c", "v"],
    ["KEY=a#b", "a#b"],
    ["KEY=#x", "#x"],
    ['KEY="a # b"', "a # b"],
    ["KEY='a # b'", "a # b"],
    ['KEY="" # c', ""],
  ])("reads %j as %j", (line, value) => {
    expect(parseStackEnv(line).get("KEY")).toBe(value);
  });

  it("keeps the last assignment of a name, as Compose does", () => {
    expect(parseStackEnv("KEY=first # c\nKEY= # later\n").get("KEY")).toBe("");
  });
});

describe("webBindAddress", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "rakazo-stack-bind-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** The address the app reads from a `.env` written as `env`. */
  const readFrom = async (env: string) => {
    await writeFile(path.join(dir, STACK_ENV_FILE), env);
    return webBindAddress(dir);
  };

  it("reads 127.0.0.1 from the `.env` the app writes for a new stack", async () => {
    // The address is read only from a `.env` of plain lines. A quoted value in the template would
    // keep every loopback alias of every stack from being vouched for.
    const template = await readFile(path.join(COMPOSE_DIR, STACK_ENV_TEMPLATE), "utf8");
    await ensureStackEnv(dir, template, fakeHex);

    await expect(webBindAddress(dir)).resolves.toBe("127.0.0.1");
  });

  it.each([
    {
      where: "a template that never closes",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE=\${BROKEN\n`,
    },
    {
      where: "a template that never closes, in double quotes",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE="\${BROKEN"\n`,
    },
    {
      where: "a backslash before a template in an unquoted value, which Compose rejects",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE=\\\${MISSING\n`,
    },
    {
      where: "a required variable nothing sets",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE=\${BROKEN:?set it}\n`,
    },
    {
      where: "a required variable resolved to an empty value",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nVALUE=\${MISSING:-}\nNOTE=\${VALUE:?set it}\n`,
    },
    {
      where: "a required variable that is empty",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nBROKEN=\nNOTE=\${BROKEN:?set it}\n`,
    },
    {
      where: "a required variable the file sets",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nBROKEN=x\nNOTE=\${BROKEN:?set it}\n`,
    },
    {
      where: "an empty variable asked for with `?`",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nBROKEN=\nNOTE=\${BROKEN?set it}\n`,
    },
    {
      where: "a plain template naming a variable set below it",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE=\${BROKEN}\nBROKEN=x\n`,
    },
    {
      where: "a required variable inside another template's default",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nA=x\nNOTE=\${A:-\${B:?set it}}\n`,
    },
    {
      where: "a template with no variable name",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE=\${}\n`,
    },
    {
      where: "a template with a name Compose does not read",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE=\${A B}\n`,
    },
    {
      where: "a bare variable nothing sets",
      env: "RAKAZO_WEB_BIND=127.0.0.1\nNOTE=$BROKEN\n",
    },
    {
      where: "an `export` with no name at the end of the file",
      env: "RAKAZO_WEB_BIND=127.0.0.1\nexport ",
    },
  ])("reads no address from a `.env` that says an interpolation: $where", async ({ env }) => {
    // What an interpolation resolves to is more than this file alone can answer for, so any
    // value Compose would interpolate says nothing about the address the stack is published
    // on, and no address is vouched for.
    await expect(readFrom(env)).resolves.toBeNull();
  });

  it.each([
    {
      where: "a doubled dollar, which is a literal one",
      env: "RAKAZO_WEB_BIND=127.0.0.1\nNOTE=$$5\n",
    },
    {
      where: "an escaped dollar, in double quotes",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE="\\\${BROKEN}"\n`,
    },
    {
      where: "a template in single quotes, which never interpolates",
      env: `RAKAZO_WEB_BIND=127.0.0.1\nNOTE='\${BROKEN}'\n`,
    },
  ])("keeps 127.0.0.1 past $where, which Compose reads as a literal dollar", async ({ env }) => {
    await expect(readFrom(env)).resolves.toBe("127.0.0.1");
  });
});

describe("stack identity", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "rakazo-stack-token-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates one private token and reuses it", async () => {
    const token = await ensureStackToken(dir, fakeHex);
    await expect(ensureStackToken(dir, () => "cd".repeat(32))).resolves.toBe(token);
    await expect(readStackToken(dir)).resolves.toBe(token);
    if (process.platform !== "win32") {
      expect((await stat(path.join(dir, STACK_TOKEN_FILE))).mode & 0o777).toBe(0o600);
    }
  });

  it("replaces an invalid legacy token", async () => {
    await writeFile(path.join(dir, STACK_TOKEN_FILE), "not-a-token\n", "utf8");
    await expect(ensureStackToken(dir, fakeHex)).resolves.toBe("ab".repeat(32));
  });

  it("does not buffer an oversized stack token", async () => {
    await writeFile(path.join(dir, STACK_TOKEN_FILE), "a".repeat(1025), "utf8");
    await expect(readStackToken(dir)).resolves.toBeNull();
  });

  it.runIf(process.platform !== "win32")(
    "does not reuse a stack token through a final symlink",
    async () => {
      const target = path.join(dir, "outside-token");
      await writeFile(target, `${"cd".repeat(32)}\n`, "utf8");
      await symlink(target, path.join(dir, STACK_TOKEN_FILE));

      await expect(readStackToken(dir)).resolves.toBeNull();
      await expect(ensureStackToken(dir, fakeHex)).resolves.toBe("ab".repeat(32));
      await expect(readFile(target, "utf8")).resolves.toBe(`${"cd".repeat(32)}\n`);
    },
  );
});

describe("reduceStackState", () => {
  const start = initialStackState("edge");

  it("walks the happy path and only records output while docker is working", () => {
    let state = reduceStackState(start, { type: "check-start" });
    expect(state.phase).toBe("checking-docker");
    state = reduceStackState(state, { type: "output", line: "ignored" });
    expect(state.output).toEqual([]);
    state = reduceStackState(state, { type: "prepare" });
    state = reduceStackState(state, { type: "pull-start" });
    state = reduceStackState(state, { type: "output", line: "app Pulled" });
    state = reduceStackState(state, { type: "up-start" });
    state = reduceStackState(state, { type: "output", line: "web Started" });
    state = reduceStackState(state, { type: "wait-start" });
    expect(state).toMatchObject({
      phase: "waiting-healthy",
      message: null,
      output: ["app Pulled", "web Started"],
      imageTag: "edge",
    });
    state = reduceStackState(state, { type: "ready" });
    expect(state.phase).toBe("ready");
  });

  it("sums the largest size each layer reports and clears it for the next attempt", () => {
    let state = reduceStackState(start, { type: "check-start" });
    state = reduceStackState(state, { type: "pull-start" });
    for (const line of [
      " a235d761c5d1 Downloading 59.47MB",
      " a235d761c5d1 Downloading 1.02GB",
      // Out-of-order and repeated lines must never walk the total backwards.
      " a235d761c5d1 Downloading 900MB",
      " 37d39b5cad9d Downloading 491.5kB",
      " 37d39b5cad9d Extracting 491.5kB",
      " app Pulled",
    ]) {
      state = reduceStackState(state, { type: "output", line });
    }
    expect(state.layerBytes).toEqual({ a235d761c5d1: 1.02e9, "37d39b5cad9d": 491_500 });

    expect(reduceStackState(state, { type: "check-start" }).layerBytes).toEqual({});
  });

  it("counts direct downloads by name without adding output lines", () => {
    let state = reduceStackState(start, { type: "check-start" });
    state = reduceStackState(state, { type: "pull-start" });
    state = reduceStackState(state, { type: "download", name: "server", bytes: 0, total: 1e8 });
    state = reduceStackState(state, { type: "download", name: "server", bytes: 4e7, total: 1e8 });
    state = reduceStackState(state, { type: "download", name: "server", bytes: 1e7, total: 1e8 });
    state = reduceStackState(state, { type: "download", name: "runtime", bytes: 2e7, total: 3e7 });
    expect(state.layerBytes).toEqual({ server: 4e7, runtime: 2e7 });
    expect(state.layerTotals).toEqual({ server: 1e8, runtime: 3e7 });
    expect(state.output).toEqual([]);
    expect(reduceStackState(state, { type: "check-start" }).layerTotals).toEqual({});
  });

  it("keeps only the last lines of output", () => {
    let state = reduceStackState(start, { type: "check-start" });
    state = reduceStackState(state, { type: "pull-start" });
    for (let index = 0; index < STACK_OUTPUT_LINES + 5; index += 1) {
      state = reduceStackState(state, { type: "output", line: `line ${index}` });
    }
    expect(state.output).toHaveLength(STACK_OUTPUT_LINES);
    expect(state.output[0]).toBe("line 5");
  });

  it("bounds diagnostics attached to a failed Docker check and clears them on retry", () => {
    const checking = reduceStackState(start, { type: "check-start" });
    const failed = reduceStackState(checking, {
      type: "failed",
      message: "Check failed",
      output: Array.from({ length: STACK_OUTPUT_LINES + 5 }, (_, index) => `line ${index}`),
    });
    expect(failed.output).toHaveLength(STACK_OUTPUT_LINES);
    expect(failed.output[0]).toBe("line 5");
    expect(reduceStackState(failed, { type: "check-start" }).output).toEqual([]);
  });

  it("holds terminal phases until the next check-start clears them", () => {
    let state = reduceStackState(start, { type: "check-start" });
    state = reduceStackState(state, { type: "pull-start" });
    state = reduceStackState(state, { type: "output", line: "manifest unknown" });
    state = reduceStackState(state, { type: "failed", message: "Pull failed." });
    expect(state).toMatchObject({ phase: "failed", message: "Pull failed." });
    expect(reduceStackState(state, { type: "ready" })).toBe(state);
    expect(reduceStackState(state, { type: "output", line: "late" })).toBe(state);

    state = reduceStackState(state, { type: "check-start" });
    expect(state).toMatchObject({ phase: "checking-docker", message: null, output: [] });
  });

  it("records why Docker is unavailable", () => {
    const state = reduceStackState(reduceStackState(start, { type: "check-start" }), {
      type: "docker-missing",
      message: "Rakazo needs Docker to run on this computer.",
    });
    expect(state).toMatchObject({
      phase: "docker-missing",
      message: "Rakazo needs Docker to run on this computer.",
    });
  });
});

describe("stackFailureMessage", () => {
  it("names the tag when images are not published yet", () => {
    expect(stackFailureMessage("image-not-found", "pulling", "v0.2.0")).toBe(
      "Images for v0.2.0 are not published yet. Try again in a few minutes.",
    );
  });

  it("points at the ports for a port clash", () => {
    expect(stackFailureMessage("port-in-use", "starting", "edge")).toContain("local port");
  });

  it("explains the docker group for socket permission errors", () => {
    expect(stackFailureMessage("socket-permission", "pulling", "edge")).toContain("docker group");
  });

  it("falls back to phase-specific wording", () => {
    expect(stackFailureMessage("other", "pulling", "edge")).toContain("Downloading");
    expect(stackFailureMessage("other", "starting", "edge")).toContain("did not start");
  });
});

interface RecordedCall {
  binary: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

type Script = (
  args: string[],
) => Partial<RunDockerResult> & { lines?: string[]; wait?: Promise<void> };

function fakeRun(calls: RecordedCall[], script: Script): RunDocker {
  return async (binary, args, options) => {
    calls.push({ binary, args, cwd: options.cwd, env: options.env });
    const { lines = [], wait, ...reply } = script(args);
    for (const line of lines) options.onLine?.(line);
    await wait;
    return { code: 0, stdout: "", stderr: "", ...reply };
  };
}

const ok: Script = (args) => {
  if (args[0] === "compose" && args[1] === "version") return { stdout: "2.29.0\n" };
  if (args[0] === "info") return { stdout: "27.1.1\n" };
  const subcommand = args[7];
  if (subcommand === "pull") return { lines: ["app Pulled", "computer Pulled"] };
  if (subcommand === "up") return { lines: ["Container rakazo-web-1 Started"] };
  return {};
};

describe("LocalStackController", () => {
  let root: string;
  let calls: RecordedCall[];
  let phases: string[];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "rakazo-stack-"));
    calls = [];
    phases = [];
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function controller(overrides: Partial<LocalStackDeps> = {}, script: Script = ok) {
    const run = fakeRun(calls, script);
    const probe = overrides.probe ?? (async () => "v1.2.3");
    const deps: LocalStackDeps = {
      platform: "linux",
      env: { PATH: "/usr/bin", HOME: "/home/me", OPENROUTER_API_KEY: "sk-secret" },
      exists: (file) => file === "/usr/bin/docker",
      allocatePort: async () => 45174,
      stackDir: path.join(root, "stack"),
      resourceDir: COMPOSE_DIR,
      localWebUrl: "http://127.0.0.1:5173",
      imageTag: "v1.2.3",
      randomHex: fakeHex,
      // The stack the fake Compose brought up answers the challenge the way the web server
      // does: with the proof for the image it runs, for the host it was asked as.
      proveIdentity:
        overrides.proveIdentity ??
        (async ({ url, challenge }) => {
          const token = await readStackToken(path.join(root, "stack"));
          if (token === null) return [];
          const proof = stackIdentityProof(token, {
            challenge,
            imageTag: "v1.2.3",
            host: new URL(url).host,
          });
          return proof === null ? [] : [{ proof, imageTag: "v1.2.3" }];
        }),
      sleep: async () => undefined,
      healthTimeoutMs: 50,
      ...overrides,
      // Record the phase a poller would see while each docker command and probe runs.
      run: (binary, args, options) => {
        phases.push(stack.state().phase);
        return run(binary, args, options);
      },
      probe: (url, signal, token) => {
        phases.push(stack.state().phase);
        return probe(url, signal, token);
      },
    };
    const stack = new LocalStackController(deps);
    return stack;
  }

  it("passes the native connection only to Compose and reconciles a changed bridge", async () => {
    const hostComputer = { url: "http://host.docker.internal:45175", token: "ab".repeat(32) };
    const stack = controller({ hostComputer });
    expect(await stack.matchesDesiredStack()).toBe(false);
    expect((await stack.start()).phase).toBe("ready");
    expect(await stack.matchesDesiredStack()).toBe(true);
    const compose = calls.filter((call) => call.args[0] === "compose");
    expect(compose.length).toBeGreaterThan(0);
    for (const call of compose) {
      expect(call.env.SANDBOX_HOST_URL).toBe(hostComputer.url);
      expect(call.env.SANDBOX_HOST_TOKEN).toBe(hostComputer.token);
      expect(call.env.SANDBOX_COMPUTER_EGRESS).toBe("open");
      // The laptop's disk encryption covers content; a lost key must not lose it.
      expect(call.env.CONTENT_ENCRYPTION).toBe("off");
      expect(call.env.MCP_ALLOW_PRIVATE_ENDPOINT).toBe("true");
    }
    expect(
      await controller({
        hostComputer: { ...hostComputer, token: "cd".repeat(32) },
      }).matchesDesiredStack(),
    ).toBe(false);
  });

  it("pushes every state change so the setup window is never left waiting on a poll", async () => {
    const pushed: string[] = [];
    const stack = controller({ onState: (state) => pushed.push(state.phase) });

    await stack.start();
    expect(pushed).toEqual([
      "checking-docker",
      "preparing",
      "pulling",
      "pulling",
      "pulling",
      "starting",
      "starting",
      "waiting-healthy",
      "ready",
    ]);
  });

  it("installs the compose project and walks every phase to ready", async () => {
    const stack = controller();
    expect(stack.state()).toEqual(initialStackState("v1.2.3"));

    const state = await stack.start();
    expect(state).toMatchObject({ phase: "ready", message: null, imageTag: "v1.2.3" });
    expect(state.output).toEqual([
      "app Pulled",
      "computer Pulled",
      "Container rakazo-web-1 Started",
    ]);
    expect(phases).toEqual([
      "checking-docker",
      "checking-docker",
      "preparing",
      "pulling",
      "starting",
      "waiting-healthy",
    ]);

    const stackPath = path.join(root, "stack");
    const compose = [
      "compose",
      "--env-file",
      ".env",
      "-f",
      STACK_COMPOSE_FILE,
      "--project-name",
      STACK_PROJECT_NAME,
    ];
    expect(calls.map((call) => call.args)).toEqual([
      ["compose", "version", "--short"],
      ["info", "--format", "{{.ServerVersion}}"],
      [...compose, "config", "--images"],
      [...compose, "pull"],
      [...compose, "up", "-d", "--wait", "--wait-timeout", String(COMPOSE_WAIT_TIMEOUT_S)],
    ]);
    for (const call of calls) {
      expect(call.binary).toBe("/usr/bin/docker");
      expect(call.cwd).toBe(stackPath);
      expect(call.env).toMatchObject({
        RAKAZO_IMAGE_TAG: "v1.2.3",
        RAKAZO_COMPUTER_IMAGE_TAG: "v1.2.3",
        COMPOSE_PROGRESS: "plain",
        HOME: "/home/me",
      });
      expect(call.env).not.toHaveProperty("OPENROUTER_API_KEY");
    }
    expect(calls.at(-1)?.env.RAKAZO_DESKTOP_STACK_TOKEN).toBe("ab".repeat(32));

    await expect(readFile(path.join(stackPath, STACK_COMPOSE_FILE), "utf8")).resolves.toBe(
      await readFile(path.join(COMPOSE_DIR, STACK_COMPOSE_FILE), "utf8"),
    );
    const env = await readFile(path.join(stackPath, STACK_ENV_FILE), "utf8");
    expect(env).toContain(`POSTGRES_PASSWORD=${"ab".repeat(16)}`);
    expect(env).not.toContain("RAKAZO_IMAGE_TAG=");
    if (process.platform !== "win32") {
      expect((await stat(path.join(stackPath, STACK_ENV_FILE))).mode & 0o777).toBe(0o600);
      expect((await stat(stackPath)).mode & 0o777).toBe(0o700);
    }
  });

  it("keeps lifecycle commands off the standalone project despite environment overrides", async () => {
    const dir = path.join(root, "stack");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, STACK_ENV_FILE), "COMPOSE_PROJECT_NAME=rakazo\n");
    const stack = controller({ env: { COMPOSE_PROJECT_NAME: "rakazo" } }, (args) =>
      args[7] === "up" ? { code: 1, stderr: "port is already allocated" } : ok(args),
    );
    expect((await stack.start()).phase).toBe("failed");
    // A fresh process must stop the same desktop project without discovering or adopting rakazo.
    expect((await controller().stop()).phase).toBe("idle");
    const commands = calls.filter(
      (call) => call.args[0] === "compose" && call.args[1] !== "version",
    );
    expect(commands.map((call) => call.args[7])).toEqual([
      "config",
      "pull",
      "up",
      "up",
      "up",
      "logs",
      "stop",
    ]);
    for (const call of commands) {
      expect(call.args.slice(5, 7)).toEqual(["--project-name", "rakazo-desktop"]);
      expect(call.env).not.toHaveProperty("COMPOSE_PROJECT_NAME");
    }
  });

  it("starts a pinned release offline when all resolved images are cached", async () => {
    const images = ["registry.example.test/app:v1.2.3", "registry.example.test/computer:v1.2.3"];
    const stack = controller({}, (args) => {
      if (args[7] === "config") return { stdout: `${images.join("\n")}\n` };
      if (args[0] === "image" && args[1] === "inspect") return { stdout: "sha256:cached\n" };
      if (args[7] === "pull") return { code: 1, stderr: "registry unavailable" };
      return ok(args);
    });

    expect((await stack.start()).phase).toBe("ready");
    expect(calls.some((call) => call.args[7] === "pull")).toBe(false);
    expect(calls.find((call) => call.args[0] === "image")?.args).toEqual([
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      ...images,
    ]);
  });

  it("pulls a pinned release when an image is missing", async () => {
    const stack = controller({}, (args) => {
      if (args[7] === "config") return { stdout: "registry.example.test/app:v1.2.3\n" };
      if (args[0] === "image") return { code: 1, stderr: "No such image" };
      return ok(args);
    });

    expect((await stack.start()).phase).toBe("ready");
    expect(calls.some((call) => call.args[0] === "image")).toBe(true);
    expect(calls.some((call) => call.args[7] === "pull")).toBe(true);
  });

  it.each([
    { code: 1, stdout: "", stderr: "Could not resolve images" },
    { code: 0, stdout: "\n", stderr: "" },
  ])("falls back to pulling when image resolution is inconclusive: %j", async (config) => {
    const stack = controller({}, (args) => (args[7] === "config" ? config : ok(args)));
    expect((await stack.start()).phase).toBe("ready");
    expect(calls.some((call) => call.args[7] === "pull")).toBe(true);
    expect(calls.some((call) => call.args[0] === "image")).toBe(false);
  });

  it.each(["edge", "v1.2.3-preview.1"])(
    "refreshes the moving tag %s even when local images exist",
    async (imageTag) => {
      const stack = controller({ imageTag, probe: async () => imageTag });
      expect((await stack.start()).phase).toBe("ready");
      expect(calls.some((call) => call.args[7] === "pull")).toBe(true);
      expect(calls.some((call) => call.args[0] === "image")).toBe(false);
    },
  );

  it("counts a reused managed stack as running until it is stopped", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    await ensureStackToken(stackPath, fakeHex);
    const stack = controller();

    expect(stack.managedStackRunning()).toBe(false);
    await expect(stack.matchesDesiredStack()).resolves.toBe(true);
    // Reuse records a running stack without faking a start attempt.
    expect(stack.state().phase).toBe("idle");
    expect(stack.managedStackRunning()).toBe(true);

    await stack.stop();
    expect(stack.managedStackRunning()).toBe(false);
    expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]);
  });

  it("does not count an early failure before any container started as a running stack", async () => {
    const missing = controller({ exists: () => false });
    expect((await missing.start()).phase).toBe("docker-missing");
    expect(missing.managedStackRunning()).toBe(false);

    const daemonDown = controller({}, (args) =>
      args[0] === "info"
        ? { code: 1, stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" }
        : ok(args),
    );
    expect((await daemonDown.start()).phase).toBe("docker-not-running");
    expect(daemonDown.managedStackRunning()).toBe(false);
  });

  it("counts a stack this app started, and a failure after containers may have launched", async () => {
    const running = controller();
    await running.start();
    expect(running.managedStackRunning()).toBe(true);
    await running.stop();
    expect(running.managedStackRunning()).toBe(false);

    const failedUp = controller({}, (args) =>
      args[7] === "up" ? { code: 1, stderr: "service exited" } : ok(args),
    );
    expect((await failedUp.start()).phase).toBe("failed");
    expect(failedUp.managedStackRunning()).toBe(true);
  });

  it("rejects a reuse answer while a later stop is still pending", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    let asked!: StackIdentityRequest;
    const answered = deferred<StackIdentityAnswer[]>();
    const proveIdentity = vi.fn<LocalStackDeps["proveIdentity"]>((request) => {
      asked = request;
      return answered.promise;
    });
    const stopGate = deferred();
    const stack = controller({ proveIdentity }, (args) =>
      args[7] === "stop" ? { wait: stopGate.promise } : ok(args),
    );
    const reuse = stack.matchesDesiredStack();
    await vi.waitFor(() => expect(proveIdentity).toHaveBeenCalledOnce());
    const stopping = stack.stop();
    const proof = stackIdentityProof(token, {
      challenge: asked.challenge,
      imageTag: "v1.2.3",
      host: new URL(asked.url).host,
    });
    answered.resolve([{ proof, imageTag: "v1.2.3" }]);
    try {
      await expect(reuse).resolves.toBe(false);
    } finally {
      stopGate.resolve();
      await stopping;
    }
  });

  it("does not resurrect a stopped stack from an answer that resolves after the stop", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    const askStarted = deferred();
    let asked!: StackIdentityRequest;
    let answer!: Deferred<StackIdentityAnswer[]>;
    const stack = controller({
      proveIdentity: (request) => {
        asked = request;
        answer = deferred();
        void askStarted.resolve();
        return answer.promise;
      },
    });

    const reuse = stack.matchesDesiredStack();
    await askStarted.promise;
    await stack.stop();
    const proof = stackIdentityProof(token, {
      challenge: asked.challenge,
      imageTag: "v1.2.3",
      host: new URL(asked.url).host,
    });
    answer.resolve([{ proof, imageTag: "v1.2.3" }]);
    await expect(reuse).resolves.toBe(false);
    expect(stack.managedStackRunning()).toBe(false);
  });

  it("asks nothing about a loopback alias while a stop is pending", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    await ensureStackToken(stackPath, fakeHex);
    await writeFile(path.join(stackPath, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.1\n");
    const proveIdentity = vi.fn<LocalStackDeps["proveIdentity"]>(async () => []);
    const stopGate = deferred();
    const stack = controller({ proveIdentity }, (args) =>
      args[7] === "stop" ? { wait: stopGate.promise } : ok(args),
    );
    await stack.start();
    const stopping = stack.stop();
    try {
      // The stack is being stopped, so whatever answered there would already be stale.
      await expect(stack.servesAddress("http://localhost:5173")).resolves.toBe(false);
      expect(proveIdentity).not.toHaveBeenCalled();
    } finally {
      stopGate.resolve();
      await stopping;
    }
  });

  it("does not take a stack back from an alias question that a stop overtook", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    await writeFile(path.join(stackPath, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.1\n");
    const answering = deferred<void>();
    let questions = 0;
    const stack = controller({
      proveIdentity: async ({ url, challenge }) => {
        questions += 1;
        // The stack answers only once the test lets it, after a stop has come through.
        await answering.promise;
        const proof = stackIdentityProof(token, {
          challenge,
          imageTag: "v1.2.3",
          host: new URL(url).host,
        });
        return proof === null ? [] : [{ proof, imageTag: "v1.2.3" }];
      },
    });

    const asked = stack.servesAddress("http://localhost:5173");
    await vi.waitFor(() => expect(questions).toBe(1));
    await stack.stop();
    answering.resolve();

    await expect(asked).resolves.toBe(false);
    expect(stack.managedStackRunning()).toBe(false);
  });

  it("does not record reuse from a probe that starts while a stop is pending", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    const stopGate = deferred();
    let stopping: Promise<unknown> = Promise.resolve();
    let probes = 0;
    const stack = controller(
      {
        // The first probe is the health wait of the start below; a later one must not
        // answer before the pending stop has settled and cleared the running flag.
        probe: (_url, _signal, supplied) => {
          probes += 1;
          if (supplied !== token || probes === 1) return Promise.resolve("v1.2.3");
          return Promise.resolve(stopping).then(() => "v1.2.3" as string | null);
        },
      },
      (args) => (args[7] === "stop" ? { wait: stopGate.promise } : ok(args)),
    );

    await stack.start();
    stopping = stack.stop();
    let reuseSettled = false;
    const reuse = stack.matchesDesiredStack();
    void reuse.finally(() => {
      reuseSettled = true;
    });
    // Hold the stop until the check has settled or reached its probe, however slow the runner.
    await vi.waitFor(() => expect(reuseSettled || probes > 1).toBe(true));
    stopGate.resolve();
    await stopping;
    await expect(reuse).resolves.toBe(false);
    expect(probes).toBe(1);
    expect(stack.managedStackRunning()).toBe(false);
  });

  it("keeps the stop item across a retry that has not reached compose up again", async () => {
    const pullGate = deferred();
    let pulls = 0;
    const stack = controller({}, (args) => {
      if (args[7] !== "pull") return ok(args);
      pulls += 1;
      // The retry hangs in `compose pull`, with containers from the first start still up.
      return pulls === 2 ? { code: 1, stderr: "no such host", wait: pullGate.promise } : ok(args);
    });
    await stack.start();
    expect(stack.managedStackRunning()).toBe(true);

    const retry = stack.start();
    // The retry's checks before `compose pull` can outlast any fixed delay on a busy runner.
    await vi.waitFor(() => expect(stack.state().phase).toBe("pulling"));
    expect(stack.managedStackRunning()).toBe(true);
    pullGate.resolve();
    expect((await retry).phase).toBe("failed");
    expect(stack.managedStackRunning()).toBe(true);
  });

  it("hides the stop item for a first start that fails before compose up", async () => {
    const pullFailed = controller({}, (args) =>
      args[7] === "pull" ? { code: 1, stderr: "no such host" } : ok(args),
    );
    expect((await pullFailed.start()).phase).toBe("failed");
    expect(pullFailed.managedStackRunning()).toBe(false);

    const emptyResourceDir = path.join(root, "empty");
    await mkdir(emptyResourceDir);
    const prepareFailed = controller({ resourceDir: emptyResourceDir });
    expect((await prepareFailed.start()).phase).toBe("failed");
    expect(prepareFailed.managedStackRunning()).toBe(false);
  });

  it("keeps the stop item when a stop fails", async () => {
    const stack = controller({}, (args) =>
      args[7] === "stop" ? { code: 1, stderr: "Cannot connect to the Docker daemon" } : ok(args),
    );
    await stack.start();
    await stack.stop();
    expect(stack.managedStackRunning()).toBe(true);
  });

  it("has the running flag set before the menu rebuild the up-start push triggers", async () => {
    const seenDuringStarting: boolean[] = [];
    const stack = controller({
      onState: (state) => {
        if (state.phase === "starting") seenDuringStarting.push(stack.managedStackRunning());
      },
    });
    await stack.start();
    expect(seenDuringStarting.length).toBeGreaterThan(0);
    expect(seenDuringStarting.every((running) => running)).toBe(true);
  });

  it("leaves the stop item hidden when the web-url write fails before compose up", async () => {
    // A directory where the URL file belongs makes the write's rename fail (e.g. ENOSPC).
    await mkdir(path.join(root, "stack", STACK_WEB_URL_FILE), { recursive: true });
    const stack = controller();
    expect((await stack.start()).phase).toBe("failed");
    expect(calls.filter((call) => call.args[7] === "up")).toHaveLength(0);
    expect(stack.managedStackRunning()).toBe(false);
  });

  it("does not restore the running flag when a stop begins during the token read", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    let stopping: Promise<unknown> = Promise.resolve();
    let probes = 0;
    const stack = controller({
      // The first probe is the health wait of the start below; a later one must not
      // answer before the stop that began during the token read has settled.
      probe: (_url, _signal, supplied) => {
        probes += 1;
        if (supplied !== token || probes === 1) return Promise.resolve("v1.2.3");
        return Promise.resolve(stopping).then(() => "v1.2.3" as string | null);
      },
    });

    await stack.start();
    const reuse = stack.matchesDesiredStack();
    stopping = stack.stop();
    // The stop settles in microtasks, before the token read's file I/O can finish.
    await stopping;
    expect(probes).toBe(1);
    await expect(reuse).resolves.toBe(false);
    expect(stack.managedStackRunning()).toBe(false);
  });

  it("records reuse from an answer that outlives a failed stop", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    const stopGate = deferred();
    let stopping: Promise<unknown> = Promise.resolve();
    let asked = 0;
    const stack = controller(
      {
        // The answer comes only after the stop settles, and it still proves the stack up.
        proveIdentity: ({ url, challenge }) => {
          asked += 1;
          return Promise.resolve(stopping).then(() => [
            {
              proof: stackIdentityProof(token, {
                challenge,
                imageTag: "v1.2.3",
                host: new URL(url).host,
              }),
              imageTag: "v1.2.3",
            },
          ]);
        },
      },
      (args) =>
        args[7] === "stop"
          ? { code: 1, stderr: "Cannot connect to the Docker daemon", wait: stopGate.promise }
          : ok(args),
    );

    const reuse = stack.matchesDesiredStack();
    stopping = stack.stop();
    // Settle the stop only once the question is pending; the token read can outlast a fixed delay.
    await vi.waitFor(() => expect(asked).toBe(1));
    stopGate.resolve();
    await stopping;
    expect(stack.state().phase).toBe("failed");
    await expect(reuse).resolves.toBe(true);
    expect(stack.managedStackRunning()).toBe(true);
  });

  it("tells dependent UI when a reuse question first records a running stack", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    await ensureStackToken(stackPath, fakeHex);
    const notifiedRunning: boolean[] = [];
    const stack = controller({
      onReuseConfirmed: () => notifiedRunning.push(stack.managedStackRunning()),
    });

    await expect(stack.matchesDesiredStack()).resolves.toBe(true);
    expect(notifiedRunning).toEqual([true]);
    await expect(stack.matchesDesiredStack()).resolves.toBe(true);
    expect(notifiedRunning).toEqual([true]);
  });

  it("probes nothing on startup when no local stack files exist", async () => {
    let probes = 0;
    const stack = controller({
      probe: () => {
        probes += 1;
        return Promise.resolve("v1.2.3");
      },
    });
    await expect(stack.matchesDesiredStack()).resolves.toBe(false);
    expect(probes).toBe(0);
    expect(stack.managedStackRunning()).toBe(false);
  });

  it("reuses only the privately identified stack on the desired image", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    await writeFile(path.join(stackPath, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.1\n");
    const askedUrls: string[] = [];
    const stack = controller({
      proveIdentity: ({ url, challenge }) => {
        askedUrls.push(url);
        const proof = stackIdentityProof(token, {
          challenge,
          imageTag: "v1.2.3",
          host: new URL(url).host,
        });
        return Promise.resolve(proof === null ? [] : [{ proof, imageTag: "v1.2.3" }]);
      },
    });

    await expect(stack.matchesDesiredStack()).resolves.toBe(true);
    expect(askedUrls).toEqual(["http://127.0.0.1:5173"]);
    // A loopback spelling of the origin is asked the same way, as the host it names.
    await expect(stack.matchesDesiredStack("http://localhost:5173")).resolves.toBe(true);
    expect(askedUrls).toEqual(["http://127.0.0.1:5173", "http://localhost:5173"]);
    // Another port is neither the origin nor a spelling of it, and nothing is asked there.
    await expect(stack.matchesDesiredStack("http://127.0.0.1:5199")).resolves.toBe(false);
    expect(askedUrls).toEqual(["http://127.0.0.1:5173", "http://localhost:5173"]);
    expect(calls).toEqual([]);
  });

  it("rejects another listener and a managed stack from an older release", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    const probedUrls: string[] = [];
    const probe = async (url: string) => {
      probedUrls.push(url);
      return "v1.2.3";
    };

    // A listener that answers without a proof is not written down as running, and the token
    // does not go to it.
    await expect(
      controller({ proveIdentity: async () => [], probe }).matchesDesiredStack(),
    ).resolves.toBe(false);
    expect(probedUrls).toEqual([]);
    // A stack that proves itself for another image is the stack, but not the one to reuse.
    await expect(
      controller({
        probe,
        proveIdentity: ({ url, challenge }) => {
          const proof = stackIdentityProof(token, {
            challenge,
            imageTag: "v1.2.2",
            host: new URL(url).host,
          });
          return Promise.resolve(proof === null ? [] : [{ proof, imageTag: "v1.2.2" }]);
        },
      }).matchesDesiredStack(),
    ).resolves.toBe(false);
    expect(probedUrls).toEqual([]);
  });

  it("sends a replacement listener at the saved origin only the challenge", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    await ensureStackToken(stackPath, fakeHex);
    await writeFile(path.join(stackPath, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.1\n");
    const asked: StackIdentityRequest[] = [];
    const probed: { url: string; token: string | undefined }[] = [];
    const stack = controller({
      // A replacement listener answers, and proves nothing.
      proveIdentity: (request) => {
        asked.push(request);
        return Promise.resolve([{ proof: null, imageTag: "v1.2.3" }]);
      },
      probe: async (url, _signal, supplied) => {
        probed.push({ url, token: supplied });
        return "v1.2.3";
      },
    });

    await expect(stack.matchesDesiredStack()).resolves.toBe(false);
    expect(asked).toEqual([
      { url: "http://127.0.0.1:5173", bindAddress: "127.0.0.1", challenge: expect.any(String) },
    ]);
    expect(asked[0]?.challenge).toMatch(/^[0-9a-f]{64}$/);
    // The token never reached the listener, and nothing was written down as running.
    expect(probed).toEqual([]);
    expect(stack.managedStackRunning()).toBe(false);
  });

  it("asks a stack from before the challenge for its image only behind its own container", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    await writeFile(path.join(stackPath, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.1\n");
    const probed: { url: string; token: string | undefined }[] = [];
    const probe = async (url: string, _signal: AbortSignal, supplied: string) => {
      probed.push({ url, token: supplied });
      return supplied === token ? "v1.2.3" : null;
    };
    // Without a proof, nothing vouches for the listener yet, so the token stays: the compose
    // question runs instead, and finds no web container of this project published there.
    const unevidenced = controller({ proveIdentity: async () => [], probe });
    await expect(unevidenced.matchesDesiredStack()).resolves.toBe(false);
    expect(probed).toEqual([]);

    // The container of this project is published on the origin this app recorded, so the
    // listener there can only be the stack from before the challenge; its authenticated
    // answer then decides what is reused.
    const evidenced = controller({ proveIdentity: async () => [], probe }, (args) =>
      args[7] === "port" ? { stdout: "127.0.0.1:5173\n" } : ok(args),
    );
    await expect(evidenced.matchesDesiredStack()).resolves.toBe(true);
    expect(probed).toEqual([{ url: "http://127.0.0.1:5173", token }]);
    expect(evidenced.managedStackRunning()).toBe(true);
  });

  it("asks a stack from before the challenge about its own configured address only", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    await writeFile(path.join(stackPath, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.2\n");
    const probed: { url: string; token: string | undefined }[] = [];
    const probe = async (url: string, _signal: AbortSignal, supplied: string) => {
      probed.push({ url, token: supplied });
      return supplied === token ? "v1.2.3" : null;
    };
    // The container of this project is published on the one address its `.env` binds, so the
    // listener there can only be the stack from before the challenge; its authenticated answer
    // then decides what is reused.
    const matching = controller({ proveIdentity: async () => [], probe }, (args) =>
      args[7] === "port" ? { stdout: "127.0.0.2:5173\n" } : ok(args),
    );
    await expect(matching.matchesDesiredStack()).resolves.toBe(true);
    expect(probed).toEqual([{ url: "http://127.0.0.1:5173", token }]);
    expect(matching.managedStackRunning()).toBe(true);

    // A wildcard publish covers the configured address; one published beside it covers
    // nothing the origin names, so no token goes out and nothing is taken for running.
    const wildcard = controller({ proveIdentity: async () => [], probe }, (args) =>
      args[7] === "port" ? { stdout: "0.0.0.0:5173\n" } : ok(args),
    );
    await expect(wildcard.matchesDesiredStack()).resolves.toBe(true);
    expect(probed).toEqual([
      { url: "http://127.0.0.1:5173", token },
      { url: "http://127.0.0.1:5173", token },
    ]);

    const elsewhere = controller({ proveIdentity: async () => [], probe }, (args) =>
      args[7] === "port" ? { stdout: "127.0.0.1:5173\n" } : ok(args),
    );
    await expect(elsewhere.matchesDesiredStack()).resolves.toBe(false);
    expect(probed).toEqual([
      { url: "http://127.0.0.1:5173", token },
      { url: "http://127.0.0.1:5173", token },
    ]);
    expect(elsewhere.managedStackRunning()).toBe(false);
  });

  it("vouches for no listener behind a published port a remote daemon reports", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    await ensureStackToken(stackPath, fakeHex);
    await writeFile(path.join(stackPath, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.1\n");
    const probed: { url: string; token: string | undefined }[] = [];
    const probe = async (url: string, _signal: AbortSignal, supplied: string) => {
      probed.push({ url, token: supplied });
      return "v1.2.3";
    };
    // The daemon answers for another machine, and reports its own loopback port: that says
    // nothing about loopback here, so no listener at the saved origin is vouched for.
    const stack = controller(
      {
        env: { PATH: "/usr/bin", HOME: "/home/me", DOCKER_HOST: "ssh://remote-host" },
        proveIdentity: async () => [],
        probe,
      },
      (args) => (args[7] === "port" ? { stdout: "127.0.0.1:5173\n" } : ok(args)),
    );

    await expect(stack.matchesDesiredStack()).resolves.toBe(false);
    await expect(stack.servesAddress("http://127.0.0.1:5173")).resolves.toBe(false);
    expect(probed).toEqual([]);
    expect(stack.managedStackRunning()).toBe(false);
  });

  it("uses a plain up -d for Compose plugins older than 2.17", async () => {
    const stack = controller({}, (args) =>
      args[1] === "version" ? { stdout: "2.12.2\n" } : ok(args),
    );
    await stack.start();
    expect(calls.at(-1)?.args.slice(7)).toEqual(["up", "-d"]);
  });

  it("stops at docker-missing when no binary exists and touches nothing", async () => {
    const stack = controller({ exists: () => false });
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "docker-missing",
      message: "Rakazo needs Docker to run on this computer.",
    });
    expect(calls).toEqual([]);
    await expect(stat(path.join(root, "stack", STACK_ENV_FILE))).rejects.toThrow();
  });

  it("reports a missing Compose plugin as a failure, not a missing Docker", async () => {
    const stack = controller({}, (args) =>
      args[1] === "version"
        ? { code: 1, stderr: "docker: 'compose' is not a docker command" }
        : ok(args),
    );
    const state = await stack.start();
    expect(state.phase).toBe("failed");
    expect(state.message).toContain("Docker Compose is missing");
    expect(calls).toHaveLength(1);
  });

  it.each(["5.6.1\r\n", "Docker Compose version v5.6.1\r\n"])(
    "starts on Windows with Compose output %j and an absolute Docker override",
    async (stdout) => {
      const binary = "C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe";
      const stack = controller(
        {
          platform: "win32",
          env: {
            ProgramFiles: "C:\\Program Files",
            PATH: "C:\\Windows\\System32;C:\\custom-helpers",
            USERPROFILE: "C:\\Users\\example",
            RAKAZO_DOCKER_BINARY: binary,
          },
          exists: (file) => file === binary,
        },
        (args) => (args[1] === "version" ? { stdout } : ok(args)),
      );
      expect((await stack.start()).phase).toBe("ready");
      expect(calls[0]?.args).toEqual(["compose", "version", "--short"]);
      for (const call of calls) {
        expect(call.binary).toBe(binary);
        expect(call.env.ProgramFiles).toBe("C:\\Program Files");
        expect(call.env.USERPROFILE).toBe("C:\\Users\\example");
        expect(call.env.PATH).toBe(
          "C:\\Program Files\\Docker\\Docker\\resources\\bin;C:\\Windows\\System32;C:\\custom-helpers",
        );
      }
      expect(calls.at(-1)?.args.slice(7)).toEqual([
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        String(COMPOSE_WAIT_TIMEOUT_S),
      ]);
      expect(await stat(path.join(root, "stack", STACK_COMPOSE_FILE))).toBeDefined();
    },
  );

  it.each([
    { code: 1, stdout: "", stderr: "spawn docker.exe ENOENT" },
    { code: 7, stdout: "plugin diagnostic\r\n", stderr: "Access is denied.\r\n" },
  ])("keeps an unsuccessful Compose check distinct from a missing plugin: %j", async (reply) => {
    const stack = controller({}, () => reply);
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "failed",
      message: "Could not check Docker Compose. Check the output below, then retry.",
      output: [
        ...`${reply.stdout}\n${reply.stderr}`.split(/\r?\n/).filter(Boolean),
        `docker compose version --short exited with code ${reply.code}.`,
      ],
    });
    expect(calls).toHaveLength(1);
    await expect(stat(path.join(root, "stack", STACK_COMPOSE_FILE))).rejects.toThrow();
  });

  it("names Docker Desktop when it is missing on macOS and Windows", async () => {
    const stack = controller({ platform: "darwin", exists: () => false });
    expect((await stack.start()).message).toBe(
      "Rakazo needs Docker Desktop to run on this computer.",
    );
  });

  it("waits for the daemon when docker info fails", async () => {
    const stack = controller({}, (args) =>
      args[0] === "info"
        ? { code: 1, stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" }
        : ok(args),
    );
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "docker-not-running",
      message: "Docker is installed but not running. Start the Docker service to continue.",
    });
    expect(calls).toHaveLength(2);
  });

  it("opens the Docker app once while it is not running, and again after it was up", async () => {
    let daemonUp = false;
    const launched: string[] = [];
    const stack = controller(
      {
        launchDockerApp: async (binary) => {
          launched.push(binary);
          return "Docker Desktop";
        },
      },
      (args) =>
        args[0] === "info" && !daemonUp
          ? {
              code: 1,
              stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
            }
          : ok(args),
    );
    expect(await stack.start()).toMatchObject({
      phase: "docker-not-running",
      message: "Starting Docker Desktop…",
    });
    // A re-check while it boots must not bring the app back to the front.
    expect((await stack.start()).message).toBe("Starting Docker Desktop…");
    expect(launched).toEqual(["/usr/bin/docker"]);

    daemonUp = true;
    expect((await stack.start()).phase).toBe("ready");
    daemonUp = false;
    await stack.start();
    expect(launched).toHaveLength(2);
  });

  it("does not open a local Docker app for a daemon chosen by DOCKER_HOST", async () => {
    const launched: string[] = [];
    const stack = controller(
      {
        platform: "darwin",
        env: { PATH: "/usr/bin", HOME: "/Users/me", DOCKER_HOST: "ssh://build-box" },
        launchDockerApp: async (binary) => {
          launched.push(binary);
          return "Docker Desktop";
        },
      },
      (args) =>
        args[0] === "info" ? { code: 1, stderr: "Cannot connect to the Docker daemon" } : ok(args),
    );
    expect((await stack.start()).message).toBe(
      "Docker is installed but not running. Open it to continue.",
    );
    expect(launched).toEqual([]);
  });

  it("asks the person to open Docker once the app setup opened has not come up", async () => {
    let clock = 0;
    const stack = controller(
      { platform: "darwin", launchDockerApp: async () => "Docker Desktop", now: () => clock },
      (args) =>
        args[0] === "info"
          ? {
              code: 1,
              stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
            }
          : ok(args),
    );
    expect((await stack.start()).message).toBe("Starting Docker Desktop…");
    clock = 90_000;
    expect((await stack.start()).message).toBe(
      "Docker is installed but not running. Open it to continue.",
    );
  });

  it("explains the docker group when the socket is not accessible", async () => {
    const stack = controller({}, (args) =>
      args[0] === "info"
        ? { code: 1, stderr: "permission denied while trying to connect to the Docker daemon" }
        : ok(args),
    );
    const state = await stack.start();
    expect(state.phase).toBe("docker-not-running");
    expect(state.message).toContain("docker group");
  });

  it("fails with a tag-specific message when the images are not published", async () => {
    const stack = controller({}, (args) =>
      args[7] === "pull"
        ? {
            code: 1,
            stderr: "Error response from daemon: manifest unknown",
            lines: ["Error response from daemon: manifest unknown"],
          }
        : ok(args),
    );
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "failed",
      message: "Images for v1.2.3 are not published yet. Try again in a few minutes.",
      output: ["Error response from daemon: manifest unknown"],
    });
    expect(calls.map((call) => call.args[7] ?? call.args[0])).toEqual([
      "compose",
      "info",
      "config",
      "pull",
    ]);
  });

  it("reports interruption instead of a pull failure when docker returns 130", async () => {
    const stack = controller({}, (args) =>
      args[7] === "pull" ? { code: 130, stderr: "got 3 SIGTERM" } : ok(args),
    );
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "failed",
      message: "The start was interrupted. Retry to continue.",
    });
  });

  it("retries port conflicts on a new origin and uses it for auth, health, and saved launches", async () => {
    let starts = 0;
    const probed: string[] = [];
    const stack = controller(
      {
        probe: async (url) => {
          probed.push(url);
          return "v1.2.3";
        },
      },
      (args) => {
        if (args[7] === "up" && starts++ === 0)
          return { code: 1, stderr: "port is already allocated" };
        return ok(args);
      },
    );
    expect((await stack.start()).phase).toBe("ready");
    expect(starts).toBe(2);
    expect(probed).toEqual(["http://127.0.0.1:45174"]);
    expect(stack.webUrl()).toBe("http://127.0.0.1:45174");
    expect(calls.filter((call) => call.args[7] === "pull")).toHaveLength(1);
    expect(
      calls.filter((call) => call.args[7] === "up").map((call) => call.env.RAKAZO_WEB_PORT),
    ).toEqual(["5173", "45174"]);
    expect(calls.at(-1)?.env).toMatchObject({
      RAKAZO_API_PORT: "0",
      WEB_ORIGIN: stack.webUrl(),
      BETTER_AUTH_URL: stack.webUrl(),
      API_URL: stack.webUrl(),
    });
    expect(await readFile(path.join(root, "stack", ".desktop-web-url"), "utf8")).toBe(
      stack.webUrl(),
    );
    expect(await stack.matchesDesiredStack()).toBe(true);
    expect(probed.at(-1)).toBe(stack.webUrl());
  });

  it("bounds retries when another process repeatedly takes the selected port", async () => {
    const stack = controller({}, (args) =>
      args[7] === "up" ? { code: 1, stderr: "port is already allocated" } : ok(args),
    );
    expect(await stack.start()).toMatchObject({
      phase: "failed",
      message: expect.stringContaining("local port"),
    });
    expect(calls.filter((call) => call.args[7] === "up")).toHaveLength(3);
    expect(phases).not.toContain("waiting-healthy");
  });

  it("collects service logs when up fails", async () => {
    const stack = controller({}, (args) => {
      if (args[7] === "up") {
        return { code: 1, stderr: "service exited", lines: ["web Error"] };
      }
      if (args[7] === "logs") return { lines: ["web-1 | EADDRINUSE"] };
      return ok(args);
    });
    const state = await stack.start();
    expect(state.phase).toBe("failed");
    expect(state.message).toContain("did not start");
    expect(state.output).toEqual([
      "app Pulled",
      "computer Pulled",
      "web Error",
      "web-1 | EADDRINUSE",
    ]);
    expect(calls.at(-1)?.args.slice(7)).toEqual(["logs", "--tail", "30", "--no-color"]);
  });

  it.each(["stdout", "stderr"] as const)(
    "explains exhausted address pools from %s and can retry after recovery",
    async (stream) => {
      let exhausted = true;
      const stack = controller({}, (args) => {
        if (args[7] === "up" && exhausted) {
          return {
            code: 1,
            [stream]:
              "failed to create network rakazo-desktop_data: Error response from daemon: all predefined address pools have been fully subnetted",
          };
        }
        return ok(args);
      });
      expect(await stack.start()).toMatchObject({
        phase: "failed",
        message:
          "Docker has no free network address pools. Remove unused Docker networks or expand Docker’s address pools, then retry.",
      });
      expect(phases).not.toContain("waiting-healthy");
      expect(calls.every((call) => call.args[0] === "compose" || call.args[0] === "info")).toBe(
        true,
      );
      exhausted = false;
      expect(await stack.start()).toMatchObject({ phase: "ready", message: null });
    },
  );

  it("fails when the web app never answers after up", async () => {
    let probes = 0;
    const stack = controller({
      probe: async () => {
        probes += 1;
        return null;
      },
    });
    const state = await stack.start();
    expect(state.phase).toBe("failed");
    expect(state.message).toContain("did not answer");
    expect(probes).toBeGreaterThan(1);
  });

  it("returns the same attempt while one is in flight and restarts after failure", async () => {
    let attempts = 0;
    const stack = controller({}, (args) => {
      if (args[7] === "pull") {
        attempts += 1;
        return attempts === 1 ? { code: 1, stderr: "no such host" } : ok(args);
      }
      return ok(args);
    });
    const first = stack.start();
    expect(stack.start()).toBe(first);
    const failed = await first;
    expect(failed).toMatchObject({ phase: "failed" });
    expect(failed.message).toContain("registry");

    const second = await stack.start();
    expect(second.phase).toBe("ready");
    expect(attempts).toBe(2);
  });

  it("does not leak randomness or docker output into the message", async () => {
    const stack = controller({}, (args) =>
      args[7] === "pull" ? { code: 1, stderr: "/Users/me/secret-path: boom" } : ok(args),
    );
    const state = await stack.start();
    expect(state.message).not.toContain("/Users/me");
  });

  it("stops the containers with compose stop and returns to idle", async () => {
    const stack = controller();
    await stack.start();
    const state = await stack.stop();
    expect(state).toEqual(initialStackState("v1.2.3"));
    expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]);
  });

  it("reports a stop when docker has gone missing since the start", async () => {
    let installed = true;
    const stack = controller({ exists: (file) => installed && file === "/usr/bin/docker" });
    await stack.start();
    installed = false;
    const state = await stack.stop();
    expect(state).toMatchObject({
      phase: "failed",
      message: expect.stringContaining("Could not stop"),
    });
    expect(calls.at(-1)?.args.slice(7)).not.toEqual(["stop"]);
  });

  it("reports a stop that docker refused instead of pretending the stack is down", async () => {
    const stack = controller({}, (args) =>
      args[7] === "stop"
        ? { code: 1, stderr: "/Users/me/secret-path: Cannot connect to the Docker daemon" }
        : ok(args),
    );
    await stack.start();
    expect(stack.state().phase).toBe("ready");
    const state = await stack.stop();
    expect(state).toMatchObject({
      phase: "failed",
      message: "Could not stop the local stack. Check that Docker is running, then try again.",
      imageTag: "v1.2.3",
    });
    expect(state.message).not.toContain("/Users/me");
    expect(state).not.toEqual(initialStackState("v1.2.3"));
    expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]);
  });

  it("queues a start behind a stop so up and stop never overlap", async () => {
    const stopGate = deferred();
    const pushed: string[] = [];
    const stack = controller({ onState: (state) => pushed.push(state.phase) }, (args) => {
      if (args[7] === "stop") return { wait: stopGate.promise };
      return ok(args);
    });
    await stack.start();
    const stopping = stack.stop();
    await vi.waitFor(() => expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]));
    pushed.length = 0;
    const restarted = stack.start();
    // A start that ran now would announce its check before any I/O, within these microtasks.
    await new Promise(setImmediate);
    expect(pushed).not.toContain("checking-docker");
    expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]);
    stopGate.resolve();
    await stopping;
    expect((await restarted).phase).toBe("ready");
    const order = calls.map((call) => call.args[7] ?? call.args[0]);
    expect(order.indexOf("stop")).toBeLessThan(order.lastIndexOf("compose"));
  });

  it("queues a fresh start behind a stop instead of joining the aborted attempt", async () => {
    const stopGate = deferred();
    let probes = 0;
    const probeStarted = deferred();
    const stack = controller(
      {
        probe: (_url, signal) => {
          probes += 1;
          if (probes > 1) return Promise.resolve("v1.2.3");
          probeStarted.resolve();
          if (signal.aborted) return Promise.resolve(null);
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve(null)));
        },
      },
      (args) => (args[7] === "stop" ? { wait: stopGate.promise } : ok(args)),
    );
    const first = stack.start();
    await probeStarted.promise;
    const stopping = stack.stop();
    const second = stack.start();
    expect(second).not.toBe(first);
    expect(stack.start()).toBe(second);
    stopGate.resolve();
    await stopping;
    expect((await first).message).toBe("The start was interrupted. Retry to continue.");
    expect((await second).phase).toBe("ready");
    const order = calls.map((call) => call.args[7] ?? call.args[0]);
    expect(order.indexOf("stop")).toBeLessThan(order.lastIndexOf("up"));
  });

  it("honours a second stop over a start queued behind a slow first stop", async () => {
    const stopGate = deferred();
    let stops = 0;
    const stack = controller({}, (args) => {
      if (args[7] !== "stop") return ok(args);
      stops += 1;
      return stops === 1 ? { wait: stopGate.promise } : {};
    });
    await stack.start();
    const firstStop = stack.stop();
    const queuedStart = stack.start();
    const secondStop = stack.stop();
    expect(secondStop).not.toBe(firstStop);
    stopGate.resolve();
    await Promise.all([firstStop, queuedStart, secondStop]);
    expect(stack.state()).toEqual(initialStackState("v1.2.3"));
    const order = calls.map((call) => call.args[7] ?? call.args[0]);
    expect(order.lastIndexOf("up")).toBeLessThan(order.indexOf("stop"));
  });

  it("does not wait out a slow health probe when stopped", async () => {
    const probeStarted = deferred();
    const stack = controller({
      probe: (_url, signal) => {
        probeStarted.resolve();
        return signal.aborted
          ? Promise.resolve(null)
          : new Promise((resolve) => signal.addEventListener("abort", () => resolve(null)));
      },
    });
    const started = stack.start();
    await probeStarted.promise;
    const stopped = await stack.stop();
    expect(stopped).toEqual(initialStackState("v1.2.3"));
    expect((await started).message).toBe("The start was interrupted. Retry to continue.");
  });

  it("surfaces a broken resource bundle instead of hanging", async () => {
    const resourceDir = path.join(root, "empty");
    await mkdir(resourceDir);
    const stack = controller({ resourceDir });
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "failed",
      message: "Could not prepare the local stack. Retry.",
    });
    // copyFile/readFile ENOENT must not leak absolute paths into user-facing state.
    expect(state.message).not.toContain(resourceDir);
    expect(state.message).not.toContain(root);
  });
});
