import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { linuxDesktop, linuxKeyChord, windowsDesktop } from "./wuying-platform.js";

const has = (tool: string) => spawnSync("/bin/sh", ["-c", `command -v ${tool}`]).status === 0;
// The scripts are plain POSIX shell, so they run for real wherever their tools are installed.
const canHash = process.platform !== "win32" && has("sha256sum");
const canDetach = canHash && has("setsid");
const sha256 = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");

describe("Linux desktop scripts", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A home folder whose name needs quoting, and the desktop that lives in it. */
  function home() {
    const root = mkdtempSync(path.join(tmpdir(), "rakazo-wuying-"));
    roots.push(root);
    const folder = path.join(root, "it's a home");
    mkdirSync(folder);
    return { folder, desktop: linuxDesktop(folder, "/bin/sh") };
  }

  function run(desktop: ReturnType<typeof linuxDesktop>, script: string) {
    const { program, args } = desktop.script(script);
    return spawnSync(program, args, {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: desktop.profile },
    });
  }

  it.skipIf(!canHash)("joins a file's pieces in order and checks the whole", () => {
    const { folder, desktop } = home();
    const target = path.join(folder, "big file.bin");
    const stem = `${target}.1a2b3c4d`;
    const pieces = ["first ", "second ", "third"].map((text) => Buffer.from(text));
    const whole = Buffer.concat(pieces);
    const write = () => {
      for (const [index, piece] of pieces.entries()) writeFileSync(`${stem}.part${index}`, piece);
    };

    write();
    writeFileSync(target, "what was there before");
    expect(run(desktop, desktop.joinPieces(stem, 3, sha256(whole), target)).status).toBe(0);
    expect(readFileSync(target)).toEqual(whole);

    // A piece that arrived damaged leaves what was there untouched and says why first.
    write();
    writeFileSync(`${stem}.part1`, "damaged");
    const refused = run(desktop, desktop.joinPieces(stem, 3, sha256(whole), target));
    expect(refused.status).not.toBe(0);
    expect(refused.stderr.split("\n")[0]).toBe("The file did not arrive whole");
    expect(readFileSync(target)).toEqual(whole);

    // So does a missing piece, and a folder where the file should go.
    rmSync(`${stem}.part2`);
    expect(run(desktop, desktop.joinPieces(stem, 3, sha256(whole), target)).status).not.toBe(0);
    write();
    const folderTarget = path.join(folder, "Downloads");
    mkdirSync(folderTarget);
    expect(run(desktop, desktop.joinPieces(stem, 3, sha256(whole), folderTarget)).status).not.toBe(
      0,
    );
    expect(existsSync(path.join(folderTarget, path.basename(`${stem}.joined`)))).toBe(false);

    expect(run(desktop, desktop.removePieces(stem, 3)).status).toBe(0);
    for (const name of ["part0", "part1", "part2", "joined"])
      expect(existsSync(`${stem}.${name}`)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "refuses an invalid process group before stopping a command",
    () => {
      const { folder, desktop } = home();
      const launch = desktop.background("true", [], {
        dir: folder,
        cwd: folder,
        out: "out",
        err: "err",
        exit: "exit",
      });
      for (const invalid of ["", "000", "1", "not-a-pid"]) {
        writeFileSync(path.join(folder, "pid"), invalid);
        expect(run(desktop, `kill() { exit 99; }; ${launch.stop}`).status).toBe(1);
      }
    },
  );

  it.skipIf(!canDetach)("runs a detached command, records its exit code and stops it", async () => {
    const { folder, desktop } = home();
    const start = (name: string, command: string) => {
      const dir = path.join(folder, name);
      mkdirSync(dir);
      const paths = {
        dir,
        cwd: folder,
        out: path.join(dir, "stdout"),
        err: path.join(dir, "stderr"),
        exit: path.join(dir, "exit"),
      };
      const launch = desktop.background("/bin/sh", ["-c", command], paths);
      for (const file of launch.files) writeFileSync(path.join(dir, file.name), file.data);
      const app = spawn(launch.program, launch.args, { stdio: "ignore" });
      return { paths, launch, app };
    };
    const until = async (done: () => boolean) => {
      for (let waited = 0; !done() && waited < 5_000; waited += 20) await sleep(20);
      expect(done()).toBe(true);
    };

    const quick = start("quick", 'pwd; echo "it\'s" >&2; exit 7');
    await until(() => existsSync(quick.paths.exit));
    expect(readFileSync(quick.paths.exit, "utf8")).toBe("7");
    expect(readFileSync(quick.paths.out, "utf8").trim().endsWith("it's a home")).toBe(true);
    expect(readFileSync(quick.paths.err, "utf8")).toBe("it's\n");

    // Stopping only the launcher, as the gateway does, would leave the command and what it
    // started running; the stop script ends them all.
    const marker = path.join(folder, "still-running");
    const long = start("long", `(sleep 30; : > '${marker.replace(/'/g, `'"'"'`)}') & sleep 30`);
    await until(() => existsSync(path.join(long.paths.dir, "pid")));
    const pid = Number(readFileSync(path.join(long.paths.dir, "pid"), "utf8"));
    const alive = () => {
      try {
        // The whole session the command started in.
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await until(alive);
    long.app.kill("SIGKILL");
    expect(alive()).toBe(true);
    expect(run(desktop, long.launch.stop ?? "false").status).toBe(0);
    await until(() => !alive());
    expect(existsSync(long.paths.exit)).toBe(false);
  });
});

describe("Windows detached commands", () => {
  const desktop = windowsDesktop("C:\\Users\\测试 用户");
  const dir = desktop.join(desktop.profile, "run 1");
  const paths = {
    dir,
    cwd: dir,
    out: desktop.join(dir, "stdout"),
    err: desktop.join(dir, "stderr"),
    exit: desktop.join(dir, "exit"),
  };

  it("checks the final native command inside a long UTF-8 script, before the wrapper can mask its failure", () => {
    const command = desktop.command({
      argv: [
        "powershell.exe",
        "-Command",
        `# ${"注释".repeat(8000)}\nblender -b --python-exit-code 1 -P build.py`,
      ],
    });
    const launch = desktop.background(command.program, command.args, paths);
    expect(launch.files.find((file) => file.name === "command.ps1")?.data).toBe(
      command.args.at(-1),
    );
    const wrapper = launch.files.find((file) => file.name === "run.ps1")?.data;
    expect(wrapper).toContain("Invoke-Expression ((Get-Content -Raw -Encoding UTF8 -LiteralPath");
    expect(wrapper).toContain(
      "[Environment]::NewLine + ''if (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }''",
    );
  });

  it("binds cancellation to the original child's lifetime and ends its process tree", () => {
    const launch = desktop.background("blender.exe", ["-b"], paths);
    const wrapper = launch.files.find((file) => file.name === "run.ps1")?.data;
    expect(wrapper).toContain(
      `WriteAllText('${dir}\\child', ([string]$p.Id + ':' + $p.StartTime.ToFileTimeUtc())`,
    );
    expect(launch.stop).toContain(`[IO.File]::Exists('${paths.exit}')`);
    expect(launch.stop).toContain(`ReadAllText('${dir}\\child')`);
    expect(launch.stop).toContain(
      "!$p.HasExited -and $p.StartTime.ToFileTimeUtc() -eq [long]$Matches[2]",
    );
    expect(launch.stop).toContain(
      "[Environment]::SystemDirectory + '\\taskkill.exe') /PID $p.Id /T /F",
    );
  });
});

describe("Linux desktop", () => {
  const desktop = linuxDesktop("/home/rakazo", "/bin/bash");

  it("maps key names to the gateway's names and xdotool chords", () => {
    expect(linuxKeyChord("BackSpace")).toEqual({ native: "Backspace" });
    expect(linuxKeyChord("a")).toEqual({ native: "a" });
    expect(linuxKeyChord("A", ["ctrl"])).toEqual({ chord: "ctrl+a" });
    expect(linuxKeyChord("ctrl+shift+Left")).toEqual({ chord: "ctrl+shift+Left" });
    expect(linuxKeyChord("+", ["Control_L"])).toEqual({ chord: "ctrl+plus" });
    expect(linuxKeyChord("Prior", ["alt"])).toEqual({ chord: "alt+Prior" });
    expect(linuxKeyChord("F5")).toEqual({ chord: "F5" });
    // Unlike SendKeys, the Super key can be held.
    expect(linuxKeyChord("r", ["super"])).toEqual({ chord: "super+r" });
    expect(() => linuxKeyChord("c", ["hyper"])).toThrow("Unknown modifier");
    expect(() => linuxKeyChord("NoSuchKey", ["ctrl"])).toThrow("Unknown key");
  });

  it("removes inherited variables in the command itself", () => {
    expect(
      desktop.command({ argv: ["node", "app.js"], env: { A: "1" }, unsetEnv: ["TOKEN"] }),
    ).toEqual({
      program: "env",
      args: ["-u", "TOKEN", "--", "node", "app.js"],
      env: { A: "1" },
    });
    expect(desktop.command({ argv: [] })).toMatchObject({ program: "/bin/sh" });
  });

  it("keeps paths inside the home folder, matching case", () => {
    expect(desktop.below("/home/rakazo/rakazo/bot")).toEqual(["rakazo", "bot"]);
    expect(desktop.below("/home/RAKAZO/rakazo")).toBeUndefined();
    expect(desktop.below("/home/rakazo-other/x")).toBeUndefined();
  });

  it("refuses text its input cannot type whole", () => {
    expect(() => desktop.assertTypeable("plain ASCII, 100%\n")).not.toThrow();
    expect(() => desktop.assertTypeable("会议纪要")).toThrow("ASCII");
    expect(() => desktop.assertTypeable("done 🎉")).toThrow("Nothing was typed");
  });
});
