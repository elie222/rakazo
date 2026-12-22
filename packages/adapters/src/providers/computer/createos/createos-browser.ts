import { shellQuote } from "../../../computers/screens/computer-support.js";

const CHROME_CLEAN_EXIT_SCRIPT = `
import json, os, sys
profile = sys.argv[1]
for relative in ("Default/Preferences", "Local State"):
    path = os.path.join(profile, relative)
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        continue
    data.setdefault("profile", {})
    data["profile"]["exited_cleanly"] = True
    data["profile"]["exit_type"] = "Normal"
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(data, handle)
`;

/**
 * Python helpers the profile scripts start with. `profile_pids` yields this profile's browser
 * processes as (pid, args, cmdline without the profile flag); renderers carry --type= and do not
 * count. `debug_port` reads one's --remote-debugging-port, and `owns_port` is whether that process
 * holds the port's listening socket. An unreadable process list raises, so no script mistakes it
 * for a profile with no browser.
 */
const CHROME_PROFILE_PRELUDE = `
import os

def profile_pids(profile, root="/proc"):
    flag = "--user-data-dir=" + profile
    for pid in os.listdir(root):
        if not pid.isdigit():
            continue
        try:
            raw = open(root + "/" + pid + "/cmdline", "rb").read()
        except OSError:
            continue
        text = raw.replace(b"\\0", b"\\n").decode("utf-8", "replace")
        args = [line for line in text.split("\\n") if line]
        joined = " " + text.replace("\\n", " ") + " "
        if flag not in args and (" " + flag + " ") not in joined:
            continue
        stripped = text.replace(flag, "")
        if "--type=" in stripped:
            continue
        yield pid, args, stripped

def debug_port(args, stripped):
    for arg in args:
        if arg.startswith("--remote-debugging-port=") and arg.split("=", 1)[1].isdigit():
            return int(arg.split("=", 1)[1])
    marker = "--remote-debugging-port="
    start = stripped.rfind(marker)
    if start < 0:
        return None
    digits = []
    index = start + len(marker)
    while index < len(stripped) and stripped[index].isdigit():
        digits.append(stripped[index])
        index += 1
    return int("".join(digits)) if digits else None

def owns_port(pid, port, root="/proc"):
    hexport = format(port, "X")
    inodes = set()
    for net in (root + "/net/tcp", root + "/net/tcp6"):
        try:
            handle = open(net, encoding="utf-8")
        except OSError:
            continue
        with handle:
            next(handle, None)
            for line in handle:
                fields = line.split()
                if len(fields) < 10 or fields[1].rsplit(":", 1)[-1].upper() != hexport:
                    continue
                inodes.add(fields[9])
    try:
        fds = os.listdir(root + "/" + pid + "/fd")
    except OSError:
        return False
    for name in fds:
        try:
            link = os.readlink(root + "/" + pid + "/fd/" + name)
        except OSError:
            continue
        if link.startswith("socket:[") and link[8:-1] in inodes:
            return True
    return False
`;

/** True when this profile's browser is running. */
const CHROME_PROFILE_RUNNING_SCRIPT = `${CHROME_PROFILE_PRELUDE}
import sys
for _ in profile_pids(sys.argv[1]):
    raise SystemExit(0)
raise SystemExit(1)
`;

/** A free loopback debugger port, starting from a stable offset of this profile path. */
const CHROME_DEBUG_PORT_SCRIPT = `
import socket, sys
profile = sys.argv[1]
digest = 0
for byte in profile.encode():
    digest = (digest * 131 + byte) & 0xFFFFFFFF
span = 65535 - 9222 + 1
start = digest % span
for offset in range(span):
    port = 9222 + ((start + offset) % span)
    sock = socket.socket()
    try:
        sock.bind(("127.0.0.1", port))
    except OSError:
        sock.close()
        continue
    sock.close()
    print(port)
    raise SystemExit(0)
raise SystemExit(1)
`;

/**
 * Exit 0 when this profile's browser process owns its debugger socket.
 * argv: profile [port] [proc_root]. An empty port accepts the port on the command line.
 */
export const CHROME_OWNS_DEBUG_PORT_SCRIPT = `${CHROME_PROFILE_PRELUDE}
import sys
profile = sys.argv[1]
expect = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] != "" else None
root = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] != "" else "/proc"
for pid, args, stripped in profile_pids(profile, root):
    found = debug_port(args, stripped)
    if found is None or (expect is not None and str(found) != expect):
        continue
    if owns_port(pid, found, root):
        raise SystemExit(0)
raise SystemExit(1)
`;

/** Stop this profile's browser so a failed debugger bind cannot keep the profile. */
const CHROME_STOP_PROFILE_SCRIPT = `${CHROME_PROFILE_PRELUDE}
import signal, sys, time
pids = [int(pid) for pid, _, _ in profile_pids(sys.argv[1])]
for pid in pids:
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
deadline = time.time() + 1
while time.time() < deadline and pids:
    alive = []
    for pid in pids:
        try:
            os.kill(pid, 0)
        except OSError:
            continue
        alive.append(pid)
    pids = alive
    if pids:
        time.sleep(0.05)
for pid in pids:
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
`;

export const CHROME_OPEN_TAB_SCRIPT = `${CHROME_PROFILE_PRELUDE}
import sys, urllib.parse, urllib.request
uri, profile = sys.argv[1], sys.argv[2]
port = None
owner = None
for pid, args, stripped in profile_pids(profile):
    port = debug_port(args, stripped)
    if port is not None:
        owner = pid
        break
if owner is None or not owns_port(owner, port):
    raise SystemExit(1)
target = "http://127.0.0.1:" + str(port) + "/json/new?" + urllib.parse.quote(uri, safe="")
for method in ("PUT", "GET"):
    try:
        req = urllib.request.Request(target, method=method)
        with urllib.request.urlopen(req, timeout=1):
            raise SystemExit(0)
    except Exception:
        pass
raise SystemExit(1)
`;

export function launchChromeCommand(profile: string, uri: string, settleMs: number): string[] {
  const profileQuoted = shellQuote(profile);
  const chromeEnv = [
    "setsid",
    "runuser -u desktop --",
    "nohup",
    "env",
    "HOME=/home/desktop",
    "USER=desktop",
    "LOGNAME=desktop",
    "DISPLAY=:0",
    "XDG_RUNTIME_DIR=/tmp/runtime-desktop",
    "google-chrome",
  ];
  // The port probe closes its socket before Chrome binds it, so two launches can
  // pick the same port. A loser that stays up must not count as a healthy profile.
  const launchBrowser = [
    `if python3 -I -c ${shellQuote(CHROME_PROFILE_RUNNING_SCRIPT)} ${profileQuoted} && python3 -I -c ${shellQuote(CHROME_OWNS_DEBUG_PORT_SCRIPT)} ${profileQuoted}; then`,
    [
      ...chromeEnv,
      `--user-data-dir=${profileQuoted}`,
      "--new-tab",
      shellQuote(uri),
      ">/tmp/rakazo-chrome.log 2>&1 </dev/null &",
    ].join(" "),
    "else",
    `python3 -I -c ${shellQuote(CHROME_STOP_PROFILE_SCRIPT)} ${profileQuoted}`,
    "&&",
    [
      "rm -f",
      shellQuote(`${profile}/SingletonLock`),
      shellQuote(`${profile}/SingletonSocket`),
      shellQuote(`${profile}/SingletonCookie`),
    ].join(" "),
    "&&",
    `python3 -I -c ${shellQuote(CHROME_CLEAN_EXIT_SCRIPT)} ${profileQuoted}`,
    "&&",
    "owned=0",
    "&&",
    "attempt=0",
    "&&",
    'while [ "$attempt" -lt 2 ]; do',
    `debug_port=$(python3 -I -c ${shellQuote(CHROME_DEBUG_PORT_SCRIPT)} ${profileQuoted}) || exit 1`,
    [
      ...chromeEnv,
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-crash-reporter",
      "--disable-session-crashed-bubble",
      "--disable-infobars",
      "--disable-gpu",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=$debug_port",
      `--user-data-dir=${profileQuoted}`,
      shellQuote(uri),
      ">/tmp/rakazo-chrome.log 2>&1 </dev/null &",
    ].join(" "),
    "probe=0",
    'while [ "$probe" -lt 8 ]; do',
    `if python3 -I -c ${shellQuote(CHROME_OWNS_DEBUG_PORT_SCRIPT)} ${profileQuoted} "$debug_port"; then owned=1; break; fi`,
    "sleep 0.25",
    "probe=$((probe + 1))",
    "done",
    'if [ "$owned" = 1 ]; then break; fi',
    `python3 -I -c ${shellQuote(CHROME_STOP_PROFILE_SCRIPT)} ${profileQuoted}`,
    "attempt=$((attempt + 1))",
    "done",
    'test "$owned" = 1',
    "fi",
  ].reduce((script, part) => {
    if (part === "&&") return script.replace(/\n?$/, " &&\n");
    return script ? `${script}\n${part}` : part;
  }, "");
  return [
    "bash",
    "-lc",
    [
      `mkdir -p ${profileQuoted} /home/desktop/.config /tmp/runtime-desktop`,
      `ln -sfn ${profileQuoted} /home/desktop/.config/google-chrome`,
      `ln -sfn ${profileQuoted} /home/desktop/.config/chromium`,
      `chown -R desktop:desktop ${profileQuoted} /tmp/runtime-desktop`,
      "chmod 700 /tmp/runtime-desktop",
      launchBrowser,
      ...(settleMs > 0 ? [`sleep ${shellQuote(String(settleMs / 1_000))}`] : []),
    ].join(" && "),
  ];
}
