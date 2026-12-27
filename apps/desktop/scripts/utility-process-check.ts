// CI check that the desktop app's Node work runs on an Electron binary whose RunAsNode fuse is
// off: Electron's main process runs this file (bundled by the workflow), which starts the server
// bundle's migrate, API, worker and web in utility processes, removes a workspace, and on Windows
// kills an owned command tree. Exits 0 only when every step passed.
// Env: CHECK_SERVER_DIR (an unpacked server bundle, or a checkout with its entrypoints built and a
// manifest.json like the bundle's), CHECK_OWNER_URL (a database owner login), CHECK_APP_URL (the
// runtime login migrate provisions), CHECK_WORK_DIR (scratch).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { NodeProcess } from "@rakazo/core/node/node-process";
import { forkNode, nodeExit, setForkNode } from "@rakazo/core/node/node-process";
import { app } from "electron";
import { spawnOwnedCommand } from "../../../packages/adapters/src/providers/computer/desktop/desktop-process-tree.js";
import { removeOwnedWorkspaceChildren } from "../../../packages/adapters/src/providers/computer/desktop/desktop-workspace-cleanup.js";
import { forkUtility } from "../src/main/system/utility-process.js";
import { runNode } from "../src/main/this-computer/native-stack-processes.js";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const log = (...parts: unknown[]) => console.log("[check]", ...parts);
const API_PORT = 47390;
const WEB_PORT = 47391;

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function check() {
  const dir = env("CHECK_SERVER_DIR");
  const work = env("CHECK_WORK_DIR");
  const entry = (name: string) =>
    path.join(
      dir,
      JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")).entrypoints[name],
    );
  const base = {
    PATH: process.env.PATH ?? "",
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot ?? "", TEMP: process.env.TEMP ?? "" }
      : { HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "" }),
    RAKAZO_ENV_FILE: "none",
    NODE_ENV: "production",
  };
  const migrated = await runNode(
    forkNode,
    {
      file: entry("migrate"),
      args: [],
      cwd: dir,
      env: {
        ...base,
        DATABASE_URL: env("CHECK_APP_URL"),
        DATABASE_MIGRATION_URL: env("CHECK_OWNER_URL"),
        RAKAZO_DB_PACKAGE_DIR: path.join(dir, "packages", "db"),
      },
    },
    {
      timeoutMs: 600_000,
      signal: new AbortController().signal,
      onLine: (line) => log("migrate:", line),
    },
  );
  if (migrated !== 0) throw new Error(`migrate exited with ${migrated}`);
  log("migrate exited 0");

  const web = `http://127.0.0.1:${WEB_PORT}`;
  const appEnv = {
    ...base,
    DATABASE_URL: env("CHECK_APP_URL"),
    DATA_DIR: path.join(work, "data"),
    WAKEUP_DRIVER: "graphile",
    AGENT_RUNTIME: "pi",
    SANDBOX_PROVIDER: "local-vm",
    LOCAL_VM_CLI: "local-vm-cli-unused",
    BETTER_AUTH_SECRET: "a1b2c3d4".repeat(8),
    ENCRYPTION_KEY: "e5f6a7b8".repeat(8),
    BETTER_AUTH_URL: web,
    WEB_ORIGIN: web,
    API_URL: web,
    SCREEN_PROXY_SECRET: "c9d0e1f2".repeat(8),
    RAKAZO_DESKTOP_STACK_TOKEN: "check-token",
  };
  const services: Record<string, NodeProcess> = {
    api: forkNode({
      file: entry("api"),
      args: [],
      cwd: dir,
      env: { ...appEnv, API_HOST: "127.0.0.1", API_PORT: String(API_PORT) },
    }),
    worker: forkNode({
      file: entry("worker"),
      args: [],
      cwd: dir,
      env: appEnv,
      execArgv: ["--max-semi-space-size=64"],
    }),
    web: forkNode({
      file: entry("web"),
      args: [],
      cwd: dir,
      env: {
        ...base,
        API_PROXY_TARGET: `http://127.0.0.1:${API_PORT}`,
        SCREEN_PROXY_SECRET: appEnv.SCREEN_PROXY_SECRET,
        WEB_HOST: "127.0.0.1",
        WEB_PORT: String(WEB_PORT),
        RAKAZO_DESKTOP_STACK_TOKEN: appEnv.RAKAZO_DESKTOP_STACK_TOKEN,
        RAKAZO_IMAGE_TAG: "check",
      },
    }),
  };
  const pids = new Map<string, number>();
  for (const [name, child] of Object.entries(services)) {
    child.stdout.on("data", (text) => log(`${name}:`, String(text).trimEnd()));
    child.stderr.on("data", (text) => log(`${name}:`, String(text).trimEnd()));
    child.once("spawn", () => pids.set(name, child.pid!));
  }
  let apiHealthy = false;
  let webServing = false;
  for (let i = 0; i < 240 && !(apiHealthy && webServing); i++) {
    await sleep(500);
    for (const [name, child] of Object.entries(services))
      if (child.exitCode !== null) throw new Error(`${name} exited with ${child.exitCode}`);
    apiHealthy ||= await fetch(`http://127.0.0.1:${API_PORT}/health`).then(
      (r) => r.ok,
      () => false,
    );
    webServing ||= await fetch(`${web}/`).then(
      (r) => r.status < 500,
      () => false,
    );
  }
  if (!apiHealthy || !webServing)
    throw new Error(`API healthy ${apiHealthy}, web serving ${webServing}`);
  // The worker has had the whole wait to crash; give it a little more after the others are up.
  await sleep(5_000);
  if (services.worker!.exitCode !== null) throw new Error("worker stopped");
  log("API healthy, web serving, worker running");

  for (const [name, child] of Object.entries(services)) {
    const exited = nodeExit(child);
    child.kill(name === "worker" ? "SIGUSR2" : "SIGTERM");
    const code = await Promise.race([exited, sleep(30_000).then(() => "timeout" as const)]);
    if (code === "timeout") throw new Error(`${name} did not stop`);
    log(`${name} stopped with ${code}`);
  }
  await sleep(1_000);
  const left = [...pids].filter(([, pid]) => alive(pid));
  if (left.length) throw new Error(`still running: ${left.map(([name]) => name).join(", ")}`);
  log("no service processes left");

  const parent = path.join(work, "bots");
  await mkdir(path.join(parent, "gone", "nested"), { recursive: true });
  await writeFile(path.join(parent, "gone", "nested", "file.txt"), "remove");
  await removeOwnedWorkspaceChildren(
    parent,
    ["gone"],
    await lstat(parent, { bigint: true }),
    new AbortController().signal,
  );
  if ((await readdir(parent)).length) throw new Error("workspace cleanup left files");
  log("workspace cleanup removed the workspace");

  if (process.platform === "win32") await checkOwnedCommandTree(work);
}

/** A command's own child dies with it when its Job is killed mid-run. */
async function checkOwnedCommandTree(cwd: string) {
  const pings = () =>
    execFileSync("tasklist", ["/FI", "IMAGENAME eq PING.EXE", "/NH"], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.toUpperCase().startsWith("PING.EXE")).length;
  const before = pings();
  const { child, tree } = spawnOwnedCommand(
    ["cmd.exe", "/d", "/s", "/c", "ping -n 120 127.0.0.1"],
    cwd,
    process.env,
  );
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  for (let i = 0; i < 40 && pings() <= before; i++) await sleep(250);
  if (pings() <= before) throw new Error("the owned command never started its child");
  if (!tree.alive()) throw new Error("the owned command tree reads as not running");
  tree.kill();
  await Promise.race([closed, sleep(10_000)]);
  await sleep(1_000);
  if (pings() > before) throw new Error("killing the owned command left its child running");
  if (tree.alive()) throw new Error("the owned command tree still reads as running");
  tree.close();
  log("owned command tree killed with no orphan");
}

setForkNode(forkUtility);
void app.whenReady().then(async () => {
  try {
    await check();
    log("ALL OK");
    app.exit(0);
  } catch (error) {
    console.error("[check] FAILED", error);
    app.exit(1);
  }
});
