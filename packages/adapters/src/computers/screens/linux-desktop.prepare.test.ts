import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BROWSER_POLICY, CHROMIUM_POLICY, PREPARE_LINUX_DESKTOP } from "./linux-desktop.js";

const DESKTOP_TOOLS = [
  "python3",
  "flock",
  "Xvfb",
  "xdpyinfo",
  "x11vnc",
  "fluxbox",
  "xdotool",
  "wmctrl",
  "scrot",
  "xterm",
  "websockify",
];

/** Points the script's absolute noVNC paths into `dir`, so the host's own install never counts. */
function withNoVncIn(script: string, dir: string) {
  return script
    .replaceAll("/usr/share/novnc", path.join(dir, "novnc"))
    .replaceAll("/opt/noVNC", path.join(dir, "opt-novnc"));
}

function prepareDesktop({
  repairExitCode = 0,
  installExitCode = 0,
  broken = true,
  installsTools = true,
  onlyWebsockifyMissing = false,
} = {}) {
  const bin = mkdtempSync(path.join(tmpdir(), "rakazo-prepare-"));
  try {
    const calls = path.join(bin, "calls");
    const repaired = path.join(bin, "repaired");
    const installed = path.join(bin, "installed");
    if (!broken) writeFileSync(repaired, "");
    const fakes = {
      id: "#!/bin/sh\necho 1000\n",
      // Never execute browser policy writes on the test host.
      sudo: '#!/bin/sh\n[ "$1" = -n ] && shift\n[ "$1" = sh ] && exit 0\nexec "$@"\n',
      env: '#!/bin/sh\nshift\nexec "$@"\n',
      "apt-get": `#!/bin/sh
echo "$*" >> ${JSON.stringify(calls)}
case " $* " in
  *" update "*" --allow-releaseinfo-change-label "*) exit 0 ;;
  *" update "*|*" --allow-releaseinfo-change-label "*) exit 100 ;;
esac
case " $* " in *" --no-remove "*) ;; *) exit 99 ;; esac
case " $* " in
  *" --fix-broken "*)
    [ ${repairExitCode} -eq 0 ] || exit ${repairExitCode}
    : > ${JSON.stringify(repaired)}
    exit 0 ;;
esac
if [ ! -e ${JSON.stringify(repaired)} ]; then
  echo "E: Unmet dependencies. Try 'apt --fix-broken install'." >&2
  exit 100
fi
[ ${installExitCode} -eq 0 ] || exit ${installExitCode}
: > ${JSON.stringify(installed)}
${
  installsTools
    ? `
install_tool() {
  printf '#!/bin/sh\\n' > ${JSON.stringify(bin)}/"$1"
  /bin/chmod 755 ${JSON.stringify(bin)}/"$1"
}
for tool in ${DESKTOP_TOOLS.filter((tool) => tool !== "websockify").join(" ")}; do install_tool "$tool"; done
case " $* " in *" python3-websockify "*) install_tool websockify ;; esac
/bin/mkdir -p ${JSON.stringify(path.join(bin, "novnc"))}
`
    : ""
}
`,
    };
    if (onlyWebsockifyMissing) {
      mkdirSync(path.join(bin, "novnc"));
      for (const tool of DESKTOP_TOOLS) {
        if (tool === "websockify") continue;
        writeFileSync(path.join(bin, tool), "#!/bin/sh\n", { mode: 0o755 });
      }
    }
    for (const [name, script] of Object.entries(fakes)) {
      writeFileSync(path.join(bin, name), script);
      chmodSync(path.join(bin, name), 0o755);
    }
    // The emoji-font check reads an absolute host path, so the call count depends on
    // whether this machine has the font. Point it at a file that always exists so the
    // assertions describe the script, not the host.
    const fontPath = path.join(bin, "NotoColorEmoji.ttf");
    writeFileSync(fontPath, "");
    const prepare = withNoVncIn(
      PREPARE_LINUX_DESKTOP.replaceAll(
        "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
        fontPath,
      ),
      bin,
    );
    const result = spawnSync("/bin/sh", ["-c", prepare], {
      env: { PATH: bin },
      encoding: "utf8",
    });
    return {
      ...result,
      installed: existsSync(installed),
      calls: readFileSync(calls, "utf8").trim().split("\n"),
    };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe("provider desktop preparation", () => {
  it("repairs pre-existing broken dependencies before retrying the desktop install", () => {
    const result = prepareDesktop();
    expect(result.status).toBe(0);
    expect(result.installed).toBe(true);
    expect(result.calls).toHaveLength(4);
    expect(result.calls[2]).toMatch(/--fix-broken/);
    expect(result.calls[2]).toMatch(/--no-remove/);
    expect(result.calls[3]).toContain("xvfb");
  });

  it("finishes an interrupted dpkg state before running apt-get --fix-broken", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "rakazo-prepare-dpkg-"));
    try {
      const configured = path.join(bin, "configured");
      const calls = path.join(bin, "calls");
      const fakes: Record<string, string> = {
        id: "#!/bin/sh\necho 1000\n",
        sudo: '#!/bin/sh\n[ "$1" = -n ] && shift\n[ "$1" = sh ] && exit 0\nexec "$@"\n',
        env: '#!/bin/sh\nshift\nexec "$@"\n',
        dpkg: `#!/bin/sh
echo "dpkg $*" >> ${JSON.stringify(calls)}
[ "$1" = "--configure" ] && [ "$2" = "-a" ] || exit 99
: > ${JSON.stringify(configured)}
`,
        "apt-get": `#!/bin/sh
echo "apt-get $*" >> ${JSON.stringify(calls)}
case " $* " in *" update "*) exit 0 ;; esac
if [ ! -e ${JSON.stringify(configured)} ]; then
  echo "E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a'" >&2
  exit 100
fi
for tool in ${DESKTOP_TOOLS.join(" ")}; do
  printf '#!/bin/sh\\n' > ${JSON.stringify(bin)}/"$tool"
  /bin/chmod 755 ${JSON.stringify(bin)}/"$tool"
done
/bin/mkdir -p ${JSON.stringify(path.join(bin, "novnc"))}
`,
      };
      for (const [name, script] of Object.entries(fakes)) {
        writeFileSync(path.join(bin, name), script);
        chmodSync(path.join(bin, name), 0o755);
      }
      const fontPath = path.join(bin, "NotoColorEmoji.ttf");
      writeFileSync(fontPath, "");
      const prepare = withNoVncIn(
        PREPARE_LINUX_DESKTOP.replaceAll(
          "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
          fontPath,
        ),
        bin,
      );
      const result = spawnSync("/bin/sh", ["-c", prepare], {
        env: { PATH: bin },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const log = readFileSync(calls, "utf8").trim().split("\n");
      expect(log[2]).toBe("dpkg --configure -a");
      expect(log[3]).toMatch(/^apt-get .*--fix-broken/);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("still runs apt-get --fix-broken when dpkg --configure -a exits nonzero", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "rakazo-prepare-dpkg-fail-"));
    try {
      const repaired = path.join(bin, "repaired");
      const calls = path.join(bin, "calls");
      const fakes: Record<string, string> = {
        id: "#!/bin/sh\necho 1000\n",
        sudo: '#!/bin/sh\n[ "$1" = -n ] && shift\n[ "$1" = sh ] && exit 0\nexec "$@"\n',
        env: '#!/bin/sh\nshift\nexec "$@"\n',
        dpkg: `#!/bin/sh
echo "dpkg $*" >> ${JSON.stringify(calls)}
echo "dpkg: dependency problems prevent configuration" >&2
exit 1
`,
        "apt-get": `#!/bin/sh
echo "apt-get $*" >> ${JSON.stringify(calls)}
case " $* " in *" update "*) exit 0 ;; esac
case " $* " in
  *" --fix-broken "*) : > ${JSON.stringify(repaired)}; exit 0 ;;
esac
[ -e ${JSON.stringify(repaired)} ] || exit 100
for tool in ${DESKTOP_TOOLS.join(" ")}; do
  printf '#!/bin/sh\\n' > ${JSON.stringify(bin)}/"$tool"
  /bin/chmod 755 ${JSON.stringify(bin)}/"$tool"
done
/bin/mkdir -p ${JSON.stringify(path.join(bin, "novnc"))}
`,
      };
      for (const [name, script] of Object.entries(fakes)) {
        writeFileSync(path.join(bin, name), script);
        chmodSync(path.join(bin, name), 0o755);
      }
      const fontPath = path.join(bin, "NotoColorEmoji.ttf");
      writeFileSync(fontPath, "");
      const prepare = withNoVncIn(
        PREPARE_LINUX_DESKTOP.replaceAll(
          "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
          fontPath,
        ),
        bin,
      );
      const result = spawnSync("/bin/sh", ["-c", prepare], {
        env: { PATH: bin },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("dependency problems prevent configuration");
      const log = readFileSync(calls, "utf8").trim().split("\n");
      expect(log[2]).toBe("dpkg --configure -a");
      expect(log[3]).toMatch(/^apt-get .*--fix-broken/);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("reinstalls missing tools, since a restored disk can list a package whose files are gone", () => {
    const result = prepareDesktop({ broken: false });
    expect(result.calls[1]).toMatch(/ install .*--reinstall --no-remove .*websockify/);
  });

  it("reinstalls the package that owns the websockify executable", () => {
    const result = prepareDesktop({ broken: false, onlyWebsockifyMissing: true });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toHaveLength(2);
    expect(result.calls[1]).toMatch(/--reinstall --no-remove websockify python3-websockify$/);
  });

  it("waits for another preparation of the same computer before checking its tools", () => {
    const lock = PREPARE_LINUX_DESKTOP.indexOf("flock 9");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(PREPARE_LINUX_DESKTOP.indexOf('missing=""'));
  });

  it("stops if dependencies cannot be repaired without removing packages", () => {
    const result = prepareDesktop({ repairExitCode: 100 });
    expect(result.status).toBe(100);
    expect(result.installed).toBe(false);
    expect(result.calls).toHaveLength(3);
  });

  it("stops after one repair attempt if the desktop install still fails", () => {
    const result = prepareDesktop({ installExitCode: 100 });
    expect(result.status).toBe(100);
    expect(result.installed).toBe(false);
    expect(result.calls).toHaveLength(4);
  });

  it("fails, naming the tools, when an install it reported as done left them out", () => {
    const result = prepareDesktop({ broken: false, installsTools: false });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/desktop tools still missing after install:.*websockify/);
  });

  it("does not repair dependencies when the first install succeeds", () => {
    const result = prepareDesktop({ broken: false });
    expect(result.status).toBe(0);
    expect(result.installed).toBe(true);
    expect(result.calls).toHaveLength(2);
  });

  it("applies the same browser policy as the computer image", () => {
    const imagePolicy = readFileSync(
      new URL("../../../../../infra/sandboxes/computer/browser-policy.json", import.meta.url),
      "utf8",
    );
    expect(JSON.parse(BROWSER_POLICY)).toEqual(JSON.parse(imagePolicy));
  });

  it("turns off browser sign-in for Chromium only, as the computer image does", () => {
    const imagePolicy = readFileSync(
      new URL("../../../../../infra/sandboxes/computer/chromium-policy.json", import.meta.url),
      "utf8",
    );
    expect(JSON.parse(CHROMIUM_POLICY)).toEqual(JSON.parse(imagePolicy));
    expect(JSON.parse(CHROMIUM_POLICY)).toEqual({ BrowserSignin: 0 });
    expect(JSON.parse(BROWSER_POLICY)).not.toHaveProperty("BrowserSignin");
    const chromiumLoop = PREPARE_LINUX_DESKTOP.slice(
      PREPARE_LINUX_DESKTOP.lastIndexOf("for dir in"),
    );
    expect(chromiumLoop).toContain("rakazo-chromium.json");
    expect(chromiumLoop).toContain("/etc/chromium/policies/managed");
    expect(chromiumLoop).not.toContain("/etc/opt/chrome");
    expect(chromiumLoop).not.toContain("/etc/brave");
  });

  it("installs the emoji font and writes the policy for every Chrome-family browser", () => {
    expect(PREPARE_LINUX_DESKTOP).toContain("fonts-noto-color-emoji");
    for (const dir of [
      "/etc/chromium/policies/managed",
      "/etc/opt/chrome/policies/managed",
      "/etc/brave/policies/managed",
    ]) {
      expect(PREPARE_LINUX_DESKTOP).toContain(dir);
    }
    execFileSync("sh", ["-n", "-c", PREPARE_LINUX_DESKTOP]);
  });

  it("still prepares the desktop when only the emoji font cannot be installed", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "rakazo-prepare-"));
    try {
      const calls = path.join(bin, "calls");
      const fakes: Record<string, string> = {
        id: "#!/bin/sh\necho 1000\n",
        sudo: '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
        env: '#!/bin/sh\nwhile [ "${1#*=}" != "$1" ]; do shift; done\nexec "$@"\n',
        // A broken package manager: installs fail, as on images with unmet dependencies.
        "apt-get": `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\ncase "$*" in *fonts-noto-color-emoji*) exit 100;; esac\n`,
      };
      for (const tool of DESKTOP_TOOLS) fakes[tool] = "#!/bin/sh\n";
      for (const [name, script] of Object.entries(fakes)) {
        writeFileSync(path.join(bin, name), script);
        chmodSync(path.join(bin, name), 0o755);
      }
      mkdirSync(path.join(bin, "novnc"));
      // The host may have the font installed; point the check at a file that never exists.
      const prepare = withNoVncIn(
        PREPARE_LINUX_DESKTOP.replaceAll(
          "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
          path.join(bin, "NotoColorEmoji.ttf"),
        ),
        bin,
      );
      const result = spawnSync("/bin/sh", ["-c", prepare], {
        env: { PATH: bin },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("could not install the emoji font");
      expect(readFileSync(calls, "utf8")).toContain("fonts-noto-color-emoji");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it.each([
    { hasPython: false, existing: false, linked: true },
    { hasPython: true, existing: false, linked: false },
    // A python the shell's PATH does not reach is still never replaced.
    { hasPython: false, existing: true, linked: false },
  ])(
    "links python to python3 only when the image has no python ($hasPython, $existing)",
    ({ hasPython, existing, linked }) => {
      const bin = mkdtempSync(path.join(tmpdir(), "rakazo-prepare-"));
      try {
        const fakes: Record<string, string> = {
          id: "#!/bin/sh\necho 1000\n",
          // Only the link runs as root here; browser policy writes go through `sh` and are skipped.
          sudo: '#!/bin/sh\n[ "$1" = -n ] && shift\n[ "$1" = sh ] && exit 0\nexec "$@"\n',
          ln: '#!/bin/sh\nexec /bin/ln "$@"\n',
        };
        for (const tool of DESKTOP_TOOLS) fakes[tool] = "#!/bin/sh\n";
        if (hasPython) fakes.python = "#!/bin/sh\n";
        for (const [name, script] of Object.entries(fakes)) {
          writeFileSync(path.join(bin, name), script);
          chmodSync(path.join(bin, name), 0o755);
        }
        mkdirSync(path.join(bin, "novnc"));
        const fontPath = path.join(bin, "NotoColorEmoji.ttf");
        writeFileSync(fontPath, "");
        const link = path.join(bin, "usr-local-bin-python");
        if (existing) writeFileSync(link, "kept");
        const prepare = withNoVncIn(
          PREPARE_LINUX_DESKTOP.replaceAll(
            "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
            fontPath,
          ).replaceAll("/usr/local/bin/python", link),
          bin,
        );
        const result = spawnSync("/bin/sh", ["-c", prepare], {
          env: { PATH: bin },
          encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        if (linked) expect(readlinkSync(link)).toBe(path.join(bin, "python3"));
        else if (existing) expect(readFileSync(link, "utf8")).toBe("kept");
        else expect(existsSync(link)).toBe(false);
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );

  it("retries the package-list refresh while its lock is busy, then gives up", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "rakazo-prepare-"));
    try {
      const calls = path.join(bin, "calls");
      const fakes = {
        id: "#!/bin/sh\necho 1000\n",
        sudo: '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n',
        sleep: "#!/bin/sh\n",
        "apt-get": `#!/bin/sh\nshift 2\necho "$*" >> ${JSON.stringify(calls)}\necho "E: Could not get lock /var/lib/apt/lists/lock" >&2\nexit 100\n`,
      };
      for (const [name, script] of Object.entries(fakes)) {
        writeFileSync(path.join(bin, name), script);
        chmodSync(path.join(bin, name), 0o755);
      }
      const result = spawnSync("/bin/sh", ["-c", PREPARE_LINUX_DESKTOP], {
        env: { PATH: bin },
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(
        Array.from({ length: 12 }, () => "update -qq --allow-releaseinfo-change-label"),
      );
      expect(result.stderr).toContain("Could not get lock");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("fails when the package index cannot be updated", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "rakazo-prepare-"));
    try {
      const calls = path.join(bin, "calls");
      // PATH holds only these fakes, so every desktop tool is missing and nothing runs as root.
      const fakes = {
        id: "#!/bin/sh\necho 1000\n",
        sudo: '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n',
        // Every call waits for APT's lock; the fake records only what it was asked to do.
        "apt-get": `#!/bin/sh\n[ "$1" = -o ] && [ "$2" = DPkg::Lock::Timeout=60 ] || exit 2\nshift 2\necho "$*" >> ${JSON.stringify(calls)}\n[ "$1" != update ]\n`,
      };
      for (const [name, script] of Object.entries(fakes)) {
        writeFileSync(path.join(bin, name), script);
        chmodSync(path.join(bin, name), 0o755);
      }
      const result = spawnSync("/bin/sh", ["-c", PREPARE_LINUX_DESKTOP], {
        env: { PATH: bin },
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(readFileSync(calls, "utf8").trim()).toBe(
        "update -qq --allow-releaseinfo-change-label",
      );
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
