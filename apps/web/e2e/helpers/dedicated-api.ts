import type { ChildProcess } from "node:child_process";
import { fork } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import type { Page } from "@playwright/test";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const entry = path.join(repoRoot, "packages/testkit/src/cli/dedicated-api.ts");

export type DedicatedApi = Awaited<ReturnType<typeof startDedicatedApi>>;

export async function startDedicatedApi(root: string) {
  const databaseUrl = process.env.E2E_API_DATABASE_URL;
  if (!databaseUrl) throw new Error("Run through pnpm test:e2e, which sets E2E_API_DATABASE_URL");
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    RAKAZO_WORKSPACE_ROOTS: root,
    RAKAZO_WORKSPACE_STATE_DIR: path.resolve(root, "../state"),
    RAKAZO_WORKSPACE_CHECK_IMAGE: "",
  };
  let running = await launch(env);
  return {
    root,
    async serve(page: Page) {
      const origin = new URL(page.url()).origin;
      await page.route(
        (url) =>
          url.origin === origin &&
          (url.pathname.startsWith("/rpc/") || url.pathname.startsWith("/api/")),
        (route) => {
          const target = new URL(route.request().url());
          target.host = running.host;
          return route.continue({ url: target.href });
        },
      );
    },
    async restart() {
      await stop(running.child);
      running = await launch(env);
    },
    stop: () => stop(running.child),
  };
}

async function launch(env: NodeJS.ProcessEnv) {
  const child = fork(entry, { cwd: repoRoot, env, execArgv: ["--import", "tsx"] });
  const signal = AbortSignal.timeout(90_000);
  try {
    const [port] = await Promise.race([
      once(child, "message", { signal }),
      once(child, "exit", { signal }).then(([code, reason]) => {
        throw new Error(`Dedicated API exited before listening (${code ?? reason})`);
      }),
    ]);
    if (typeof port !== "number") throw new Error("Missing dedicated API port");
    return { child, host: `127.0.0.1:${port}` };
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`Dedicated API exited unexpectedly (${child.exitCode ?? child.signalCode})`);
  }
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const forceKill = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const [code, reason] = await exited;
  clearTimeout(forceKill);
  if (code !== 0) throw new Error(`Dedicated API shutdown failed (${code ?? reason})`);
}
