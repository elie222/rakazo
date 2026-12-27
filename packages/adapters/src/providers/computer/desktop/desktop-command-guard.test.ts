import { describe, expect, it } from "vitest";
import { desktopGuardApplies, protectedComputerLifecycleRefusal } from "./desktop-command-guard.js";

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
    "ssh gpu-box true\nsystemctl restart display",
    "ssh gpu-box 'uptime'\npkill chromium",
    "ssh -l \\\n admin localhost systemctl restart display",
    "cat <<EOF\nssh gpu-box '\nEOF\nsystemctl restart display\necho '",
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
    "ssh -o PubkeyAuthentication=no admin@10.0.0.5 'git pull --ff-only && systemctl --user restart app' </dev/null",
    "ssh gpu-box 'systemctl restart app || true'",
    "export SSH_ASKPASS=$PWD/askpass.sh SSH_ASKPASS_REQUIRE=force\nssh -o PubkeyAuthentication=no admin@10.0.0.5 'cd /srv/app && git pull --ff-only && systemctl --user restart app' </dev/null",
    "ssh gpu-box '\nsystemctl restart app\n'",
    "ssh gpu-box 'pgrep chromium | xargs kill'",
    "ssh 3d-printer.example.com 'systemctl restart app'",
    "ssh deadbeef 'systemctl restart app'",
  ])("runs %s", (command) => {
    expect(protectedComputerLifecycleRefusal(command)).toBeUndefined();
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
