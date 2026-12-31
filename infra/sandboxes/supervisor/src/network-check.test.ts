import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";

const start = readFileSync(path.resolve(import.meta.dirname, "../../computer/start.sh"), "utf8");
const wait = start.match(
  /^if \[\[ -n "\$\{RAKAZO_NETWORK_CHECK:-\}" \]\]; then\n[\s\S]*?\n^fi\n/m,
)?.[0];

async function listen() {
  const server = createServer((socket) => socket.on("error", () => undefined).end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: (server.address() as AddressInfo).port };
}

/** `elapsed` is where the script's own clock starts; it gives up at 60. */
function run(check: string, elapsed: number) {
  const child = spawn("bash", ["--norc", "-uc", `SECONDS=${elapsed}\n${wait}\necho started`], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", RAKAZO_NETWORK_CHECK: check },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      output += data;
    });
  return once(child, "close").then(([code]) => ({ code, output }));
}

describe.skipIf(process.platform !== "linux")("computer image network check", () => {
  it("waits before anything from the home can run", () => {
    expect(wait).toBeDefined();
    const at = start.indexOf(wait!);
    expect(at).toBeLessThan(start.indexOf("source "));
    expect(at).toBeLessThan(start.indexOf("$AGENT_HOME/.local/bin"));
  });

  it("starts once the blocked port has closed, and not while it is open or nothing answers", async () => {
    const allowed = await listen();
    const blocked = await listen();
    const check = `127.0.0.1:${allowed.port}:${blocked.port}`;
    try {
      expect(await run(check, 60)).toMatchObject({ code: 1 });
      const started = run(check, 0);
      blocked.server.close();
      expect(await started).toEqual({ code: 0, output: "started\n" });
      allowed.server.close();
      const silent = await run(check, 60);
      expect(silent.code).toBe(1);
      expect(silent.output).toContain("Not starting");
    } finally {
      allowed.server.close();
      blocked.server.close();
    }
  });
});
