import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findLocalMcpConfigs,
  launchReviewLines,
  localMcpServerName,
  readLocalMcpConfig,
  resolveLocalMcpLaunch,
} from "./local-mcp-config.js";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "rakazo-local-mcp-config-")));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const system = () => ({
  platform: process.platform,
  home: root,
  searchPath: [path.dirname(process.execPath)],
});
const resolve = (entry: unknown) =>
  resolveLocalMcpLaunch(path.join(root, ".mcp.json"), entry, system());

describe("local MCP config", () => {
  it("finds configs in the chosen folder and its settings folders only", async () => {
    await mkdir(path.join(root, ".tool"));
    await mkdir(path.join(root, "nested"));
    for (const file of [".mcp.json", ".tool/mcp.json", "nested/.mcp.json"])
      await writeFile(path.join(root, file), "{}");
    expect(await findLocalMcpConfigs(root)).toEqual([
      path.join(root, ".mcp.json"),
      path.join(root, ".tool/mcp.json"),
    ]);
    const launch = await resolveLocalMcpLaunch(
      path.join(root, ".tool/mcp.json"),
      { command: process.execPath },
      system(),
    );
    expect(launch.cwd).toBe(root);
  });

  it("reads only servers that run on this computer", async () => {
    const file = path.join(root, ".mcp.json");
    const servers = {
      local: { command: "demo" },
      remote: { url: "https://mcp.example.com" },
      off: { command: "demo", disabled: true },
    };
    await writeFile(file, JSON.stringify({ mcpServers: servers }));
    expect([...(await readLocalMcpConfig(file)).keys()]).toEqual(["local"]);
    await writeFile(file, "{ broken");
    await expect(readLocalMcpConfig(file)).rejects.toThrow("not valid JSON");
  });

  it.each([
    ["shell variables", { args: ["$" + "{HOME}/x"] }, "shell variables"],
    ["code-loading variables", { env: { DYLD_INSERT_LIBRARIES: "/x" } }, "loads other code"],
    ["Node options", { env: { NODE_OPTIONS: "--require /x" } }, "loads other code"],
    ["a launch too long to review", { args: ["x".repeat(3_000)] }, "too long to review"],
    ["another transport", { type: "http" }, "not a local"],
    ["a missing command", { command: "no-such-command" }, "not found"],
  ])("refuses %s", async (_label, entry, reason) => {
    await expect(resolve({ command: process.execPath, ...entry })).rejects.toThrow(reason);
  });

  it("shows what could disguise a launch", async () => {
    const launch = await resolve({
      command: path.basename(process.execPath),
      args: ["safe\u202Etxt.exe", "a\nAllow"],
      env: { PYTHONPATH: "/synthetic/lib", API_TOKEN: "synthetic", DB: "db://a:b@example.com" },
    });
    const shown = launchReviewLines(launch).join("\n");
    expect(shown).toContain("\\u{202e}");
    expect(shown).toContain('"a\\nAllow"');
    expect(shown).toContain('env PYTHONPATH="/synthetic/lib"');
    expect(shown).toContain("env API_TOKEN=••••");
    expect(shown).toContain("env DB=••••");
    expect(localMcpServerName("demo\u202E\n x")).toBe("demo x");
  });
});
