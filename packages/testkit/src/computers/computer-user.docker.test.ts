import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ensureScreenCommand } from "@autobots/core/node/desktop-runtime";
import { describe, expect, it } from "vitest";

it("sets an explicit Unix session bus address in the computer image environment", () => {
  const image = new URL("../../../../infra/sandboxes/computer/", import.meta.url);
  const dockerfile = readFileSync(new URL("Dockerfile", image), "utf8");
  const startup = readFileSync(new URL("start.sh", image), "utf8");
  // A Unix-only address makes clients fail to connect when the socket is absent.
  expect(dockerfile).toMatch(/^ENV DBUS_SESSION_BUS_ADDRESS=unix:path=\/tmp\/autobots\/[\w-]+$/m);
  expect(startup).toContain('dbus-daemon --session --fork --address="$DBUS_SESSION_BUS_ADDRESS"');
});

describe.skipIf(process.env.RUN_COMPUTER_REPLAY_DOCKER !== "1")(
  "computer image user identity",
  () => {
    it.each(["1000:1000", "23456:23457"])(
      "starts Chrome and resolves %s for startup and Docker exec without root",
      (user) => {
        const name = `autobots-user-test-${randomUUID()}`;
        const [uid, gid] = user.split(":");
        try {
          execFileSync(
            "docker",
            [
              "run",
              "--detach",
              "--name",
              name,
              "--user",
              user,
              "--network",
              "none",
              "--read-only",
              "--cap-drop",
              "ALL",
              "--security-opt",
              "no-new-privileges=true",
              "--tmpfs",
              "/tmp:mode=1777,exec",
              "--tmpfs",
              `/home/autobots:uid=${uid},gid=${gid},mode=700`,
              process.env.AUTOBOTS_COMPUTER_IMAGE ?? "autobots/computer:local",
            ],
            { stdio: "pipe", timeout: 30_000 },
          );
          const result = execFileSync(
            "docker",
            [
              "exec",
              name,
              "bash",
              "-euc",
              "for i in $(seq 1 200); do [ -s /tmp/autobots/dbus-session ] && xdpyinfo -display :1 >/dev/null 2>&1 && break; sleep 0.05; done; " +
                "test -s /tmp/autobots/dbus-session; xdpyinfo -display :1 >/dev/null; " +
                'getent passwd "$(id -u)"; getent group "$(id -g)"; ' +
                'fc-list | grep -q "Noto Color Emoji"; ' +
                'python3 -c \'import json; assert json.load(open("/etc/chromium/policies/managed/autobots-browser.json"))["PasswordManagerEnabled"] is False\'',
            ],
            { encoding: "utf8", timeout: 15_000 },
          );
          expect(result).toContain(`:x:${uid}:${gid}:`);
          expect(result).toContain(`:x:${gid}:`);
          const getBusId = [
            "dbus-send",
            "--session",
            "--print-reply=literal",
            "--dest=org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus.GetId",
          ];
          const execOptions = { encoding: "utf8", timeout: 10_000 } as const;
          const bootBus = execFileSync(
            "docker",
            [
              "exec",
              name,
              "sh",
              "-ec",
              '. /tmp/autobots/dbus-session; exec "$@"',
              "sh",
              ...getBusId,
            ],
            execOptions,
          ).trim();
          expect(bootBus).toMatch(/^[0-9a-f]{32}$/);
          expect(execFileSync("docker", ["exec", name, ...getBusId], execOptions).trim()).toBe(
            bootBus,
          );
          execFileSync(
            "docker",
            [
              "exec",
              name,
              "bash",
              "-euc",
              ensureScreenCommand(0, "identity-fixture", "fixture-view"),
            ],
            { stdio: "pipe", timeout: 60_000 },
          );
          const browser = execFileSync(
            "docker",
            [
              "exec",
              name,
              "python3",
              "-c",
              'import json, urllib.request; version = json.load(urllib.request.urlopen("http://127.0.0.1:9222/json/version", timeout=5)); assert version["webSocketDebuggerUrl"].startswith("ws://127.0.0.1:9222/"); print(version["Browser"])',
            ],
            { encoding: "utf8", timeout: 10_000 },
          );
          expect(browser).toMatch(/Chrome|Chromium/);
        } finally {
          execFileSync("docker", ["rm", "--force", name], { stdio: "pipe", timeout: 30_000 });
        }
      },
      120_000,
    );
  },
);
