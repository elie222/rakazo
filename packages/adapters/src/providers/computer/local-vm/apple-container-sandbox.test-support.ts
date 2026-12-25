import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AppleContainerSandboxProvider } from "./apple-container-sandbox.js";

// A stand-in for the `container` CLI: it logs each call and keeps its VMs in a JSON file.
const FAKE_CLI = `
const fs = require("node:fs");
const dir = __dirname;
const statePath = dir + "/state.json";
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const argv = process.argv.slice(2);
const log = (stdin) => fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify({ argv, stdin }) + "\\n");
const readStdin = () => { try { return fs.readFileSync(0, "utf8"); } catch { return ""; } };
const option = (name) => argv[argv.indexOf(name) + 1];
const [command, sub] = argv;
if (command === "exec") {
  let index = 1;
  while (argv[index].startsWith("-")) index += ["--interactive", "--tty"].includes(argv[index]) ? 1 : 2;
  const [name, program, ...rest] = argv.slice(index);
  const stdin = argv.includes("--interactive") ? readStdin() : "";
  log(stdin);
  const joined = argv.join(" ");
  const scripted = state.execReplies?.find((rule) => joined.includes(rule.match))?.reply;
  if (scripted) {
    if (scripted.hang) {
      setInterval(() => {}, 1000);
    } else {
      if (scripted.stdout) process.stdout.write(scripted.stdout);
      if (scripted.stderr) process.stderr.write(scripted.stderr);
      process.exit(scripted.code);
    }
  } else {
    if (state.vms[name]?.status.state !== "running") { process.stderr.write("not running"); process.exit(1); }
    const uid = argv.includes("--uid") ? option("--uid") : "";
    const workdir = argv.includes("--workdir") ? option("--workdir") : "/home/rakazo";
    // uid 0 has no DAC override, so a 0700 image home is not a cwd. Only "/" is.
    if (uid === "0" && state.homeMode === "0700" && workdir !== "/") {
      process.stderr.write(
        "Error: failed to change directory to '/home/rakazo' " +
          '... Code=13 "Permission denied"',
      );
      process.exit(13);
    }
    if (uid === "0" && state.rootStartError) {
      process.stderr.write(state.rootStartError);
      process.exit(13);
    }
    if (program === "nft") {
      if (state.nftHangs) { setInterval(() => {}, 1000); return; }
      if (state.nftMissing) { process.stderr.write("exec failed: nft: not found"); process.exit(127); }
      if (rest[0] === "list") process.stdout.write("table inet rakazo {}\\n");
      process.exit(0);
    }
    if (program === "mkdir") { state.vms[name].marker = rest.at(-1); save(); process.exit(0); }
    if (rest.at(-1).endsWith("|| echo waiting")) {
      if (state.probeError) { process.stderr.write(state.probeError); process.exit(1); }
      const ready = state.vms[name].marker && rest.at(-1).includes("[ -e " + state.vms[name].marker + " ]");
      process.stdout.write(ready ? "ready\\n" : "waiting\\n");
      process.exit(0);
    }
    // The tool follows setpriv's "--" and the four words of the timeout wrapper.
    const tool = rest.slice(rest.indexOf("--") + 1);
    if (tool[0] === "timeout") tool.splice(0, 4);
    const file = state.files[tool.at(-1)];
    if (file !== undefined && tool[0] === "stat") { process.stdout.write(String(Buffer.from(file, "base64").length)); process.exit(0); }
    if (file !== undefined && tool[0] === "cat") { process.stdout.write(Buffer.from(file, "base64")); process.exit(0); }
    const execAt = rest.indexOf("rakazo-exec");
    const requested = execAt >= 0 ? rest.slice(rest.indexOf("timeout", execAt) + 4) : [];
    if (requested[0] === "echo") { process.stdout.write(requested.slice(1).join(" ") + "\\n"); process.exit(0); }
    const script = rest.join(" ");
    if (script.includes('printf "RAKAZO_DESKTOP=')) {
      process.stdout.write("RAKAZO_DESKTOP=0:view-token\\n");
      process.exit(0);
    }
    if (script.includes("/usr/local/bin/rakazo-page-browser")) {
      const request = JSON.parse(stdin);
      process.stdout.write(JSON.stringify({
        ok: true, completed: request.actions.length, url: "https://example.test/login", title: "Sign in"
      }));
      process.exit(0);
    }
    if (script.includes("mkdir -p -- '/home/rakazo'")) process.exit(0);
    if (script.includes("/dev/tcp/127.0.0.1/6080") || script.includes("rakazo-write")) process.exit(0);
    if (script.includes("sleep")) setInterval(() => {}, 1000);
    else { process.stdout.write("out:" + script.slice(-5)); process.stderr.write("err"); process.exit(7); }
  }
} else {
  log();
  if (command === "network") process.exit(0);
  if (command === "run") {
    const name = option("--name");
    state.vms[name] = {
      configuration: {
        id: name,
        labels: { "rakazo.bot-id": option("--label").split("=")[1] },
        initProcess: { arguments: argv.slice(argv.indexOf("--no-new-privs")) },
      },
      status: { state: "running", networks: [{ ipv4Address: "192.168.70.2/24", ipv4Gateway: "192.168.70.1" }] },
    };
    save();
  } else if (command === "inspect") {
    if (state.unreadable?.[sub]) { process.stderr.write(state.unreadable[sub]); process.exit(1); }
    if (sub === "rakazo-unreadable") { process.stderr.write("Error: XPC connection interrupted"); process.exit(1); }
    if (!state.vms[sub]) { process.stderr.write("Error: container not found: " + sub); process.exit(1); }
    process.stdout.write(JSON.stringify([state.vms[sub]]));
  } else if (command === "ls") {
    if (state.lsFailure) {
      process.stderr.write(state.lsFailure);
      process.exit(1);
    }
    process.stdout.write(JSON.stringify(Object.values(state.vms)));
  } else if (command === "start" || command === "stop") {
    const failure = command === "start" ? state.startError : state.stopError;
    if (failure) { process.stderr.write(failure); process.exit(1); }
    delete state.vms[sub].marker;
    state.vms[sub].status.state = command === "start" ? "running" : "stopped";
    save();
  } else if (command === "rm") {
    const name = argv[2];
    const failure = state.rmFailure;
    if (failure) {
      if (failure.inspectError) {
        state.unreadable = { ...state.unreadable, [name]: failure.inspectError };
        save();
      }
      process.stderr.write(failure.stderr);
      process.exit(1);
    }
    if (!state.vms[name]) {
      process.stderr.write('Error: notFound: "container with ID ' + name + ' not found"');
      process.exit(1);
    }
    delete state.vms[name];
    save();
  }
}
`;

const fakes: string[] = [];

export interface FakeExecReply {
  code: number;
  stdout?: string;
  stderr?: string;
  /** Keep the exec running until it is killed. */
  hang?: boolean;
}

interface FakeContainerOptions {
  /** Image home mode. `0700` denies uid 0 every cwd except `/`. */
  homeMode?: "0700" | "0755";
  /** Stderr a uid 0 exec writes before its program starts, then exits 13. */
  rootStartError?: string;
  /** Exec replies scripted by a substring of the joined argv, checked in order. */
  execReplies?: { match: string; reply: FakeExecReply }[];
  /** Make `rm --force <name>` fail, optionally making later inspect fail too. */
  rmFailure?: { stderr: string; inspectError?: string };
  /** Make `ls --all --format json` fail. */
  lsFailure?: string;
  /** Stderr `start` writes before it exits 1. */
  startError?: string;
  /** Stderr `stop` writes before it exits 1, leaving the VM running. */
  stopError?: string;
  /** Stderr the check for a loaded firewall writes before it exits 1. */
  probeError?: string;
  /** Loading the firewall never finishes. */
  nftHangs?: boolean;
}

export function removeFakeClis() {
  for (const dir of fakes.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function fakeCli(
  vms: Record<
    string,
    { botId: string; state?: string; command?: string[]; memoryGb?: number }
  > = {},
  nftMissing = false,
  files: Record<string, Uint8Array> = {},
  options: FakeContainerOptions = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), "rakazo-fake-container-"));
  fakes.push(dir);
  const cli = path.join(dir, "container");
  writeFileSync(cli, `#!/usr/bin/env node\n${FAKE_CLI}`);
  chmodSync(cli, 0o755);
  const records = Object.fromEntries(
    Object.entries(vms).map(([name, vm]) => [
      name,
      {
        configuration: {
          id: name,
          labels: { "rakazo.bot-id": vm.botId },
          initProcess: { arguments: vm.command ?? [] },
          ...(vm.memoryGb ? { resources: { memoryInBytes: vm.memoryGb * 1024 ** 3 } } : {}),
        },
        status: {
          state: vm.state ?? "running",
          networks: [{ ipv4Address: "192.168.70.2/24", ipv4Gateway: "192.168.70.1" }],
        },
      },
    ]),
  );
  writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({
      vms: records,
      nftMissing,
      homeMode: options.homeMode,
      rootStartError: options.rootStartError,
      execReplies: options.execReplies ?? [],
      rmFailure: options.rmFailure,
      lsFailure: options.lsFailure,
      unreadable: {},
      startError: options.startError,
      stopError: options.stopError,
      probeError: options.probeError,
      nftHangs: options.nftHangs,
      files: Object.fromEntries(
        Object.entries(files).map(([name, content]) => [
          name,
          Buffer.from(content).toString("base64"),
        ]),
      ),
    }),
  );
  return {
    cli,
    provider: new AppleContainerSandboxProvider({
      cli,
      computerImage: "computer:test",
      readyTimeoutMs: 5_000,
    }),
    calls: (): { argv: string[]; stdin?: string }[] => {
      try {
        return readFileSync(path.join(dir, "calls.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    vms: (): Record<string, unknown> =>
      JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")).vms,
  };
}
