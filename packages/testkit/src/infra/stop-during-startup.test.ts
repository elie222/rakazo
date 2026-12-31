import { spawn } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

describe("a stop signal during start-up", () => {
  // Exiting by its own listener (143) rather than by the kernel's default action (a null code) is
  // what works for the first process in a container, which has no default action.
  it.each(["worker", "api"])(
    "ends the %s while it waits for the database",
    async (app) => {
      const database = createServer().listen(0, "127.0.0.1");
      await once(database, "listening");
      const { port } = database.address() as AddressInfo;
      const child = spawn(process.execPath, ["--import", "tsx", `apps/${app}/src/index.ts`], {
        cwd: repoRoot,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "test",
          DATABASE_URL: `postgres://test:test@127.0.0.1:${port}/test`,
          WAKEUP_DRIVER: "memory",
        },
        stdio: ["ignore", "ignore", "inherit"],
      });
      const exited = once(child, "exit");
      try {
        await Promise.race([
          once(database, "connection"),
          exited.then(([code]) => Promise.reject(new Error(`${app} exited early with ${code}`))),
        ]);
        child.kill("SIGTERM");
        const [code, signal] = await exited;
        expect({ code, signal }).toEqual({ code: 143, signal: null });
      } finally {
        child.kill("SIGKILL");
        database.close();
      }
    },
    60_000,
  );
});
