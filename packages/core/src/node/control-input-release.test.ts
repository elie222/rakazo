import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureScreenCommand,
  interactiveScreenCommand,
  screenPorts,
  stopScreenTransportsCommand,
} from "./desktop-runtime.js";

const RELEASE =
  "mouseup 1 mouseup 2 mouseup 3 keyup Control_L keyup Control_R keyup Shift_L keyup Shift_R keyup Alt_L keyup Alt_R keyup Super_L keyup Super_R keyup ISO_Level3_Shift keyup Meta_L keyup Meta_R";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function rig(xdotoolBody = "") {
  const root = mkdtempSync("/tmp/rk-input-");
  roots.push(root);
  const bin = path.join(root, "bin");
  for (const dir of [bin, path.join(root, "desktop-targets"), path.join(root, "sockets")]) {
    mkdirSync(dir);
  }
  const log = path.join(root, "calls.log");
  const argv = path.join(root, "x11vnc.argv");
  writeFileSync(
    path.join(bin, "xdotool"),
    `#!/bin/sh\nprintf 'xdotool %s DISPLAY=%s\\n' "$*" "$DISPLAY" >>${log}\n${xdotoolBody}\n`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(bin, "x11vnc"), `#!/bin/sh\nprintf '%s\\0' "$@" >${argv}\n`, {
    mode: 0o755,
  });
  const environment: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const run = (script: string, prelude: string[] = []) =>
    spawnSync(
      "bash",
      [
        "-eu",
        "-c",
        [
          `pkill() { printf 'pkill %s\\n' "$*" >>${log}; }`,
          "pgrep() { return 1; }",
          `sleep() { [ -s ${argv} ] || command sleep 0.02; }`,
          ...prelude,
          script.replaceAll("/tmp/rakazo", root),
        ].join("\n"),
      ],
      { encoding: "utf8", timeout: 10_000, env: environment },
    );
  const calls = () =>
    existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").filter(Boolean) : [];
  const clearCalls = () => rmSync(log, { force: true });
  const hookFor = (name: "-gone" | "-afteraccept") => {
    const args = readFileSync(argv, "utf8").split("\0");
    const flag = args.indexOf(name);
    expect(flag).toBeGreaterThan(-1);
    return args[flag + 1] ?? "";
  };
  const runHook = (hook: string, clients?: string) => {
    const { RFB_CLIENT_COUNT: _unset, ...rest } = environment;
    return spawnSync("sh", ["-c", hook], {
      encoding: "utf8",
      timeout: 10_000,
      env: clients === undefined ? rest : { ...rest, RFB_CLIENT_COUNT: clients },
    });
  };
  return { root, run, calls, clearCalls, hookFor, runHook };
}

const lastStopOfControlServer = (calls: string[]) =>
  calls.findLastIndex((call) => call.startsWith("pkill") && call.includes("sockets/control-1-"));

describe.skipIf(process.platform !== "linux")("control input release", () => {
  it("releases held buttons and modifiers before ending control", () => {
    const f = rig();
    writeFileSync(path.join(f.root, "control-token-1"), "human");
    const result = f.run(interactiveScreenCommand(false, "human"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("RAKAZO_CONTROL_RELEASED");
    const calls = f.calls();
    const release = calls.indexOf(`xdotool ${RELEASE} DISPLAY=:1`);
    expect(release).toBeGreaterThan(lastStopOfControlServer(calls));
    expect(calls.filter((call) => call.startsWith("xdotool"))).toHaveLength(1);
    expect(existsSync(path.join(f.root, "control-token-1"))).toBe(false);
  });

  it("R02: a failed release never fails the stop", () => {
    const f = rig("exit 1");
    const result = f.run(interactiveScreenCommand(false));
    expect(result.status, result.stderr).toBe(0);
    expect(f.calls().some((call) => call.startsWith("xdotool"))).toBe(true);
  });

  // The rig kills a command still running after 10 s, which leaves no exit status of 0.
  it("R02: a release that hangs on a stuck display is cut off", () => {
    const f = rig("exec sleep 30");
    const result = f.run(interactiveScreenCommand(false));
    expect(result.status, result.stderr).toBe(0);
  });

  it("R02: a stale release leaves the new controller's input alone", () => {
    const f = rig();
    writeFileSync(path.join(f.root, "control-token-1"), "new-controller");
    const result = f.run(interactiveScreenCommand(false, "old-controller"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("RAKAZO_CONTROL_RELEASED");
    expect(f.calls().filter((call) => call.startsWith("xdotool"))).toEqual([]);
  });

  it("R02: stopping the screen transports releases once, after the control server", () => {
    const f = rig();
    const result = f.run(stopScreenTransportsCommand(0));
    expect(result.status, result.stderr).toBe(0);
    const calls = f.calls();
    expect(calls.filter((call) => call.startsWith("xdotool"))).toEqual([
      `xdotool ${RELEASE} DISPLAY=:1`,
    ]);
    expect(calls.findIndex((call) => call.startsWith("xdotool"))).toBeGreaterThan(
      lastStopOfControlServer(calls),
    );
  });

  it.each([
    { name: "a fixed display", layout: screenPorts(0), prelude: [], display: ":1" },
    {
      name: "a generated display",
      layout: {
        ...screenPorts(0),
        // biome-ignore lint/suspicious/noTemplateCurlyInString: generated shell parameter expansion
        display: ":${desktop_display}",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: generated shell parameter expansion
        displayNumber: "${desktop_display}",
      },
      prelude: ["desktop_display=7"],
      display: ":7",
    },
  ])("R01: a client leaving releases input on $name", ({ layout, prelude, display }) => {
    const f = rig();
    // The fake server exits, so the start fails after recording its arguments.
    f.run(interactiveScreenCommand(true, "human", layout), prelude);
    const hook = f.hookFor("-gone");
    f.clearCalls();

    expect(f.runHook(hook, "0").status).toBe(0);
    expect(f.calls()).toEqual([`xdotool ${RELEASE} DISPLAY=${display}`]);
  });

  it.each(["0", "1", "2", "x", undefined])(
    "R01: -gone releases input whatever the count (%s)",
    (clients) => {
      const f = rig();
      f.run(interactiveScreenCommand(true, "human"));
      const hook = f.hookFor("-gone");
      f.clearCalls();

      expect(f.runHook(hook, clients).status).toBe(0);
      expect(f.calls()).toEqual([`xdotool ${RELEASE} DISPLAY=:1`]);
    },
  );

  // A phone that changes network reconnects before its dead socket closes, so clients overlap.
  it.each(["2", "3", "12"])("R01: -afteraccept releases input at a count of %s", (clients) => {
    const f = rig();
    f.run(interactiveScreenCommand(true, "human"));
    const hook = f.hookFor("-afteraccept");
    f.clearCalls();

    expect(f.runHook(hook, clients).status).toBe(0);
    expect(f.calls()).toEqual([`xdotool ${RELEASE} DISPLAY=:1`]);
  });

  // The count includes the client that just joined, so 1 is a person's own first connection.
  it.each([undefined, "", "0", "1", "01", "02", "-2", "2x", " 2", "1.5"])(
    "R01: -afteraccept keeps a sole client's early input at a count of %j",
    (clients) => {
      const f = rig();
      f.run(interactiveScreenCommand(true, "human"));
      const hook = f.hookFor("-afteraccept");
      f.clearCalls();

      const result = f.runHook(hook, clients);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(f.calls()).toEqual([]);
    },
  );

  it("R01: an overlapping join releases input on a generated display", () => {
    const f = rig();
    const layout = {
      ...screenPorts(0),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: generated shell parameter expansion
      display: ":${desktop_display}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: generated shell parameter expansion
      displayNumber: "${desktop_display}",
    };
    f.run(interactiveScreenCommand(true, "human", layout), ["desktop_display=7"]);
    const hook = f.hookFor("-afteraccept");
    f.clearCalls();

    expect(f.runHook(hook, "1").status).toBe(0);
    expect(f.calls()).toEqual([]);
    expect(f.runHook(hook, "2").status).toBe(0);
    expect(f.calls()).toEqual([`xdotool ${RELEASE} DISPLAY=:7`]);
  });

  it("R01: an overlapping join's release that hangs is cut off", () => {
    const f = rig("exec sleep 30");
    f.run(interactiveScreenCommand(true, "human"));
    const hook = f.hookFor("-afteraccept");
    expect(f.runHook(hook, "2").status).toBe(0);
  });

  it("R02: the stop command's release does not depend on a client count", () => {
    expect(stopScreenTransportsCommand(0)).not.toContain("RFB_CLIENT_COUNT");
    expect(interactiveScreenCommand(false)).not.toContain("RFB_CLIENT_COUNT");
  });

  it.each(["-gone", "-afteraccept"] as const)(
    "R01: a failed %s release stays out of the x11vnc log",
    (flag) => {
      const f = rig("echo noisy; echo noisy >&2; exit 1");
      f.run(interactiveScreenCommand(true, "human"));
      const hook = f.hookFor(flag);
      f.clearCalls();
      const result = f.runHook(hook, "2");
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(f.calls()).toHaveLength(1);
    },
  );

  it("R01: keeps the control server findable by its stop pattern", () => {
    const f = rig();
    f.run(interactiveScreenCommand(true, "human"));
    const args = readFileSync(path.join(f.root, "x11vnc.argv"), "utf8").split("\0").filter(Boolean);
    const command = `/usr/bin/x11vnc ${args.join(" ")}`;
    expect(command).toMatch(/^([^ ]*\/)?x11vnc .* -unixsock [^ ]*sockets\/control-1-[^ ]+( |$)/);
  });

  it("never gives the view-only server a release", () => {
    const view = ensureScreenCommand(0, "bot", "view");
    expect(view).not.toContain("-gone");
    expect(view).not.toContain("-afteraccept");
    expect(view).not.toContain("xdotool");
  });
});
