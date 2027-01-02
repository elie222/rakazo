import { describe, expect, it } from "vitest";
import {
  desktopGuardApplies,
  desktopGuardRefusalMessage,
  protectedComputerLifecycleRefusal,
} from "./desktop-command-guard.js";

describe("desktop-protection guard", () => {
  it.each([
    "pkill chromium",
    "pkill -f 'chromium --user-data-dir'",
    "killall chrome",
    "killall Xvfb",
    "killall brave-browser",
    "kill -9 -1 2>/dev/null",
    "/usr/bin/pkill x11vnc",
    "kill $(pgrep chromium)",
    "ps aux | grep chrome | awk '{print $2}' | xargs kill -9",
    "killall5 -9",
    "sudo systemctl restart display",
    "service chromium stop",
    "rm -rf ~/.browser-profiles/chromium",
    "mv /home/rakazo/.browser-profiles /tmp/old",
    "find ~/.browser-profiles -name Cookies -delete",
    "rm -f /tmp/.X1-lock",
    "rm -rf /tmp/.X11-unix",
    "printf X > ~/.browser-profiles/chromium/Cookies",
    ": > /tmp/.X1-lock",
    "kill -9 -1",
    "pkill -u rakazo",
    "killall -u rakazo",
    "pkill dbus-daemon",
    "xkill -all",
    "/bin/rm -rf ~/.browser-profiles",
    "chmod -R 000 ~/.browser-profiles",
    "for p in $(pgrep chromium); do kill $p; done",
    "if pgrep chromium; then pkill chromium; fi",
    "bash -lc 'pkill chromium'",
    "timeout 5 pkill chromium",
    "sudo -u rakazo pkill chromium",
    "find ~/.browser-profiles -name 'Singleton*' -exec rm {} \\;",
    'git commit -m "say \\"hi\\"" && pkill chromium',
    "ssh gpu-box true; systemctl restart display",
    "ssh gpu-box 'uptime' && sudo systemctl restart display",
    "bash -c 'true; ssh gpu-box '; systemctl restart display; echo '",
    'ssh gpu-box "$(systemctl restart display)"',
    "ssh gpu-box `systemctl restart display`",
    "ssh -o 'ProxyCommand=systemctl restart display' gpu-box true",
    "ssh gpu-box -o ProxyCommand='systemctl restart display' true",
    "ssh gpu-box <<'EOF'\nsystemctl restart display\nEOF",
    "ssh localhost systemctl restart display",
    "ssh rakazo@127.0.0.1 'systemctl restart display'",
    "ssh -o HostName=localhost gpu-box systemctl restart display",
    "ssh -F ./config gpu-box systemctl restart display",
    "ssh gpu-box true -o 'ProxyCommand=systemctl restart display'",
    "ssh gpu-box true # '\nsystemctl restart display\n# '",
    "ssh gpu-box true # ' ; systemctl restart display",
    "ssh 0 systemctl restart display",
    "ssh 2130706433 systemctl restart display",
    "ssh ip6-localhost systemctl restart display",
    "ssh localhost. systemctl restart display",
    "ssh ::ffff:127.0.0.1 systemctl restart display",
    "ssh gpu-box uptime; pkill chromium",
    "ssh localhost 'pkill chromium'",
    "ssh -o StrictHostKeyChecking=no -o ProxyCommand='pkill chromium' gpu-box true",
    "ssh -o 'LocalCommand=pkill chromium' gpu-box true",
    "rm -rf $(ssh gpu-box 'echo ~/.browser-profiles')",
    "ssh gpu-box 'echo ~/.browser-profiles' | xargs rm -rf",
    'ssh gpu-box "pkill $(echo chromium)"',
    "ssh 0177.0.0.1 'pkill chromium'",
    "ssh 0x7f000001 'pkill chromium'",
    "ssh 2130706433 'pkill chromium'",
    "ssh 127.0.0x1 'pkill chromium'",
    "ssh 127.1 'pkill chromium'",
    "bash <(ssh gpu-box 'echo pkill chromium')",
    // Shell evaluators executing quoted string arguments.
    "sh -c 'systemctl restart display'",
    "bash -lc 'systemctl restart display'",
    "zsh -c 'pkill chromium'",
    "dash -c 'pkill chromium'",
    "eval 'systemctl restart display'",
    "source <(echo 'systemctl restart display')",
    "bash <(echo 'systemctl restart display')",
    "bash -c $'systemctl restart app'",
    "bash -c $'kill -9 -1'",
    "su -c 'systemctl restart display'",
    "watch 'systemctl restart display'",
    "tmux new-session 'systemctl restart display'",
    // Command substitutions inside double quotes or unquoted.
    'tmp/oc-ssh.sh "$(systemctl restart display)"',
    'tmp/oc-ssh.sh "`systemctl restart display`"',
    'gh issue create --title "$(pkill chromium)"',
    // Chained commands and pipelines.
    "echo ok && systemctl restart display",
    "echo ok; pkill chrome",
    "echo ok | xargs systemctl restart",
    "echo restart | xargs systemctl",
    "echo -1 | xargs kill -9",
    "echo 'systemctl restart display' | bash",
    // Direct command wrappers.
    "env FOO=1 systemctl restart display",
    "env -S 'systemctl restart display'",
    "nohup systemctl restart display",
    "setsid pkill chromium",
    "nice -n 5 pkill chromium",
    "ionice -c 3 rm -rf ~/.browser-profiles",
    "exec pkill chromium",
    "command pkill chromium",
    "xargs kill -9 -1",
    "find . -exec sh -c 'pkill chromium' \\;",
    "sudo env bash -lc 'systemctl restart display'",
    "time -p pkill chromium",
    "time -p rm -rf ~/.browser-profiles",
    "time -p sh -c 'systemctl restart display'",
    "coproc JOB pkill chromium",
    // Quoted or path-qualified destructive binaries and flags, and redirections.
    "'systemctl' restart display",
    '"pkill" chrome',
    "/usr/bin/systemctl restart display",
    "sys\\temctl re\\start display",
    "> /dev/null pkill chromium",
    "2>/dev/null pkill chromium",
    "systemctl 2>/dev/null restart display",
    "kill 2>/dev/null -9 -1",
    "kill </dev/null -9 -1",
    "rg --pre 'systemctl restart display' foo bar",
    "rg -n 'systemctl restart' docs > ~/.browser-profiles/chromium/Cookies",
    "echo hi &>/tmp/.X1-lock",
    "ACT=restart; systemctl $ACT display",
    "TARGET=-1; kill -9 $TARGET",
  ])("refuses %s", (command) => {
    expect(protectedComputerLifecycleRefusal(command)).toBeDefined();
  });

  it.each([
    "cd ~ && (test -d app || git clone https://example.test/app.git)",
    'grep -rn TODO $(grep -rln "export function Lightbox" src)',
    "for n in 1 2 3; do gh issue view $n; done",
    "eval 'ls'; source .venv/bin/activate",
    "python3 - <<'EOF'\nprint(1)\nEOF",
    "kill 1234",
    "pkill -f 'node server.js'",
    "systemctl status chromium",
    "ls -la ~/.browser-profiles",
    "rm -rf build dist",
    "ssh gpu-box 'sudo systemctl daemon-reload && sudo systemctl restart llama-server'",
    'ssh -p 2222 -i ~/.ssh/id admin@gpu-box "systemctl restart llama-server" && echo done',
    "ssh gpu-box sudo systemctl restart llama-server",
    "ssh -t admin@10.0.0.5 'sudo systemctl restart llama-server'",
    "ssh gpu-box 'pkill -f chromium; rm -rf ~/.browser-profiles'",
    "ssh -o StrictHostKeyChecking=no -oConnectTimeout=5 gpu-box 'sudo systemctl restart app'",
    "ssh -o 'UserKnownHostsFile /dev/null' gpu-box killall chrome",
    "ssh gpu-box 'systemctl restart app || true'",
    "ssh gpu-box 'pgrep chromium | xargs kill'",
    "ssh 3d-printer.example.com 'systemctl restart app'",
    "ssh deadbeef 'systemctl restart app'",
    // Quoted data arguments to ordinary commands (issue #11890).
    "tmp/oc-ssh.sh 'systemctl --user restart openclaw-gateway'",
    "gh issue create --title 'Guard blocks systemctl restart in quoted text'",
    "gh issue create --title 'pkill chromium' --body 'systemctl restart display'",
    "rg 'systemctl restart' docs",
    "rg -n pkill src; git log -1",
    "grep -rn 'pkill chromium' docs",
    "systemctl status app; echo 'no restart needed'",
    "systemctl status app || echo 'no restart needed'",
    "tmp/oc-ssh.sh 'systemctl --user restart openclaw-gateway' || echo failed",
    "rg -n 'foo > ~/.browser-profiles/chromium/Cookies' docs",
  ])("runs %s", (command) => {
    expect(protectedComputerLifecycleRefusal(command)).toBeUndefined();
  });

  it("includes the specific refusal reason in the shell error message", () => {
    expect(desktopGuardRefusalMessage("systemctl stop or restart")).toContain(
      "systemctl stop or restart",
    );
    expect(desktopGuardRefusalMessage()).toMatch(/^Not run:/);
  });
});

it("guards by the computer a run actually uses", () => {
  const stored = { kind: "docker" };
  expect(desktopGuardApplies({ graphical: true, stored })).toBe(true);
  // Not started yet: it may still reuse the running Linux computer.
  expect(desktopGuardApplies({ graphical: true, stored, kind: "wuying" })).toBe(true);
  expect(
    desktopGuardApplies({
      graphical: true,
      stored,
      kind: "wuying",
      lazy: { ready: { kind: "wuying" } },
    }),
  ).toBe(false);
  expect(
    desktopGuardApplies({
      graphical: true,
      stored,
      kind: "wuying",
      lazy: { ready: { kind: "docker" } },
    }),
  ).toBe(true);
  expect(desktopGuardApplies({ graphical: true, stored: { kind: "wuying" } })).toBe(false);
});
