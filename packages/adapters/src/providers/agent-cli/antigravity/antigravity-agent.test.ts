import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostCredentialSource, resolveDeploymentModel } from "../../../models/deployment-model.js";
import { antigravityAgent } from "./antigravity-agent.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "./provider-id.js";

let operatorHome: string | undefined;

function useTestHome(): string {
  operatorHome = mkdtempSync(join(tmpdir(), "rakazo-antigravity-test-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", operatorHome);
  return operatorHome;
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (operatorHome) rmSync(operatorHome, { recursive: true, force: true });
  operatorHome = undefined;
});

describe("antigravityAgent", () => {
  it("turns off every built-in tool and adds Rakazo's instructions to each session", () => {
    expect(
      antigravityAgent.sessionMeta?.({ instructions: "You are Pip.", toolServer: "rakazo" }),
    ).toEqual({
      antigravity: {
        enabledTools: [],
        eagerMcpServers: ["rakazo"],
        systemPrompt: { append: "You are Pip." },
      },
    });
    // A turn without tools has no tool server for the CLI to load.
    expect(antigravityAgent.sessionMeta?.({ instructions: "You are Pip." })).toMatchObject({
      antigravity: { eagerMcpServers: [] },
    });
  });

  it("reads each model's thinking levels from the variants the CLI lists", () => {
    const opened = {
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-high" },
          { modelId: "gemini-4-neon-low" },
          { modelId: "gemini-4-neon-xhigh" },
          { modelId: "gemini-4-carbon-medium" },
          { modelId: "gemini-pro-orchestrator" },
          { modelId: "gemini-pro-orchestrator-neon" },
          null,
        ],
      },
    };

    expect(
      antigravityAgent.modelThinkingLevels?.(opened, [
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-pro-orchestrator",
      ]),
    ).toEqual({ "gemini-4-neon": ["low", "high", "xhigh"], "gemini-4-carbon": ["medium"] });
    expect(antigravityAgent.modelThinkingLevels?.({}, ["gemini-4-neon"])).toEqual({});
  });

  it("recognizes a call to Rakazo's tools with or without the CLI's mcp_ prefix", () => {
    const reported = (title: string) =>
      antigravityAgent.reportedToolName?.({ sessionUpdate: "tool_call", title });
    const askUser = antigravityAgent.toolCallName("rakazo", "ask_user");

    expect(reported("mcp_rakazo_ask_user")).toBe(askUser);
    expect(reported("rakazo_ask_user")).toBe(askUser);
    // The CLI's own tools keep their names, so the runtime still refuses them.
    expect(reported("run_command")).toBe("run_command");
  });

  it("starts the CLI with a separate profile and HTTP MCP support", async () => {
    const operatorHome = useTestHome();
    const env = { PATH: "/usr/bin", HOME: operatorHome };

    const launch = await antigravityAgent.launch({
      files: operatorHome,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env,
    });
    const profile = join(operatorHome, ".rakazo-antigravity");
    const cliBinDir = join(operatorHome, ".antigravity", "antigravity", "bin");
    expect(launch).toEqual({
      args: ["acp", "--gemini-dir", profile, "--process-per-session"],
      env: { PATH: `/usr/bin${delimiter}${cliBinDir}`, HOME: operatorHome },
    });
    expect(readdirSync(profile)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a profile accessible to other users",
    async () => {
      const home = useTestHome();
      const profile = join(home, ".rakazo-antigravity");
      mkdirSync(profile);
      chmodSync(profile, 0o755);

      await expect(
        antigravityAgent.launch({ files: home, instructions: "", toolServer: "", env: {} }),
      ).rejects.toThrow("private directory before using Antigravity");
    },
  );

  it("refuses a profile that redirects to another directory", async () => {
    const home = useTestHome();
    const target = join(home, "another-profile");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(home, ".rakazo-antigravity"), "junction");

    await expect(
      antigravityAgent.launch({ files: home, instructions: "", toolServer: "", env: {} }),
    ).rejects.toThrow("private directory before using Antigravity");
  });

  it("is a deployment model the operator configures with the CLI's own sign-in", () => {
    const model = resolveDeploymentModel({
      PI_DEFAULT_PROVIDER: ANTIGRAVITY_CLI_PROVIDER_ID,
      PI_DEFAULT_CREDENTIALS: "host",
      PI_DEFAULT_MODEL: "gemini-model",
    });

    expect(model).toMatchObject({ configured: true, hostCredentials: true, key: undefined });
    expect(hostCredentialSource(ANTIGRAVITY_CLI_PROVIDER_ID)).toBe("CLI");
  });
});
